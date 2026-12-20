import { DateTime } from "luxon";

export type HuntDirection = "long" | "short" | "flat";
export type LocationVerdict = "READY" | "WAIT" | "DANGER" | "NEUTRAL";
export type HourlyQuarter = "Q1" | "Q2" | "Q3" | "Q4";

export interface CandleBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface FvgZone {
  side: "bullish" | "bearish";
  timeframe: string;
  bottom: number;
  top: number;
  mid: number;
  formedAt: number;
  mitigated: boolean;
  tapped: boolean;
  distBps: number;
}

export interface HtfLevel {
  label: string;
  price: number;
  distBps: number;
  role: "WALL" | "TARGET" | "NEAR";
  kind: "weekly" | "daily" | "session" | "orb" | "round";
}

export interface TfPdState {
  timeframe: string;
  high: number;
  low: number;
  eq: number;
  pct: number;
  zone: "PREMIUM" | "DISCOUNT" | "EQ";
  lookback: number;
  barCount: number;
}

export interface WaveKeltnerState {
  ema34High: number;
  ema34Close: number;
  ema34Low: number;
  atr14: number;
  keltnerAtr: number;
  keltnerState: "outer_upper" | "upper" | "inside" | "lower" | "outer_lower";
  clockAngle: "12-2 BULL" | "4-6 BEAR" | "3 FLAT";
  slopeAtr: number;
}

export interface LocationSnapshot {
  symbol: string;
  price: number;
  asOfUtc: string;
  hunt: HuntDirection;
  quarter: HourlyQuarter;
  mtfPd: Record<"15s" | "1m" | "5m" | "15m", TfPdState | null>;
  allPremium: boolean;
  allDiscount: boolean;
  discountFvgsBelow: FvgZone[];
  premiumFvgsAbove: FvgZone[];
  htfFvgs: FvgZone[];
  waveKeltner: WaveKeltnerState | null;
  nearestWall: HtfLevel | null;
  nearestTarget: HtfLevel | null;
  levels: HtfLevel[];
  dolPrice: number | null;
  dolRoomBps: number | null;
  verdict: LocationVerdict;
  reasons: string[];
  stripText: string;
  voiceCue: { key: string; text: string } | null;
}

export interface LocationEvalInputs {
  symbol: string;
  price?: number;
  asOfUtc?: string;
  nowIso?: string;
  hunt?: HuntDirection;
  dolPrice?: number | null;
  barsByTf: Partial<Record<"15s" | "1m" | "5m" | "15m" | "1h" | "4h" | "1d", CandleBar[]>>;
}

export interface FetchLiveLocationOptions {
  symbol?: string;
  hunt?: HuntDirection;
  dolPrice?: number | null;
  chartdUrl?: string;
  fetchFn?: typeof fetch;
  nowIso?: string;
  bypassCache?: boolean;
}

const DEFAULT_CHARTD_URL = "http://127.0.0.1:8001";
const CHARTD_TIMEOUT_MS = 2000;
const CHARTD_LARGE_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 4000;
const SLOW_BAR_CACHE_TTL_MS = 30_000;

const snapshotCache = new Map<string, { expiresAt: number; snapshot: LocationSnapshot }>();
const inFlightSnapshots = new Map<string, Promise<LocationSnapshot>>();
const slowBarCache = new Map<string, { expiresAt: number; bars: CandleBar[] }>();
const inFlightSlowBars = new Map<string, Promise<CandleBar[]>>();
const resampledBarCache = new WeakMap<
  CandleBar[],
  { bars5m: CandleBar[]; bars15m: CandleBar[]; bars1h: CandleBar[]; bars4h: CandleBar[] }
>();

function round1(val: number): number {
  return Number(val.toFixed(1));
}

export function calcBps(a: number, b: number, refPrice: number): number {
  if (!Number.isFinite(refPrice) || refPrice <= 0) return 0;
  return ((a - b) / refPrice) * 10_000;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function normalizeCandleTimeMs(rawTime: number): number {
  return rawTime < 1e12 ? rawTime * 1000 : rawTime;
}

export async function fetchChartdBars(
  symbol: string,
  freq: string,
  limit: number,
  baseUrl = DEFAULT_CHARTD_URL,
  fetchFn: typeof fetch = fetch,
  extraQuery?: { toMs?: number },
): Promise<CandleBar[]> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  let url = `${cleanBase}/history?symbol=${encodeURIComponent(symbol)}&freq=${encodeURIComponent(freq)}&limit=${encodeURIComponent(String(limit))}`;
  if (extraQuery?.toMs && Number.isFinite(extraQuery.toMs) && extraQuery.toMs > 0) {
    url += `&to=${Math.trunc(extraQuery.toMs)}`;
  }

  const timeoutMs = limit >= 1000 ? CHARTD_LARGE_TIMEOUT_MS : CHARTD_TIMEOUT_MS;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, controller ? { signal: controller.signal } : undefined);
    if (!res.ok) return [];
    const payload = (await res.json()) as
      | { candles?: unknown[]; bars?: unknown[] }
      | unknown[];
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.candles)
        ? payload.candles
        : Array.isArray(payload?.bars)
          ? payload.bars
          : [];
    const bars: CandleBar[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const t = Number(row.time);
      const o = Number(row.open);
      const h = Number(row.high);
      const l = Number(row.low);
      const c = Number(row.close);
      if (![t, o, h, l, c].every(Number.isFinite)) continue;
      const v = row.volume !== undefined ? Number(row.volume) : undefined;
      bars.push({
        time: normalizeCandleTimeMs(t),
        open: o,
        high: h,
        low: l,
        close: c,
        ...(v !== undefined && Number.isFinite(v) ? { volume: v } : {}),
      });
    }
    bars.sort((a, b) => a.time - b.time);
    return bars;
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function resampleOhlcBars(bars: CandleBar[], tfMinutes: number): CandleBar[] {
  if (bars.length === 0 || tfMinutes <= 1) return bars;
  const buckets = new Map<number, CandleBar>();
  const bucketMs = tfMinutes * 60_000;

  for (const b of bars) {
    let key: number;
    if (tfMinutes === 240) {
      // Align 4h futures buckets to CME 18:00 ET session open (18, 22, 02, 06, 10, 14 ET)
      const dt = DateTime.fromMillis(b.time, { zone: "America/New_York" });
      const offsetHours = (dt.hour - 18 + 24) % 24;
      const bucketIdx = Math.floor(offsetHours / 4);
      const bucketStartHourOffset = bucketIdx * 4;
      const sessionBase =
        dt.hour >= 18
          ? dt.set({ hour: 18, minute: 0, second: 0, millisecond: 0 })
          : dt.minus({ days: 1 }).set({ hour: 18, minute: 0, second: 0, millisecond: 0 });
      key = sessionBase.plus({ hours: bucketStartHourOffset }).toMillis();
    } else {
      key = Math.floor(b.time / bucketMs) * bucketMs;
    }

    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        time: key,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        ...(b.volume !== undefined ? { volume: b.volume } : {}),
      });
    } else {
      existing.high = Math.max(existing.high, b.high);
      existing.low = Math.min(existing.low, b.low);
      existing.close = b.close;
      if (b.volume !== undefined) {
        existing.volume = (existing.volume ?? 0) + b.volume;
      }
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

function medianDeltaMs(bars: CandleBar[]): number {
  if (bars.length < 2) return 0;
  const deltas: number[] = [];
  const start = Math.max(1, bars.length - 25);
  for (let i = start; i < bars.length; i++) {
    const d = bars[i]!.time - bars[i - 1]!.time;
    if (d > 0) deltas.push(d);
  }
  if (deltas.length === 0) return 0;
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)]!;
}

export function computeDealingRangePd(
  bars: CandleBar[],
  lookback: number,
  timeframe = "",
): TfPdState | null {
  if (bars.length === 0) return null;
  const slice = bars.slice(-Math.max(1, lookback));
  let high = -Infinity;
  let low = Infinity;
  for (const b of slice) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
  }
  const close = slice[slice.length - 1]!.close;
  const eq = (high + low) / 2;
  const span = high - low;
  const pct = span <= 0 ? 50 : clamp(((close - low) / span) * 100, 0, 100);
  const roundedPct = round1(pct);
  const zone: TfPdState["zone"] =
    roundedPct > 55 ? "PREMIUM" : roundedPct < 45 ? "DISCOUNT" : "EQ";

  return {
    timeframe,
    high,
    low,
    eq,
    pct: roundedPct,
    zone,
    lookback,
    barCount: slice.length,
  };
}

export function detectOpenFvgs(
  bars: CandleBar[],
  timeframe: string,
  maxPerSide = 5,
): FvgZone[] {
  if (bars.length < 3) return [];
  const currentClose = bars[bars.length - 1]!.close;
  const bullish: FvgZone[] = [];
  const bearish: FvgZone[] = [];

  for (let i = 2; i < bars.length; i++) {
    const prev2 = bars[i - 2]!;
    const curr = bars[i]!;

    if (curr.low > prev2.high) {
      const bottom = prev2.high;
      const top = curr.low;
      let mitigated = false;
      for (let j = i + 1; j < bars.length; j++) {
        if (bars[j]!.low <= bottom) {
          mitigated = true;
          break;
        }
      }
      if (!mitigated) {
        const tapStart = Math.max(i + 1, bars.length - 2);
        let tapped = false;
        for (let j = tapStart; j < bars.length; j++) {
          const b = bars[j]!;
          if (b.low <= top && b.high >= bottom) {
            tapped = true;
            break;
          }
        }
        const rawDist =
          currentClose >= bottom && currentClose <= top
            ? 0
            : currentClose > top
              ? calcBps(top, currentClose, currentClose)
              : calcBps(bottom, currentClose, currentClose);
        bullish.push({
          side: "bullish",
          timeframe,
          bottom,
          top,
          mid: (bottom + top) / 2,
          formedAt: curr.time,
          mitigated: false,
          tapped,
          distBps: round1(rawDist),
        });
      }
    }

    if (curr.high < prev2.low) {
      const bottom = curr.high;
      const top = prev2.low;
      let mitigated = false;
      for (let j = i + 1; j < bars.length; j++) {
        if (bars[j]!.high >= top) {
          mitigated = true;
          break;
        }
      }
      if (!mitigated) {
        const tapStart = Math.max(i + 1, bars.length - 2);
        let tapped = false;
        for (let j = tapStart; j < bars.length; j++) {
          const b = bars[j]!;
          if (b.high >= bottom && b.low <= top) {
            tapped = true;
            break;
          }
        }
        const rawDist =
          currentClose >= bottom && currentClose <= top
            ? 0
            : currentClose < bottom
              ? calcBps(bottom, currentClose, currentClose)
              : calcBps(top, currentClose, currentClose);
        bearish.push({
          side: "bearish",
          timeframe,
          bottom,
          top,
          mid: (bottom + top) / 2,
          formedAt: curr.time,
          mitigated: false,
          tapped,
          distBps: round1(rawDist),
        });
      }
    }
  }

  bullish.sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
  bearish.sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));

  return [...bullish.slice(0, maxPerSide), ...bearish.slice(0, maxPerSide)].sort(
    (a, b) => Math.abs(a.distBps) - Math.abs(b.distBps),
  );
}

function computeEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length);
  out[0] = values[0]!;
  for (let i = 1; i < values.length; i++) {
    out[i] = values[i]! * k + out[i - 1]! * (1 - k);
  }
  return out;
}

function computeAtr14(bars: CandleBar[]): number {
  if (bars.length === 0) return 0;
  const trs: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    if (i === 0) {
      trs.push(b.high - b.low);
    } else {
      const prevClose = bars[i - 1]!.close;
      trs.push(
        Math.max(
          b.high - b.low,
          Math.abs(b.high - prevClose),
          Math.abs(b.low - prevClose),
        ),
      );
    }
  }
  const period = 14;
  if (trs.length <= period) {
    return trs.reduce((acc, x) => acc + x, 0) / trs.length;
  }
  let atr = trs.slice(0, period).reduce((acc, x) => acc + x, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]!) / period;
  }
  return atr;
}

export function classifyKeltnerState(
  keltnerAtr: number,
): WaveKeltnerState["keltnerState"] {
  if (keltnerAtr >= 2.5) return "outer_upper";
  if (keltnerAtr >= 1.5) return "upper";
  if (keltnerAtr <= -2.5) return "outer_lower";
  if (keltnerAtr <= -1.5) return "lower";
  return "inside";
}

export function computeWaveKeltner(bars: CandleBar[]): WaveKeltnerState | null {
  if (bars.length < 15) return null;
  const emaHighSeries = computeEmaSeries(
    bars.map((b) => b.high),
    34,
  );
  const emaCloseSeries = computeEmaSeries(
    bars.map((b) => b.close),
    34,
  );
  const emaLowSeries = computeEmaSeries(
    bars.map((b) => b.low),
    34,
  );
  const atr14 = computeAtr14(bars);
  if (!Number.isFinite(atr14) || atr14 <= 0) return null;

  const lastIdx = bars.length - 1;
  const ema34High = emaHighSeries[lastIdx]!;
  const ema34Close = emaCloseSeries[lastIdx]!;
  const ema34Low = emaLowSeries[lastIdx]!;
  const close = bars[lastIdx]!.close;

  const keltnerAtr = (close - ema34Close) / atr14;
  const keltnerState = classifyKeltnerState(keltnerAtr);

  const lookbackIdx = Math.max(0, lastIdx - 5);
  const slopeAtr = (ema34Close - emaCloseSeries[lookbackIdx]!) / atr14;
  const clockAngle: WaveKeltnerState["clockAngle"] =
    slopeAtr >= 0.1 ? "12-2 BULL" : slopeAtr <= -0.1 ? "4-6 BEAR" : "3 FLAT";

  return {
    ema34High,
    ema34Close,
    ema34Low,
    atr14,
    keltnerAtr: Number(keltnerAtr.toFixed(2)),
    keltnerState,
    clockAngle,
    slopeAtr: Number(slopeAtr.toFixed(2)),
  };
}

export function computeHourlyQuarter(nowIso?: string): HourlyQuarter {
  const dt = nowIso
    ? DateTime.fromISO(nowIso, { zone: "America/New_York" })
    : DateTime.now().setZone("America/New_York");
  const validDt = dt.isValid ? dt : DateTime.now().setZone("America/New_York");
  const minute = validDt.minute;
  if (minute < 15) return "Q1";
  if (minute < 30) return "Q2";
  if (minute < 45) return "Q3";
  return "Q4";
}

function tradingDateOfBar(tsMs: number): DateTime {
  const dt = DateTime.fromMillis(tsMs, { zone: "America/New_York" });
  return dt.hour >= 18 ? dt.plus({ days: 1 }).startOf("day") : dt.startOf("day");
}

function normalizeSymbolFamily(symbol: string): "NQ" | "ES" | "OTHER" {
  const clean = symbol.trim().toUpperCase().replace(/^\//, "");
  if (clean.startsWith("MNQ") || clean.startsWith("NQ")) return "NQ";
  if (clean.startsWith("MES") || clean.startsWith("ES")) return "ES";
  return "OTHER";
}

function makeHtfLevel(
  label: string,
  price: number,
  currentPrice: number,
  kind: HtfLevel["kind"],
): HtfLevel {
  const distBps = round1(calcBps(price, currentPrice, currentPrice));
  const absDist = Math.abs(distBps);
  const role: HtfLevel["role"] =
    absDist <= 10 ? "WALL" : absDist >= 15 ? "TARGET" : "NEAR";
  return { label, price, distBps, role, kind };
}

export function extractHtfLevels(
  barsByTf: Partial<Record<"15s" | "1m" | "5m" | "15m" | "1h" | "4h" | "1d", CandleBar[]>>,
  currentPrice: number,
  symbol: string,
): HtfLevel[] {
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return [];
  const levels: HtfLevel[] = [];

  const dailyBars = [...(barsByTf["1d"] ?? [])].sort((a, b) => a.time - b.time);
  if (dailyBars.length > 0) {
    const byWeek = new Map<string, CandleBar[]>();
    const weekOrder: string[] = [];
    for (const b of dailyBars) {
      const td = tradingDateOfBar(b.time);
      const wk = `${td.weekYear}-W${String(td.weekNumber).padStart(2, "0")}`;
      if (!byWeek.has(wk)) {
        byWeek.set(wk, []);
        weekOrder.push(wk);
      }
      byWeek.get(wk)!.push(b);
    }

    const currentWeekKey = weekOrder[weekOrder.length - 1]!;
    const currentWeekBars = byWeek.get(currentWeekKey)!;
    levels.push(
      makeHtfLevel("W-Open", currentWeekBars[0]!.open, currentPrice, "weekly"),
    );

    if (weekOrder.length >= 2) {
      const priorWeekBars = byWeek.get(weekOrder[weekOrder.length - 2]!)!;
      const pwClose = priorWeekBars[priorWeekBars.length - 1]!.close;
      const pwh = Math.max(...priorWeekBars.map((b) => b.high));
      const pwl = Math.min(...priorWeekBars.map((b) => b.low));
      levels.push(makeHtfLevel("PW Close", pwClose, currentPrice, "weekly"));
      levels.push(makeHtfLevel("PWH", pwh, currentPrice, "weekly"));
      levels.push(makeHtfLevel("PWL", pwl, currentPrice, "weekly"));
    }

    if (dailyBars.length >= 2) {
      const prevDay = dailyBars[dailyBars.length - 2]!;
      levels.push(makeHtfLevel("PDH", prevDay.high, currentPrice, "daily"));
      levels.push(makeHtfLevel("PDL", prevDay.low, currentPrice, "daily"));
      levels.push(makeHtfLevel("PDC", prevDay.close, currentPrice, "daily"));
    }
  }

  const intradaySource =
    barsByTf["1m"] && barsByTf["1m"].length > 0
      ? barsByTf["1m"]
      : barsByTf["5m"] && barsByTf["5m"].length > 0
        ? barsByTf["5m"]
        : barsByTf["15m"] ?? [];

  if (intradaySource.length > 0) {
    const sorted = [...intradaySource].sort((a, b) => a.time - b.time);
    const tagged = sorted.map((b) => {
      const dt = DateTime.fromMillis(b.time, { zone: "America/New_York" });
      return {
        bar: b,
        etDate: dt.toISODate()!,
        hhmm: dt.hour * 60 + dt.minute,
      };
    });

    const latestDate = tagged[tagged.length - 1]!.etDate;
    const todayBars = tagged.filter((x) => x.etDate === latestDate);
    const lastHhmm = todayBars[todayBars.length - 1]?.hhmm ?? 0;

    // Midnight Open (00:00 ET)
    const midnightBar = todayBars.find((x) => x.hhmm >= 0 && x.hhmm < 15);
    if (midnightBar) {
      levels.push(
        makeHtfLevel("Midnight Open", midnightBar.bar.open, currentPrice, "session"),
      );
    }

    // 09:30 RTH Open & AM 30m ORB (09:30-10:00 ET)
    const amOrbBars = todayBars.filter((x) => x.hhmm >= 9 * 60 + 30 && x.hhmm < 10 * 60);
    if (amOrbBars.length > 0) {
      levels.push(
        makeHtfLevel("09:30 RTH Open", amOrbBars[0]!.bar.open, currentPrice, "session"),
      );
      if (lastHhmm >= 9 * 60 + 55 || todayBars.some((x) => x.hhmm >= 10 * 60)) {
        const amH = Math.max(...amOrbBars.map((x) => x.bar.high));
        const amL = Math.min(...amOrbBars.map((x) => x.bar.low));
        const amM = (amH + amL) / 2;
        levels.push(makeHtfLevel("AM ORB H", amH, currentPrice, "orb"));
        levels.push(makeHtfLevel("AM ORB M", amM, currentPrice, "orb"));
        levels.push(makeHtfLevel("AM ORB L", amL, currentPrice, "orb"));
      }
    }

    // PM 30m ORB (13:30-14:00 ET)
    const pmOrbBars = todayBars.filter((x) => x.hhmm >= 13 * 60 + 30 && x.hhmm < 14 * 60);
    if (
      pmOrbBars.length > 0 &&
      (lastHhmm >= 13 * 60 + 55 || todayBars.some((x) => x.hhmm >= 14 * 60))
    ) {
      const pmH = Math.max(...pmOrbBars.map((x) => x.bar.high));
      const pmL = Math.min(...pmOrbBars.map((x) => x.bar.low));
      const pmM = (pmH + pmL) / 2;
      levels.push(makeHtfLevel("PM ORB H", pmH, currentPrice, "orb"));
      levels.push(makeHtfLevel("PM ORB M", pmM, currentPrice, "orb"));
      levels.push(makeHtfLevel("PM ORB L", pmL, currentPrice, "orb"));
    }
  }

  // Round numbers
  const family = normalizeSymbolFamily(symbol);
  if (family === "NQ" || family === "ES") {
    const offsets = family === "NQ" ? [0, 20, 50, 60, 80] : [0, 25, 50, 75];
    const baseCentury = Math.floor(currentPrice / 100) * 100;
    const candidates: number[] = [];
    for (const c of [baseCentury - 100, baseCentury, baseCentury + 100]) {
      for (const off of offsets) {
        candidates.push(c + off);
      }
    }
    const below = candidates
      .filter((p) => p <= currentPrice)
      .sort((a, b) => b - a)
      .slice(0, 2);
    const above = candidates
      .filter((p) => p > currentPrice)
      .sort((a, b) => a - b)
      .slice(0, 2);
    for (const p of [...below, ...above]) {
      levels.push(makeHtfLevel(`Round ${p}`, p, currentPrice, "round"));
    }
  }

  levels.sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
  return levels;
}

function shortSymbolLabel(symbol: string): string {
  const clean = symbol.trim().toUpperCase().replace(/^\//, "");
  return clean.endsWith("1") && clean.length > 2 ? clean.slice(0, -1) : clean;
}

function buildStripText(params: {
  symbol: string;
  pdPct: number;
  pdZone: TfPdState["zone"] | null;
  hunt: HuntDirection;
  discountCount: number;
  premiumCount: number;
  quarter: HourlyQuarter;
}): string {
  const sym = shortSymbolLabel(params.symbol);
  const zoneShort =
    params.pdZone === "PREMIUM"
      ? "PREM"
      : params.pdZone === "DISCOUNT"
        ? "DISC"
        : "EQ";
  const fvgSeg =
    params.hunt === "short"
      ? `${params.premiumCount} P-FVG`
      : params.hunt === "long"
        ? `${params.discountCount} D-FVG`
        : `${params.discountCount}D/${params.premiumCount}P`;

  const full = `${sym} ${Math.round(params.pdPct)}% ${zoneShort} · ${fvgSeg} · ${params.quarter}`;
  if (full.length <= 38) return full;
  const compact = `${sym} ${Math.round(params.pdPct)}% ${zoneShort} ${fvgSeg} ${params.quarter}`;
  return compact.slice(0, 38);
}

export function evaluateLocationSnapshot(inputs: LocationEvalInputs): LocationSnapshot {
  const hunt: HuntDirection = inputs.hunt ?? "flat";
  const bars15s = inputs.barsByTf["15s"] ?? [];
  const bars1m = inputs.barsByTf["1m"] ?? [];
  const bars5m = inputs.barsByTf["5m"] ?? [];
  const bars15m = inputs.barsByTf["15m"] ?? [];
  const bars1h = inputs.barsByTf["1h"] ?? [];
  const bars4h = inputs.barsByTf["4h"] ?? [];
  const bars1d = inputs.barsByTf["1d"] ?? [];

  const price =
    inputs.price && Number.isFinite(inputs.price) && inputs.price > 0
      ? inputs.price
      : bars15s[bars15s.length - 1]?.close ??
        bars1m[bars1m.length - 1]?.close ??
        bars5m[bars5m.length - 1]?.close ??
        bars15m[bars15m.length - 1]?.close ??
        bars1h[bars1h.length - 1]?.close ??
        bars4h[bars4h.length - 1]?.close ??
        bars1d[bars1d.length - 1]?.close ??
        0;

  const asOfUtc = inputs.asOfUtc ?? inputs.nowIso ?? new Date().toISOString();
  const quarter = computeHourlyQuarter(inputs.nowIso ?? inputs.asOfUtc);

  const mtfPd: LocationSnapshot["mtfPd"] = {
    "15s": computeDealingRangePd(bars15s, 240, "15s"),
    "1m": computeDealingRangePd(bars1m, 120, "1m"),
    "5m": computeDealingRangePd(bars5m, 120, "5m"),
    "15m": computeDealingRangePd(bars15m, 96, "15m"),
  };

  const presentPds = Object.values(mtfPd).filter((p): p is TfPdState => p !== null);
  const allPremium =
    presentPds.length >= 2 && presentPds.every((p) => p.zone === "PREMIUM");
  const allDiscount =
    presentPds.length >= 2 && presentPds.every((p) => p.zone === "DISCOUNT");

  const fvgs15s = detectOpenFvgs(bars15s, "15s");
  const fvgs1m = detectOpenFvgs(bars1m, "1m");
  const fvgs5m = detectOpenFvgs(bars5m, "5m");
  const fvgs15m = detectOpenFvgs(bars15m, "15m");
  const fvgs1h = detectOpenFvgs(bars1h, "1h");
  const fvgs4h = detectOpenFvgs(bars4h, "4h");
  const fvgs1d = detectOpenFvgs(bars1d, "1d");

  const intradayFvgs = [...fvgs15s, ...fvgs1m, ...fvgs5m, ...fvgs15m];
  const discountFvgsBelow = intradayFvgs
    .filter((f) => f.side === "bullish" && f.distBps <= 0)
    .sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));
  const premiumFvgsAbove = intradayFvgs
    .filter((f) => f.side === "bearish" && f.distBps >= 0)
    .sort((a, b) => Math.abs(a.distBps) - Math.abs(b.distBps));

  const htfFvgs = [...fvgs15m, ...fvgs1h, ...fvgs4h, ...fvgs1d].sort(
    (a, b) => Math.abs(a.distBps) - Math.abs(b.distBps),
  );

  const waveKeltner = computeWaveKeltner(bars15s.length >= 15 ? bars15s : bars1m);
  const levels = extractHtfLevels(inputs.barsByTf, price, inputs.symbol);
  const nearestWall = levels.find((l) => l.role === "WALL" && l.kind !== "round") ?? null;
  const nearestTarget =
    hunt === "long"
      ? levels.find((l) => l.role === "TARGET" && l.distBps >= 15) ??
        levels.find((l) => l.role === "TARGET") ??
        null
      : hunt === "short"
        ? levels.find((l) => l.role === "TARGET" && l.distBps <= -15) ??
          levels.find((l) => l.role === "TARGET") ??
          null
        : levels.find((l) => l.role === "TARGET") ?? null;

  const dolPrice =
    inputs.dolPrice != null && Number.isFinite(inputs.dolPrice) ? inputs.dolPrice : null;
  let dolRoomBps: number | null = null;
  if (dolPrice !== null && price > 0) {
    const rawRoom =
      hunt === "long"
        ? calcBps(dolPrice, price, price)
        : hunt === "short"
          ? calcBps(price, dolPrice, price)
          : Math.abs(calcBps(dolPrice, price, price));
    dolRoomBps = round1(rawRoom);
  }

  const primaryPd = mtfPd["15s"] ?? mtfPd["1m"] ?? mtfPd["5m"] ?? mtfPd["15m"];
  const pd15s = primaryPd?.pct ?? 50;
  const reasons: string[] = [];
  let verdict: LocationVerdict = "NEUTRAL";
  let voiceCue: { key: string; text: string } | null = null;

  if (hunt === "long") {
    const dangerReasons: string[] = [];
    if (pd15s >= 65 && discountFvgsBelow.length > 0) {
      dangerReasons.push(
        `15s in Premium (${Math.round(pd15s)}%) with ${discountFvgsBelow.length} open Discount FVG(s) below`,
      );
    }
    if (waveKeltner?.keltnerState === "outer_upper") {
      dangerReasons.push("Extended at +2.5 ATR Keltner outer upper band");
    }
    if (dolRoomBps !== null && dolRoomBps < 10) {
      dangerReasons.push(`Low DOL room (${dolRoomBps.toFixed(1)} bps < 10 bps)`);
    }
    if (allPremium) {
      dangerReasons.push("All MTF dealing ranges aligned in Premium");
    }

    const overheadWall = levels.find(
      (l) => l.role === "WALL" && l.kind !== "round" && l.distBps > 0 && l.distBps <= 10,
    );

    if (dangerReasons.length > 0) {
      verdict = "DANGER";
      reasons.push(...dangerReasons);
      if (dolRoomBps !== null && dolRoomBps < 10) {
        voiceCue = {
          key: "danger:dol_fomo",
          text: `FOMO warning: only ${dolRoomBps.toFixed(1)} basis points to draw on liquidity.`,
        };
      } else if (waveKeltner?.keltnerState === "outer_upper") {
        voiceCue = {
          key: "danger:outer_upper",
          text: "Extended at outer upper Keltner band. Do not chase long.",
        };
      } else if (pd15s >= 65 && discountFvgsBelow.length > 0) {
        voiceCue = {
          key: "danger:long_prem_dfvg",
          text: `Do not chase long at ${Math.round(pd15s)} percent premium with ${discountFvgsBelow.length} discount FVG below.`,
        };
      } else {
        voiceCue = {
          key: "danger:all_premium",
          text: "All timeframes aligned in premium. Wait for discount.",
        };
      }
    } else {
      const waitReasons: string[] = [];
      if (pd15s > 50) {
        waitReasons.push(`15s above EQ (${Math.round(pd15s)}%)`);
      }
      if (overheadWall) {
        waitReasons.push(
          `Overhead HTF wall ${overheadWall.label} at +${overheadWall.distBps.toFixed(1)} bps`,
        );
      }
      if (quarter === "Q2") {
        waitReasons.push("Hourly Q2 (:15-:29 ET) manipulation window");
      }

      if (waitReasons.length > 0) {
        verdict = "WAIT";
        reasons.push(...waitReasons);
        if (overheadWall) {
          voiceCue = {
            key: `wait:wall:${overheadWall.label}`,
            text: `Wait: overhead wall ${overheadWall.label} within 10 basis points.`,
          };
        }
      } else {
        const discountTapped = [...discountFvgsBelow, ...htfFvgs.filter((f) => f.side === "bullish")].some(
          (f) => f.tapped,
        );
        if (
          pd15s <= 48 &&
          (discountTapped ||
            waveKeltner?.keltnerState === "outer_lower" ||
            discountFvgsBelow.length === 0)
        ) {
          verdict = "READY";
          reasons.push(`Discount location (${Math.round(pd15s)}%)`);
          if (discountTapped) reasons.push("Discount FVG tapped");
          if (waveKeltner?.keltnerState === "outer_lower") {
            reasons.push("At -2.5 ATR Keltner outer lower band");
          }
          if (discountFvgsBelow.length === 0) {
            reasons.push("No open discount FVGs below");
          }
          voiceCue = {
            key: "ready:long",
            text: `Long location ready at ${Math.round(pd15s)} percent discount.`,
          };
        } else {
          verdict = "WAIT";
          reasons.push(
            `Price at ${Math.round(pd15s)}% awaiting discount FVG tap`,
          );
        }
      }
    }
  } else if (hunt === "short") {
    const dangerReasons: string[] = [];
    if (pd15s <= 35 && premiumFvgsAbove.length > 0) {
      dangerReasons.push(
        `15s in Discount (${Math.round(pd15s)}%) with ${premiumFvgsAbove.length} open Premium FVG(s) above`,
      );
    }
    if (waveKeltner?.keltnerState === "outer_lower") {
      dangerReasons.push("Extended at -2.5 ATR Keltner outer lower band");
    }
    if (dolRoomBps !== null && dolRoomBps < 10) {
      dangerReasons.push(`Low DOL room (${dolRoomBps.toFixed(1)} bps < 10 bps)`);
    }
    if (allDiscount) {
      dangerReasons.push("All MTF dealing ranges aligned in Discount");
    }

    const underfootWall = levels.find(
      (l) => l.role === "WALL" && l.kind !== "round" && l.distBps < 0 && l.distBps >= -10,
    );

    if (dangerReasons.length > 0) {
      verdict = "DANGER";
      reasons.push(...dangerReasons);
      if (dolRoomBps !== null && dolRoomBps < 10) {
        voiceCue = {
          key: "danger:dol_fomo",
          text: `FOMO warning: only ${dolRoomBps.toFixed(1)} basis points to draw on liquidity.`,
        };
      } else if (waveKeltner?.keltnerState === "outer_lower") {
        voiceCue = {
          key: "danger:outer_lower",
          text: "Extended at outer lower Keltner band. Do not chase short.",
        };
      } else if (pd15s <= 35 && premiumFvgsAbove.length > 0) {
        voiceCue = {
          key: "danger:short_disc_pfvg",
          text: `Do not chase short at ${Math.round(pd15s)} percent discount with ${premiumFvgsAbove.length} premium FVG above.`,
        };
      } else {
        voiceCue = {
          key: "danger:all_discount",
          text: "All timeframes aligned in discount. Wait for premium bounce.",
        };
      }
    } else {
      const waitReasons: string[] = [];
      if (pd15s < 50) {
        waitReasons.push(`15s below EQ (${Math.round(pd15s)}%)`);
      }
      if (underfootWall) {
        waitReasons.push(
          `Support HTF wall ${underfootWall.label} at ${underfootWall.distBps.toFixed(1)} bps`,
        );
      }
      if (quarter === "Q2") {
        waitReasons.push("Hourly Q2 (:15-:29 ET) manipulation window");
      }

      if (waitReasons.length > 0) {
        verdict = "WAIT";
        reasons.push(...waitReasons);
        if (underfootWall) {
          voiceCue = {
            key: `wait:wall:${underfootWall.label}`,
            text: `Wait: support wall ${underfootWall.label} within 10 basis points.`,
          };
        }
      } else {
        const premiumTapped = [...premiumFvgsAbove, ...htfFvgs.filter((f) => f.side === "bearish")].some(
          (f) => f.tapped,
        );
        if (
          pd15s >= 52 &&
          (premiumTapped ||
            waveKeltner?.keltnerState === "outer_upper" ||
            premiumFvgsAbove.length === 0)
        ) {
          verdict = "READY";
          reasons.push(`Premium location (${Math.round(pd15s)}%)`);
          if (premiumTapped) reasons.push("Premium FVG tapped");
          if (waveKeltner?.keltnerState === "outer_upper") {
            reasons.push("At +2.5 ATR Keltner outer upper band");
          }
          if (premiumFvgsAbove.length === 0) {
            reasons.push("No open premium FVGs above");
          }
          voiceCue = {
            key: "ready:short",
            text: `Short location ready at ${Math.round(pd15s)} percent premium.`,
          };
        } else {
          verdict = "WAIT";
          reasons.push(
            `Price at ${Math.round(pd15s)}% awaiting premium FVG tap`,
          );
        }
      }
    }
  } else {
    // hunt === "flat"
    const dangerReasons: string[] = [];
    if (waveKeltner?.keltnerState === "outer_upper") {
      dangerReasons.push("Extended at +2.5 ATR Keltner outer upper band");
    } else if (waveKeltner?.keltnerState === "outer_lower") {
      dangerReasons.push("Extended at -2.5 ATR Keltner outer lower band");
    }
    if (allPremium) {
      dangerReasons.push("All MTF dealing ranges aligned in Premium");
    }
    if (allDiscount) {
      dangerReasons.push("All MTF dealing ranges aligned in Discount");
    }
    if (dangerReasons.length > 0) {
      verdict = "DANGER";
      reasons.push(...dangerReasons);
      voiceCue = {
        key: `danger:flat:${waveKeltner?.keltnerState ?? (allPremium ? "all_prem" : "all_disc")}`,
        text: dangerReasons[0]!,
      };
    } else {
      verdict = "NEUTRAL";
      reasons.push(
        `No active hunt (${Math.round(pd15s)}% ${primaryPd?.zone ?? "EQ"}, ${quarter})`,
      );
    }
  }

  const stripText = buildStripText({
    symbol: inputs.symbol,
    pdPct: pd15s,
    pdZone: primaryPd?.zone ?? null,
    hunt,
    discountCount: discountFvgsBelow.length,
    premiumCount: premiumFvgsAbove.length,
    quarter,
  });

  return {
    symbol: inputs.symbol,
    price,
    asOfUtc,
    hunt,
    quarter,
    mtfPd,
    allPremium,
    allDiscount,
    discountFvgsBelow,
    premiumFvgsAbove,
    htfFvgs,
    waveKeltner,
    nearestWall,
    nearestTarget,
    levels,
    dolPrice,
    dolRoomBps,
    verdict,
    reasons,
    stripText,
    voiceCue,
  };
}

export async function fetchLiveLocationSnapshot(
  options: FetchLiveLocationOptions = {},
): Promise<LocationSnapshot> {
  const symbol = options.symbol ?? "/NQ";
  const hunt: HuntDirection = options.hunt ?? "flat";
  const dolPrice =
    options.dolPrice !== undefined && options.dolPrice !== null && Number.isFinite(options.dolPrice)
      ? options.dolPrice
      : null;
  const chartdUrl = options.chartdUrl ?? process.env.CHARTD_URL ?? DEFAULT_CHARTD_URL;
  const fetchFn = options.fetchFn ?? fetch;

  const cacheKey = `${chartdUrl}|${symbol}|${hunt}|${dolPrice ?? "none"}`;
  const now = Date.now();
  if (!options.bypassCache) {
    const hit = snapshotCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return hit.snapshot;
    }
    const existing = inFlightSnapshots.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const fetchCachedSlowBars = (freq: string, limit: number): Promise<CandleBar[]> => {
    if (options.bypassCache || options.fetchFn) {
      return fetchChartdBars(symbol, freq, limit, chartdUrl, fetchFn);
    }
    const barKey = `${chartdUrl}|${symbol}|${freq}|${limit}`;
    const barHit = slowBarCache.get(barKey);
    if (barHit && barHit.expiresAt > Date.now()) {
      return Promise.resolve(barHit.bars);
    }
    const pending = inFlightSlowBars.get(barKey);
    if (pending) {
      return pending;
    }
    const req = fetchChartdBars(symbol, freq, limit, chartdUrl, fetchFn)
      .then((bars) => {
        if (bars.length > 0) {
          slowBarCache.set(barKey, { expiresAt: Date.now() + SLOW_BAR_CACHE_TTL_MS, bars });
        }
        return bars;
      })
      .finally(() => {
        inFlightSlowBars.delete(barKey);
      });
    inFlightSlowBars.set(barKey, req);
    return req;
  };

  const computePromise = (async (): Promise<LocationSnapshot> => {
    // Fetch 15s, cached 1m (14400 bars ~ 10 days), and cached 1d first. When not bypassing
    // cache and using the default fetcher, reuse resampled 5m/15m/1h/4h bars keyed by the
    // cached 1m array identity so we avoid 4 redundant chartd fetches and 4x 14400-bar
    // resampling passes on every 4 s snapshot refresh.
    let bars15s: CandleBar[];
    let bars1mFull: CandleBar[];
    let bars5m: CandleBar[];
    let bars15m: CandleBar[];
    let bars1h: CandleBar[];
    let bars4h: CandleBar[];
    let bars1d: CandleBar[];

    if (!options.bypassCache && !options.fetchFn) {
      [bars15s, bars1mFull, bars1d] = await Promise.all([
        fetchChartdBars(symbol, "15s", 240, chartdUrl, fetchFn),
        fetchCachedSlowBars("1m", 14400),
        fetchCachedSlowBars("1d", 30),
      ]);
      const cachedResampled = resampledBarCache.get(bars1mFull);
      if (cachedResampled) {
        ({ bars5m, bars15m, bars1h, bars4h } = cachedResampled);
      } else {
        const [bars5mRaw, bars15mRaw, bars1hRaw, bars4hRaw] = await Promise.all([
          fetchChartdBars(symbol, "5m", 120, chartdUrl, fetchFn),
          fetchChartdBars(symbol, "15m", 96, chartdUrl, fetchFn),
          fetchChartdBars(symbol, "1h", 120, chartdUrl, fetchFn),
          fetchChartdBars(symbol, "4h", 90, chartdUrl, fetchFn),
        ]);
        bars5m =
          medianDeltaMs(bars5mRaw) >= 4 * 60_000
            ? bars5mRaw
            : resampleOhlcBars(bars1mFull, 5).slice(-120);
        bars15m =
          medianDeltaMs(bars15mRaw) >= 12 * 60_000
            ? bars15mRaw
            : resampleOhlcBars(bars1mFull, 15).slice(-96);
        bars1h =
          medianDeltaMs(bars1hRaw) >= 45 * 60_000
            ? bars1hRaw
            : resampleOhlcBars(bars1mFull, 60).slice(-120);
        bars4h =
          medianDeltaMs(bars4hRaw) >= 3 * 60 * 60_000
            ? bars4hRaw
            : resampleOhlcBars(bars1mFull, 240).slice(-90);
        if (bars1mFull.length > 0) {
          resampledBarCache.set(bars1mFull, { bars5m, bars15m, bars1h, bars4h });
        }
      }
    } else {
      const [b15s, b1m, bars5mRaw, bars15mRaw, bars1hRaw, bars4hRaw, b1d] =
        await Promise.all([
          fetchChartdBars(symbol, "15s", 240, chartdUrl, fetchFn),
          fetchCachedSlowBars("1m", 14400),
          fetchChartdBars(symbol, "5m", 120, chartdUrl, fetchFn),
          fetchChartdBars(symbol, "15m", 96, chartdUrl, fetchFn),
          fetchChartdBars(symbol, "1h", 120, chartdUrl, fetchFn),
          fetchChartdBars(symbol, "4h", 90, chartdUrl, fetchFn),
          fetchCachedSlowBars("1d", 30),
        ]);
      bars15s = b15s;
      bars1mFull = b1m;
      bars1d = b1d;
      bars5m =
        medianDeltaMs(bars5mRaw) >= 4 * 60_000
          ? bars5mRaw
          : resampleOhlcBars(bars1mFull, 5).slice(-120);
      bars15m =
        medianDeltaMs(bars15mRaw) >= 12 * 60_000
          ? bars15mRaw
          : resampleOhlcBars(bars1mFull, 15).slice(-96);
      bars1h =
        medianDeltaMs(bars1hRaw) >= 45 * 60_000
          ? bars1hRaw
          : resampleOhlcBars(bars1mFull, 60).slice(-120);
      bars4h =
        medianDeltaMs(bars4hRaw) >= 3 * 60 * 60_000
          ? bars4hRaw
          : resampleOhlcBars(bars1mFull, 240).slice(-90);
    }

    const snapshot = evaluateLocationSnapshot({
      symbol,
      hunt,
      dolPrice,
      nowIso: options.nowIso ?? new Date().toISOString(),
      barsByTf: {
        "15s": bars15s,
        "1m": bars1mFull,
        "5m": bars5m,
        "15m": bars15m,
        "1h": bars1h,
        "4h": bars4h,
        "1d": bars1d,
      },
    });

    if (!options.bypassCache) {
      snapshotCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, snapshot });
    }
    return snapshot;
  })().finally(() => {
    inFlightSnapshots.delete(cacheKey);
  });

  if (!options.bypassCache) {
    inFlightSnapshots.set(cacheKey, computePromise);
  }
  return computePromise;
}

export function clearLocationSnapshotCache(): void {
  snapshotCache.clear();
  inFlightSnapshots.clear();
  slowBarCache.clear();
  inFlightSlowBars.clear();
}

export function classifyEntryLocationTags(
  bars15s: CandleBar[],
  entryPrice: number,
  _direction?: string | null,
): string[] {
  if (bars15s.length === 0 || !Number.isFinite(entryPrice) || entryPrice <= 0) {
    return [];
  }
  const slice = bars15s.slice(-240);
  let high = -Infinity;
  let low = Infinity;
  for (const b of slice) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
  }
  const span = high - low;
  const pct = span <= 0 ? 50 : clamp(((entryPrice - low) / span) * 100, 0, 100);
  const pctRounded = Math.round(pct);
  const zone = pct > 55 ? "premium" : pct < 45 ? "discount" : "eq";

  const tags = [`pd:${zone}_${pctRounded}`, `pd_zone:${zone}`];
  const wk = computeWaveKeltner(slice);
  if (wk && wk.atr14 > 0) {
    const entryKeltnerAtr = (entryPrice - wk.ema34Close) / wk.atr14;
    tags.push(`keltner:${classifyKeltnerState(entryKeltnerAtr)}`);
  }
  return tags;
}
