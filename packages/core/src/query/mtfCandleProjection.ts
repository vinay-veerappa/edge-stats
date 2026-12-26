/*
  Authoritative Multi-Timeframe HTF Projected Candles Engine.
  Resolves exact Globex-anchored (`18:00 ET`) live forming HTF OHLC and completed
  prior HTF H/L/direction from `live_storage_-<ROOT>.parquet` (+ `bars/1d` / `cs_candles`),
  computes component-based recency-weighted & vol-scaled Bull/Bear projected OHLC candles
  (preventing wick collapse and enforcing live-envelop invariants), and merges Wick Science
  [Q25, Q90] entry strips + Range Probability bias & +pp geometry edge in ONE round-trip.
*/
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { EdgeStatsConfig, SymbolConfig } from "../config";
import { findSymbol } from "../config";
import { ensureDailyTables } from "../features/dailySchema";
import { currentGlobexTradeDateIso } from "../features/deriveDaily";
import type { Store } from "../store/store";
import { sqlPath, sqlStr } from "../util/sql";
import { asNum, asStr, round } from "../util/values";
import {
  CANDLE_SCIENCE_TF_MS,
  type CandleScienceTf,
} from "./candleScienceSuite";
import {
  runCandleProjection,
  type CandleScienceBias,
  type MacroFilterMode,
} from "./candleProjection";
import { DISCLAIMER } from "./execute";

export interface MtfClientAnchor {
  slotEt: string;
  bucketStartMs: number;
  bucketEndMs: number;
  hasFullBucket: boolean;
  open: number;
  high: number;
  low: number;
  close: number;
  prevHigh?: number | null;
  prevLow?: number | null;
  prevBull?: boolean | null;
}

export interface MtfCandleProjectionRequest {
  symbol: string;
  tfs?: CandleScienceTf[];
  halfLifeSessions?: number;
  volScale?: boolean;
  macroFilter?: MacroFilterMode;
  minN?: number;
  /** Optional chart timestamp (ms) so replay/historical charts align to the exact bar time instead of wall-clock Date.now(). */
  asOfMs?: number;
  /** Optional live spot price override from client stream to extend live H/L/C between 1m bar flushes. */
  liveSpot?: number;
  /** Optional chart-derived HTF anchors so opens match the chart's exact candlesticks & Globex Open. */
  clientAnchors?: Partial<Record<CandleScienceTf, MtfClientAnchor>>;
}

export interface MtfProjectedOhlc {
  open: number;
  high: number;
  low: number;
  close: number;
  bodyBps: number;
  upperWickBps: number;
  lowerWickBps: number;
}

export interface MtfCandleColumn {
  tf: CandleScienceTf;
  slotEt: string;
  bucketStartMs: number;
  bucketEndMs: number;
  elapsedFrac: number;
  minutesRemaining: number;
  anchorQuality: "live" | "partial" | "fallback";
  live: {
    open: number;
    high: number;
    low: number;
    close: number;
    barsCount: number;
  };
  prev: {
    high: number;
    low: number;
    bull: boolean;
  } | null;
  n: number;
  volScaleFactor: number;
  bias: {
    dir: "UP" | "DOWN" | "NEUTRAL";
    prob: number | null;
    bullCloseRate: number | null;
    edgeVsGeometryPp: number | null;
    resolveRate: number | null;
    qualifies70: boolean;
    noEdge: boolean;
    bucketLabel: string | null;
  };
  projected: {
    bull: MtfProjectedOhlc | null;
    bear: MtfProjectedOhlc | null;
  };
  /** Candle Science C2 -> C3 close bias & confirmation/conflict against Range Probability. */
  csBias: CandleScienceBias;
  /** Candle Science 30% / 50% / 70% MFE & P50 MAE price levels (vol-scaled, tick-rounded). */
  mfeMae: {
    up: { p30: number | null; p50: number | null; p70: number | null };
    down: { p30: number | null; p50: number | null; p70: number | null };
    maeBelowP50: number | null;
    maeAboveP50: number | null;
  };
  wickZone: {
    alignedSide: "below" | "above" | "both";
    below: { fromPrice: number | null; toPrice: number | null; revRate: number | null };
    above: { fromPrice: number | null; toPrice: number | null; revRate: number | null };
  };
  driftPp: number | null;
}

export interface MtfCandleProjectionResult {
  symbol: string;
  asOfMs: number;
  tickSize: number;
  columns: MtfCandleColumn[];
  disclaimer: string;
}

const TICK_SIZES: Record<string, number> = {
  NQ1: 0.25,
  ES1: 0.25,
  YM1: 1.0,
  RTY1: 0.1,
  GC1: 0.1,
  CL1: 0.01,
};

function tickForSymbol(symbol: string): number {
  return TICK_SIZES[symbol.toUpperCase()] ?? 0.25;
}

function roundToTick(price: number, tick: number): number {
  if (!Number.isFinite(price) || !(tick > 0)) return round(price, 2);
  const inv = 1 / tick;
  return round(Math.round(price * inv) / inv, tick < 0.1 ? 2 : 2);
}

function resolveLiveParquet(symCfg: SymbolConfig, store: Store): string | null {
  const name = symCfg.external?.name ?? symCfg.symbol.replace(/\d+$/, "");
  const repoRoot = resolve(dirname(store.dataDir), "..", "..");
  const p = resolve(repoRoot, "data", "live", `live_storage_-${name}.parquet`);
  return existsSync(p) ? p : null;
}

function resolveDaily1dParquet(symCfg: SymbolConfig, store: Store): string | null {
  if (symCfg.external) {
    const baseDir = dirname(store.dataDir);
    const extRoot = resolve(baseDir, symCfg.external.root);
    const candidate = resolve(dirname(extRoot), "1d", `${symCfg.external.name}.parquet`);
    if (existsSync(candidate)) return candidate;
  }
  const name = symCfg.external?.name ?? symCfg.symbol.replace(/\d+$/, "");
  const repoRoot = resolve(dirname(store.dataDir), "..", "..");
  const candidate = resolve(repoRoot, "data", "market", "bars", "1d", `${name}.parquet`);
  return existsSync(candidate) ? candidate : null;
}

function bucketExprForTf(tf: CandleScienceTf, tsCol: string): string {
  const globexHour = (h: number) =>
    `(date_trunc('day', (to_timestamp(${tsCol} / 1000) AT TIME ZONE 'America/New_York') + INTERVAL 6 HOURS) + INTERVAL (CAST(floor(hour((to_timestamp(${tsCol} / 1000) AT TIME ZONE 'America/New_York') + INTERVAL 6 HOURS) / ${h}) * ${h} AS BIGINT)) HOURS - INTERVAL 6 HOURS)`;
  if (tf === "1d") {
    return `(date_trunc('day', (to_timestamp(${tsCol} / 1000) AT TIME ZONE 'America/New_York') + INTERVAL 6 HOURS) - INTERVAL 6 HOURS)`;
  }
  if (tf === "4h") return globexHour(4);
  if (tf === "3h") return globexHour(3);
  if (tf === "2h") return globexHour(2);
  if (tf === "1h") return `date_trunc('hour', to_timestamp(${tsCol} / 1000) AT TIME ZONE 'America/New_York')`;
  if (tf === "30m") {
    return `time_bucket(INTERVAL '30 minutes', to_timestamp(${tsCol} / 1000) AT TIME ZONE 'America/New_York')`;
  }
  return `time_bucket(INTERVAL '15 minutes', to_timestamp(${tsCol} / 1000) AT TIME ZONE 'America/New_York')`;
}

function intervalMsForTf(tf: CandleScienceTf): number {
  if (tf === "1d") return 23 * 3600_000;
  return CANDLE_SCIENCE_TF_MS[tf];
}

interface LiveAnchor {
  slotEt: string;
  bucketStartMs: number;
  bucketEndMs: number;
  elapsedFrac: number;
  minutesRemaining: number;
  anchorQuality: "live" | "partial" | "fallback";
  live: { open: number; high: number; low: number; close: number; barsCount: number };
  prev: { high: number; low: number; bull: boolean } | null;
}

async function resolveAuthoritativeAnchor(
  store: Store,
  symCfg: SymbolConfig,
  tf: CandleScienceTf,
  livePath: string | null,
  daily1dPath: string | null,
  nowMs: number,
  liveSpot?: number,
  clientAnchor?: MtfClientAnchor,
): Promise<LiveAnchor | null> {
  const intervalMs = intervalMsForTf(tf);

  const lookupPrevFromParquet = async (beforeMs: number): Promise<{ high: number; low: number; bull: boolean } | null> => {
    if (livePath) {
      try {
        const bExpr = bucketExprForTf(tf, "time");
        const cutoffMs = beforeMs - 5 * 86_400_000;
        const rows = await store.all(`
          WITH b AS (
            SELECT ${bExpr} AS b_ny, time, open, high, low, close
            FROM read_parquet(${sqlPath(livePath)})
            WHERE time >= ${cutoffMs} AND time < ${beforeMs}
          )
          SELECT
            CAST(epoch(timezone('America/New_York', b_ny)) AS BIGINT) * 1000 AS start_ms,
            arg_min(open, time) AS o,
            max(high) AS h,
            min(low) AS l,
            arg_max(close, time) AS c
          FROM b
          GROUP BY b_ny
          ORDER BY start_ms DESC
          LIMIT 1
        `);
        if (rows.length > 0) {
          const r = rows[0]!;
          const po = asNum(r.o) ?? 0;
          const ph = asNum(r.h) ?? 0;
          const pl = asNum(r.l) ?? 0;
          const pc = asNum(r.c) ?? 0;
          if (ph > pl) return { high: ph, low: pl, bull: pc >= po };
        }
      } catch {
        // fall through
      }
    }
    if (tf === "1d" && daily1dPath) {
      try {
        const dRows = await store.all(`
          SELECT open AS o, high AS h, low AS l, close AS c
          FROM read_parquet(${sqlPath(daily1dPath)})
          WHERE CAST(trading_date AS VARCHAR) < ${sqlStr(currentGlobexTradeDateIso(nowMs))}
          ORDER BY trading_date DESC
          LIMIT 1
        `);
        if (dRows.length > 0) {
          const d0 = dRows[0]!;
          const ph = asNum(d0.h) ?? 0;
          const pl = asNum(d0.l) ?? 0;
          if (ph > pl) {
            return { high: ph, low: pl, bull: (asNum(d0.c) ?? 0) >= (asNum(d0.o) ?? 0) };
          }
        }
      } catch {
        // fall through
      }
    }
    return null;
  };

  // 0. Chart-native full-bucket anchor: guarantees exact pixel alignment with chart candlesticks,
  //    Globex Open, replay timestamps, and any micro/continuous contract basis.
  if (
    clientAnchor &&
    clientAnchor.hasFullBucket &&
    Number.isFinite(clientAnchor.open) &&
    clientAnchor.open > 0
  ) {
    const startMs = clientAnchor.bucketStartMs;
    const endMs = clientAnchor.bucketEndMs > startMs ? clientAnchor.bucketEndMs : startMs + intervalMs;
    const elapsedMs = Math.max(0, Math.min(intervalMs, nowMs - startMs));
    const elapsedFrac = round(Math.max(0, Math.min(0.99, elapsedMs / intervalMs)), 3);
    const minutesRemaining = Math.max(0, Math.round((intervalMs - elapsedMs) / 60_000));

    let prevObj: { high: number; low: number; bull: boolean } | null = null;
    if (
      clientAnchor.prevHigh !== undefined &&
      clientAnchor.prevHigh !== null &&
      clientAnchor.prevLow !== undefined &&
      clientAnchor.prevLow !== null &&
      clientAnchor.prevHigh > clientAnchor.prevLow
    ) {
      prevObj = {
        high: clientAnchor.prevHigh,
        low: clientAnchor.prevLow,
        bull: clientAnchor.prevBull !== false,
      };
    } else {
      prevObj = await lookupPrevFromParquet(startMs);
    }

    let o = clientAnchor.open;
    let h = Math.max(clientAnchor.high, o);
    let l = Math.min(clientAnchor.low, o);
    let c = clientAnchor.close;
    if (liveSpot !== undefined && Number.isFinite(liveSpot) && liveSpot > 0) {
      c = liveSpot;
      if (liveSpot > h) h = liveSpot;
      if (liveSpot < l) l = liveSpot;
    }

    return {
      slotEt: tf === "1d" ? "18:00" : clientAnchor.slotEt,
      bucketStartMs: startMs,
      bucketEndMs: endMs,
      elapsedFrac,
      minutesRemaining,
      anchorQuality: "live",
      live: { open: o, high: h, low: l, close: c, barsCount: Math.max(1, Math.floor(elapsedMs / 60_000)) },
      prev: prevObj,
    };
  }

  // 1. Primary server-side fallback (e.g. zoomed-in 1m chart that doesn't reach 18:00 ET):
  //    aggregate from live_storage_-<ROOT>.parquet filtered strictly at time <= nowMs.
  if (livePath) {
    try {
      const bExpr = bucketExprForTf(tf, "time");
      // Only scan last 5 days of 1m bars up to nowMs -> ~7,000 rows, < 10ms in DuckDB
      const cutoffMs = nowMs - 5 * 86_400_000;
      const rows = await store.all(`
        WITH b AS (
          SELECT
            ${bExpr} AS b_ny,
            time, open, high, low, close
          FROM read_parquet(${sqlPath(livePath)})
          WHERE time >= ${cutoffMs} AND time <= ${nowMs}
        )
        SELECT
          CAST(epoch(timezone('America/New_York', b_ny)) AS BIGINT) * 1000 AS start_ms,
          CAST(strftime(b_ny, '%H:%M') AS VARCHAR) AS slot_et,
          arg_min(open, time) AS o,
          max(high) AS h,
          min(low) AS l,
          arg_max(close, time) AS c,
          max(time) AS last_ts,
          count(*)::INT AS cnt
        FROM b
        GROUP BY b_ny
        ORDER BY start_ms DESC
        LIMIT 2
      `);

      if (rows.length >= 1) {
        const cur = rows[0]!;
        let prv = rows.length >= 2 ? rows[1]! : null;
        const startMs = asNum(cur.start_ms) ?? nowMs;
        const endMs = startMs + intervalMs;
        const slotEt = tf === "1d" ? "18:00" : (asStr(cur.slot_et) ?? "00:00");
        const lastTs = asNum(cur.last_ts) ?? startMs;
        const cnt = asNum(cur.cnt) ?? 0;

        let o = asNum(cur.o) ?? 0;
        let h = asNum(cur.h) ?? o;
        let l = asNum(cur.l) ?? o;
        let c = asNum(cur.c) ?? o;

        // Only merge liveSpot if live_storage is from the same bucket & within 3% price scale
        // (prevents gluing a different day/contract onto liveSpot).
        const sameBucket = nowMs >= startMs && nowMs <= endMs + 120_000;
        const spotCloseEnough =
          liveSpot !== undefined &&
          Number.isFinite(liveSpot) &&
          liveSpot > 0 &&
          o > 0 &&
          Math.abs(liveSpot - o) / o < 0.03;

        if (sameBucket && spotCloseEnough && liveSpot !== undefined) {
          c = liveSpot;
          if (liveSpot > h) h = liveSpot;
          if (liveSpot < l) l = liveSpot;
        }

        // For 1d, prefer official CME settlement prev bar if live_storage doesn't have 2 full days
        let prevObj: { high: number; low: number; bull: boolean } | null = null;
        if (prv) {
          const po = asNum(prv.o) ?? 0;
          const ph = asNum(prv.h) ?? 0;
          const pl = asNum(prv.l) ?? 0;
          const pc = asNum(prv.c) ?? 0;
          if (ph > pl) prevObj = { high: ph, low: pl, bull: pc >= po };
        }
        if (!prevObj && tf === "1d" && daily1dPath) {
          prevObj = await lookupPrevFromParquet(startMs);
        }

        const effectiveNow = Math.max(lastTs, Math.min(nowMs, endMs));
        const elapsedMs = Math.max(0, Math.min(intervalMs, effectiveNow - startMs));
        const elapsedFrac = round(Math.max(0, Math.min(0.99, elapsedMs / intervalMs)), 3);
        const minutesRemaining = Math.max(0, Math.round((intervalMs - elapsedMs) / 60_000));
        const expectedBars = Math.max(1, Math.floor(elapsedMs / 60_000));
        const coverage = cnt / expectedBars;
        const anchorQuality: "live" | "partial" = coverage >= 0.6 || cnt >= 2 ? "live" : "partial";

        if (o > 0 && (sameBucket || !clientAnchor)) {
          return {
            slotEt,
            bucketStartMs: startMs,
            bucketEndMs: endMs,
            elapsedFrac,
            minutesRemaining,
            anchorQuality,
            live: { open: o, high: h, low: l, close: c, barsCount: cnt },
            prev: prevObj,
          };
        }
      }
    } catch {
      // Fall through to partial clientAnchor / cs_candles fallback
    }
  }

  // 1b. Partial client anchor fallback (e.g. replaying an older date not in live_storage)
  if (clientAnchor && Number.isFinite(clientAnchor.open) && clientAnchor.open > 0) {
    const startMs = clientAnchor.bucketStartMs;
    const endMs = clientAnchor.bucketEndMs > startMs ? clientAnchor.bucketEndMs : startMs + intervalMs;
    const elapsedMs = Math.max(0, Math.min(intervalMs, nowMs - startMs));
    const elapsedFrac = round(Math.max(0, Math.min(0.99, elapsedMs / intervalMs)), 3);
    const minutesRemaining = Math.max(0, Math.round((intervalMs - elapsedMs) / 60_000));
    return {
      slotEt: tf === "1d" ? "18:00" : clientAnchor.slotEt,
      bucketStartMs: startMs,
      bucketEndMs: endMs,
      elapsedFrac,
      minutesRemaining,
      anchorQuality: "partial",
      live: {
        open: clientAnchor.open,
        high: clientAnchor.high,
        low: clientAnchor.low,
        close: clientAnchor.close,
        barsCount: 1,
      },
      prev:
        clientAnchor.prevHigh !== undefined &&
        clientAnchor.prevHigh !== null &&
        clientAnchor.prevLow !== undefined &&
        clientAnchor.prevLow !== null &&
        clientAnchor.prevHigh > clientAnchor.prevLow
          ? {
              high: clientAnchor.prevHigh,
              low: clientAnchor.prevLow,
              bull: clientAnchor.prevBull !== false,
            }
          : null,
    };
  }

  // 2. Fallback: latest row from cs_candles at or before nowMs (useful in unit tests / offline fixtures)
  const latest = await store.one(`
    SELECT bar_ts, coalesce(slot_et, '18:00') AS slot_et,
           c2_h, c2_l, c2_dir, c3_o, c3_h, c3_l, c3_c
    FROM cs_candles
    WHERE symbol = ${sqlStr(symCfg.symbol)} AND tf = ${sqlStr(tf)} AND bar_ts <= ${nowMs}
    ORDER BY bar_ts DESC
    LIMIT 1
  `);
  if (!latest) return null;
  const startMs = asNum(latest.bar_ts) ?? nowMs;
  const endMs = startMs + intervalMs;
  let o = asNum(latest.c3_o) ?? 0;
  let h = asNum(latest.c3_h) ?? o;
  let l = asNum(latest.c3_l) ?? o;
  let c = asNum(latest.c3_c) ?? o;
  if (
    liveSpot !== undefined &&
    Number.isFinite(liveSpot) &&
    liveSpot > 0 &&
    o > 0 &&
    Math.abs(liveSpot - o) / o < 0.03
  ) {
    c = liveSpot;
    if (liveSpot > h) h = liveSpot;
    if (liveSpot < l) l = liveSpot;
  }
  const c2H = asNum(latest.c2_h);
  const c2L = asNum(latest.c2_l);
  return {
    slotEt: tf === "1d" ? "18:00" : (asStr(latest.slot_et) ?? "00:00"),
    bucketStartMs: startMs,
    bucketEndMs: endMs,
    elapsedFrac: 0.5,
    minutesRemaining: Math.round(intervalMs / 120_000),
    anchorQuality: "fallback",
    live: { open: o, high: h, low: l, close: c, barsCount: 1 },
    prev:
      c2H !== null && c2L !== null && c2H > c2L
        ? { high: c2H, low: c2L, bull: asStr(latest.c2_dir) === "bull" }
        : null,
  };
}

/**
 * Compute component-based Bull & Bear projected OHLC anchored to `live.open`,
 * scaled by `volScaleFactor`, and converged toward `live` extremes as `elapsedFrac -> 1`.
 */
async function computeScenarioCandles(
  store: Store,
  symbol: string,
  tf: CandleScienceTf,
  slotEt: string,
  live: { open: number; high: number; low: number; close: number },
  elapsedFrac: number,
  volScaleFactor: number,
  tick: number,
): Promise<{ bull: MtfProjectedOhlc | null; bear: MtfProjectedOhlc | null }> {
  const slotFilter = tf === "1d" ? "" : `AND slot_et = ${sqlStr(slotEt)}`;
  const row = await store.one(`
    SELECT
      median(CASE WHEN c3_c > c3_o AND c3_o > 0 THEN ((c3_c - c3_o) / c3_o) * 10000 END) AS bull_body,
      median(CASE WHEN c3_c > c3_o AND c3_o > 0 THEN ((c3_h - c3_c) / c3_o) * 10000 END) AS bull_uw,
      median(CASE WHEN c3_c > c3_o AND c3_o > 0 THEN ((c3_o - c3_l) / c3_o) * 10000 END) AS bull_lw,
      median(CASE WHEN c3_c < c3_o AND c3_o > 0 THEN ((c3_o - c3_c) / c3_o) * 10000 END) AS bear_body,
      median(CASE WHEN c3_c < c3_o AND c3_o > 0 THEN ((c3_h - c3_o) / c3_o) * 10000 END) AS bear_uw,
      median(CASE WHEN c3_c < c3_o AND c3_o > 0 THEN ((c3_c - c3_l) / c3_o) * 10000 END) AS bear_lw
    FROM cs_candles
    WHERE symbol = ${sqlStr(symbol)}
      AND tf = ${sqlStr(tf)}
      AND complete = TRUE
      AND roll_safe = TRUE
      ${slotFilter}
  `);
  if (!row || !(live.open > 0)) return { bull: null, bear: null };

  // Late-candle convergence: only the remaining extension beyond live extremes shrinks
  const shrink = 1 - 0.75 * Math.max(0, Math.min(1, (elapsedFrac - 0.45) / 0.5));

  const buildOne = (dir: "bull" | "bear"): MtfProjectedOhlc | null => {
    const rawBody = asNum(row[`${dir}_body`]);
    const rawUw = asNum(row[`${dir}_uw`]);
    const rawLw = asNum(row[`${dir}_lw`]);
    if (rawBody === null || rawUw === null || rawLw === null) return null;

    const bodyBps = Math.max(0.5, rawBody * volScaleFactor);
    const uwBps = Math.max(0.25, rawUw * volScaleFactor);
    const lwBps = Math.max(0.25, rawLw * volScaleFactor);

    const bodyPts = (bodyBps * live.open) / 10_000;
    const uwPts = (uwBps * live.open) / 10_000;
    const lwPts = (lwBps * live.open) / 10_000;

    let closeRaw = dir === "bull" ? live.open + Math.max(bodyPts, tick) : live.open - Math.max(bodyPts, tick);
    // Converge close gently if live price already pushed past it in the favored direction
    if (dir === "bull" && live.close > closeRaw) {
      closeRaw = live.close;
    } else if (dir === "bear" && live.close < closeRaw) {
      closeRaw = live.close;
    }
    const bodyTop = Math.max(live.open, closeRaw);
    const bodyBot = Math.min(live.open, closeRaw);

    const hStat = bodyTop + Math.max(uwPts, tick);
    const lStat = bodyBot - Math.max(lwPts, tick);

    // Live-envelop invariant: projected extremes always enclose live extremes
    const hProj = live.high + Math.max(0, hStat - live.high) * shrink;
    const lProj = live.low - Math.max(0, live.low - lStat) * shrink;

    const openPx = roundToTick(live.open, tick);
    const closePx = roundToTick(closeRaw, tick);
    const highPx = roundToTick(Math.max(hProj, openPx, closePx, live.high), tick);
    const lowPx = roundToTick(Math.min(lProj, openPx, closePx, live.low), tick);

    return {
      open: openPx,
      high: highPx,
      low: lowPx,
      close: closePx,
      bodyBps: round(bodyBps, 2),
      upperWickBps: round(uwBps, 2),
      lowerWickBps: round(lwBps, 2),
    };
  };

  return { bull: buildOne("bull"), bear: buildOne("bear") };
}

const mtfCache = new Map<string, { expiresAt: number; value: MtfCandleProjectionResult }>();
const MTF_CACHE_TTL_MS = 10_000;

export async function runMtfCandleProjection(
  store: Store,
  config: EdgeStatsConfig,
  req: MtfCandleProjectionRequest,
): Promise<MtfCandleProjectionResult> {
  await ensureDailyTables(store);
  const symCfg = findSymbol(config, req.symbol);
  const tfs: CandleScienceTf[] =
    req.tfs && req.tfs.length > 0 ? req.tfs : ["1h", "4h", "1d"];
  const halfLifeSessions = req.halfLifeSessions ?? 250;
  const volScale = req.volScale !== false;
  const macroFilter = req.macroFilter ?? "off";
  const minN = req.minN ?? config.minN.warn ?? 30;
  const tick = tickForSymbol(symCfg.symbol);

  const refNowMs =
    req.asOfMs !== undefined && Number.isFinite(req.asOfMs) && req.asOfMs > 0
      ? req.asOfMs
      : Date.now();

  const cacheKey = JSON.stringify({
    s: symCfg.symbol,
    tfs,
    hl: halfLifeSessions,
    vs: volScale,
    mf: macroFilter,
    mn: minN,
    asOfMin: Math.floor(refNowMs / 60_000),
    spot: req.liveSpot !== undefined ? Math.round(req.liveSpot) : null,
    ca: req.clientAnchors
      ? Object.fromEntries(
          Object.entries(req.clientAnchors).map(([k, v]) => [
            k,
            v ? [v.bucketStartMs, v.hasFullBucket, Math.round(v.open * 4)] : null,
          ]),
        )
      : null,
  });
  const hit = mtfCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) return hit.value;

  const livePath = resolveLiveParquet(symCfg, store);
  const daily1dPath = resolveDaily1dParquet(symCfg, store);

  const columns: MtfCandleColumn[] = [];
  for (const tf of tfs) {
    const anchor = await resolveAuthoritativeAnchor(
      store,
      symCfg,
      tf,
      livePath,
      daily1dPath,
      refNowMs,
      req.liveSpot,
      req.clientAnchors?.[tf],
    );
    if (!anchor) continue;

    const proj = await runCandleProjection(store, config, {
      symbol: symCfg.symbol,
      tf,
      ...(tf !== "1d" ? { slot: anchor.slotEt } : {}),
      open: anchor.live.open,
      prevHigh: anchor.prev?.high,
      prevLow: anchor.prev?.low,
      prevBull: anchor.prev?.bull,
      liveHigh: anchor.live.high,
      liveLow: anchor.live.low,
      elapsedFrac: anchor.elapsedFrac,
      halfLifeSessions,
      volScale,
      macroFilter,
      minN,
      includeRadar: false,
      includeDrift: true,
    });

    const scenarios = await computeScenarioCandles(
      store,
      symCfg.symbol,
      tf,
      anchor.slotEt,
      anchor.live,
      anchor.elapsedFrac,
      proj.meta.volScaleFactor,
      tick,
    );

    const rp = proj.rangeProbability;
    const domProb =
      rp.condDirection === "UP"
        ? rp.condAboveRate
        : rp.condDirection === "DOWN"
          ? rp.condBelowRate
          : null;
    const bullCloseRate =
      proj.meta.n > 0 ? round(proj.meta.bullCount / proj.meta.n, 4) : null;
    const noEdge = domProb === null || domProb < 0.58;
    const alignedSide: "below" | "above" | "both" =
      rp.condDirection === "UP"
        ? "below"
        : rp.condDirection === "DOWN"
          ? "above"
          : "both";

    const bandPx = (bands: Array<{ p: number; price: number | null }>, targetP: number): number | null => {
      const found = bands.find((b) => Math.abs(b.p - targetP) < 0.005);
      return found?.price !== null && found?.price !== undefined ? roundToTick(found.price, tick) : null;
    };

    columns.push({
      tf,
      slotEt: anchor.slotEt,
      bucketStartMs: anchor.bucketStartMs,
      bucketEndMs: anchor.bucketEndMs,
      elapsedFrac: anchor.elapsedFrac,
      minutesRemaining: anchor.minutesRemaining,
      anchorQuality: anchor.anchorQuality,
      live: anchor.live,
      prev: anchor.prev,
      n: proj.meta.n,
      volScaleFactor: proj.meta.volScaleFactor,
      bias: {
        dir: rp.condDirection,
        prob: domProb,
        bullCloseRate,
        edgeVsGeometryPp: rp.geometryBaseline.edgeVsGeometryPp,
        resolveRate: rp.resolveRate,
        qualifies70: rp.qualifies70,
        noEdge,
        bucketLabel: rp.bucketLabel,
      },
      projected: scenarios,
      csBias: proj.csBias,
      mfeMae: {
        up: {
          p30: bandPx(proj.wickScience.extensionZones.up, 0.7),
          p50: bandPx(proj.wickScience.extensionZones.up, 0.5),
          p70: bandPx(proj.wickScience.extensionZones.up, 0.3),
        },
        down: {
          p30: bandPx(proj.wickScience.extensionZones.down, 0.7),
          p50: bandPx(proj.wickScience.extensionZones.down, 0.5),
          p70: bandPx(proj.wickScience.extensionZones.down, 0.3),
        },
        maeBelowP50:
          proj.wickScience.wickZones.below.medPrice !== null
            ? roundToTick(proj.wickScience.wickZones.below.medPrice, tick)
            : null,
        maeAboveP50:
          proj.wickScience.wickZones.above.medPrice !== null
            ? roundToTick(proj.wickScience.wickZones.above.medPrice, tick)
            : null,
      },
      wickZone: {
        alignedSide,
        below: {
          fromPrice: proj.wickScience.wickZones.below.fromPrice,
          toPrice: proj.wickScience.wickZones.below.toPrice,
          revRate: proj.wickScience.wickZones.below.causalReversalRate,
        },
        above: {
          fromPrice: proj.wickScience.wickZones.above.fromPrice,
          toPrice: proj.wickScience.wickZones.above.toPrice,
          revRate: proj.wickScience.wickZones.above.causalReversalRate,
        },
      },
      driftPp: proj.driftScorecard?.driftPp ?? null,
    });
  }

  const result: MtfCandleProjectionResult = {
    symbol: symCfg.symbol,
    asOfMs: refNowMs,
    tickSize: tick,
    columns,
    disclaimer: DISCLAIMER,
  };
  mtfCache.set(cacheKey, { expiresAt: Date.now() + MTF_CACHE_TTL_MS, value: result });
  return result;
}
