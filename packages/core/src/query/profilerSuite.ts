/*
  Daily Profiler multi-outcome statistical suite & Composite Price Model.
  Every cell passes through the EdgeStats honesty layer (Wilson 95% CI,
  min-N guards, half/half stability split, and DISCLAIMER).
*/
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { EdgeStatsConfig, SymbolConfig } from "../config";
import { defaultSessionKey, findSymbol } from "../config";
import { ensureDailyTables } from "../features/dailySchema";
import { currentGlobexTradeDateIso } from "../features/deriveDaily";
import { LEVEL_KEYS, runDailyProfilerBatch } from "../features/spineAdapter";
import {
  applyGuards,
  distributionFromQuantiles,
  stabilitySplit,
  wilson,
  type DistributionSummary,
  type GuardResult,
  type StabilitySplit,
} from "../stats/stats";
import type { Store } from "../store/store";
import { sqlDate, sqlPath, sqlStr } from "../util/sql";
import { asInt, asNum, asStr, round } from "../util/values";
import { compileConditionExpr } from "./compile";
import { compileCtxFor, DISCLAIMER } from "./execute";
import { parseConditionDsl } from "./parser";

export type ProfilerTargetSession = "asia" | "london" | "ny1" | "ny2" | "daily";

export interface ProfilerSessionFilter {
  status?: string; // "LT" | "LF" | "ST" | "SF" | "None"
  broken?: "yes" | "no";
}

export interface ProfilerSuiteRequest {
  symbol: string;
  targetSession: ProfilerTargetSession;
  filters?: Partial<
    Record<
      "asia" | "london" | "ny1" | "ny2" | "prev_asia" | "prev_london" | "prev_ny1" | "prev_ny2",
      ProfilerSessionFilter
    >
  >;
  p12Scenario?: string;
  alnPattern?: string;
  brokenBroken?: boolean;
  csC1Dir?: "bull" | "bear";
  csC2Dir?: "bull" | "bear";
  /** Arbitrary EdgeStats DSL WHERE expression (e.g. "NOT eventDay('FOMC') AND dayOfWeek = Tue"). */
  whereDsl?: string;
  /**
   * Optional causal point-in-time cutoff in Globex offset minutes from 18:00 ET (0..1440).
   * When set, `broken` filters on intraday prior sessions (`asia`, `london`, `ny1`) evaluate
   * strictly as of `asOfMin` using `${sess}_broken_at_min <= asOfMin` (preventing EOD lookahead
   * in live & Replay conditioning).
   */
  asOfMin?: number;
  since?: string;
  until?: string;
  bucketMinutes?: 5 | 15 | 30 | 60;
}

export interface ProfilerOutcomeRow {
  status: string;
  n: number;
  estimate: number | null;
  ci95: [number, number] | null;
  lowSample: boolean;
  stability: StabilitySplit | null;
  brokenN: number;
  brokenK: number;
  brokenRate: number | null;
  brokenCi95: [number, number] | null;
}

export interface ProfilerLevelTouchRow {
  level: string;
  n: number;
  touched: number;
  rate: number | null;
  ci95: [number, number] | null;
  lowSample: boolean;
  medianTouchMin: number | null;
  /** Touch rate strictly inside the target/RTH session window (e.g. NY1+NY2 mask, avoiding 00:02/18:05 touches). */
  rthRate?: number | null;
  /** Remaining forward touch rate strictly from `asOfMin` (or target eval start) to EOD via 5m paths. */
  forwardRate?: number | null;
  /** Median touch minute (Globex offset from 18:00 ET) strictly among forward-window touches. */
  forwardMedianMin?: number | null;
  /** 75th-percentile touch minute in the target/RTH window (natural Mickey expiry cutoff, e.g. ~09:45-10:15). */
  expiryMin?: number | null;
  /** True when `asOfMin` is past `expiryMin` and remaining `forwardRate` has decayed below 35% ("anomaly land"). */
  expired?: boolean;
}

export interface ProfilerSettlementGapOutcome {
  status: string;
  n: number;
  gap50Rate: number | null;
  gap100Rate: number | null;
}

export interface ProfilerSettlementGapSummary {
  n: number;
  gap50Rate: number | null;
  gap100Rate: number | null;
  forwardGap50Rate: number | null;
  forwardGap100Rate: number | null;
  medianFillMin: number | null;
  byOutcome: ProfilerSettlementGapOutcome[];
}

export interface ProfilerOutcomeBreakdown {
  status: string;
  n: number;
  hodModeMin: number | null;
  hodModeEt: string | null;
  hodSecondaryMin: number | null;
  hodSecondaryEt: string | null;
  lodModeMin: number | null;
  lodModeEt: string | null;
  lodSecondaryMin: number | null;
  lodSecondaryEt: string | null;
  dailyHighModeBps: number | null;
  dailyHighP25Bps: number | null;
  dailyHighP50Bps: number | null;
  dailyHighP75Bps: number | null;
  dailyLowModeBps: number | null;
  dailyLowP25Bps: number | null;
  dailyLowP50Bps: number | null;
  dailyLowP75Bps: number | null;
  dailyRangeP50Bps: number | null;
  /** Outcome-conditional forward/RTH touch rates (0..1) for key reference levels + settle_50/settle_100. */
  levels: Record<string, number | null>;
}

export interface ProfilerTimeBucket {
  bucketMin: number;
  etLabel: string;
  hodCount: number;
  lodCount: number;
  hodRate: number;
  lodRate: number;
}

export interface ProfilerSessionShare {
  session: string;
  hodCount: number;
  hodRate: number | null;
  hodCi95: [number, number] | null;
  lodCount: number;
  lodRate: number | null;
  lodCi95: [number, number] | null;
}

export interface ProfilerRangeBin {
  binBps: number;
  label: string;
  count: number;
  rate: number;
}

export interface ProfilerSessionTimeBucket {
  bucketMin: number;
  etLabel: string;
  falseCount: number;
  brokenCount: number;
  falseRate: number;
  brokenRate: number;
}

export interface ProfilerLiveContext {
  tradeDate: string;
  currentSession: "asia" | "london" | "ny1" | "ny2" | "post_ny2";
  source: "live_storage" | "daily_context";
  asiaStatus: string | null;
  asiaBroken: boolean | null;
  londonStatus: string | null;
  londonBroken: boolean | null;
  ny1Status: string | null;
  ny1Broken: boolean | null;
  ny2Status: string | null;
  ny2Broken: boolean | null;
  prevNy1Status: string | null;
  prevNy1Broken: boolean | null;
  prevNy2Status: string | null;
  prevNy2Broken: boolean | null;
  p12Scenario: string | null;
  alnPattern: string | null;
  brokenBroken: boolean | null;
  isRollDay?: boolean;
  complete: boolean;
}

export interface ProfilerSuiteResult {
  symbol: string;
  targetSession: ProfilerTargetSession;
  n: number;
  guards: GuardResult;
  outcomes: ProfilerOutcomeRow[];
  dailyHighDist: DistributionSummary | null;
  dailyLowDist: DistributionSummary | null;
  dailyRangeDist: DistributionSummary | null;
  highRangeBins: ProfilerRangeBin[];
  lowRangeBins: ProfilerRangeBin[];
  timeBuckets: ProfilerTimeBucket[];
  sessionTimeBuckets: ProfilerSessionTimeBucket[];
  medianFalseMin: number | null;
  medianBrokenMin: number | null;
  sessionShares: ProfilerSessionShare[];
  levelTouches: ProfilerLevelTouchRow[];
  settlementGap?: ProfilerSettlementGapSummary | null;
  outcomeBreakdowns?: ProfilerOutcomeBreakdown[];
  matchedDates: string[];
  disclaimer: string;
}

export interface PriceModelPoint {
  bucketIdx: number;
  etLabel: string;
  n: number;
  medianHighBps: number;
  medianLowBps: number;
  medianCloseBps: number;
  p25CloseBps: number;
  p75CloseBps: number;
  maxHighBps: number;
  minLowBps: number;
}

export type PriceModelAnchor = "prev_close" | "daily_open" | "session_open";
export type PriceModelSessionScope = "session_only" | "session_to_eod" | "full_day";

export interface ProfilerPriceModelResult {
  symbol: string;
  targetSession?: ProfilerTargetSession;
  n: number;
  bucketMinutes: number;
  anchor: PriceModelAnchor;
  sessionScope?: PriceModelSessionScope;
  guards: GuardResult;
  points: PriceModelPoint[];
  disclaimer: string;
}

export function offsetMinToEtLabel(offsetMin: number): string {
  const totalMin = (18 * 60 + offsetMin) % 1440;
  const hh = Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function buildProfilerWhere(
  config: EdgeStatsConfig,
  req: ProfilerSuiteRequest,
): { fromClause: string; whereClause: string; symbolName: string } {
  const symCfg = findSymbol(config, req.symbol);
  const defaultKey = defaultSessionKey(symCfg);
  const fromClause = `
    FROM daily_context d
    LEFT JOIN cs_candles cs ON cs.symbol = d.symbol AND cs.trade_date = d.trade_date AND cs.tf = '1d'
    LEFT JOIN session_features f ON f.symbol = d.symbol AND f.trade_date = d.trade_date AND f.session_key = ${sqlStr(defaultKey)}
  `;
  const conds: string[] = [
    `d.symbol = ${sqlStr(symCfg.symbol)}`,
    "d.complete = TRUE",
    `d.trade_date < DATE ${sqlStr(currentGlobexTradeDateIso())}`,
  ];
  if (req.since) conds.push(`d.trade_date >= ${sqlDate(req.since)}`);
  if (req.until) conds.push(`d.trade_date <= ${sqlDate(req.until)}`);

  const asOfMin =
    typeof req.asOfMin === "number" && Number.isFinite(req.asOfMin)
      ? Math.max(0, Math.min(1440, Math.floor(req.asOfMin)))
      : null;

  const BROKEN_WINDOW_START: Partial<Record<string, number>> = {
    asia: 510,   // 02:30 ET
    london: 810, // 07:30 ET
    ny1: 1050,   // 11:30 ET
  };
  const SESSION_FULL_END: Partial<Record<string, number>> = {
    asia: 510,   // 02:30 ET
    london: 810, // 07:30 ET
    ny1: 1050,   // 11:30 ET
    ny2: 1320,   // 16:00 ET
  };

  if (req.filters) {
    for (const [sess, flt] of Object.entries(req.filters)) {
      if (!flt) continue;
      if (flt.status && flt.status !== "Any") {
        const st = flt.status.trim();
        const fullEnd = SESSION_FULL_END[sess];
        if (st === "L" || st === "L?") {
          // Intraday Long in-progress: broke box high first (LT or LF), not yet proven True until session end.
          // When asOfMin is before session end, exclude LF days that had ALREADY turned false at/before asOfMin (causal survival).
          if (asOfMin !== null && fullEnd !== undefined && asOfMin < fullEnd) {
            conds.push(
              `(d.${sess}_status IN ('LT', 'LF') AND (d.${sess}_false_break = FALSE OR d.${sess}_status_at_min IS NULL OR d.${sess}_status_at_min > ${asOfMin}))`,
            );
          } else {
            conds.push(`d.${sess}_status IN ('LT', 'LF')`);
          }
        } else if (st === "S" || st === "S?") {
          // Intraday Short in-progress: broke box low first (ST or SF), not yet proven True until session end.
          if (asOfMin !== null && fullEnd !== undefined && asOfMin < fullEnd) {
            conds.push(
              `(d.${sess}_status IN ('ST', 'SF') AND (d.${sess}_false_break = FALSE OR d.${sess}_status_at_min IS NULL OR d.${sess}_status_at_min > ${asOfMin}))`,
            );
          } else {
            conds.push(`d.${sess}_status IN ('ST', 'SF')`);
          }
        } else if (st === "LF?") {
          // Surviving pending Long False (failed strictly after asOfMin — aligns Price Model cohort with L? table k).
          if (asOfMin !== null && fullEnd !== undefined && asOfMin < fullEnd) {
            conds.push(
              `(d.${sess}_status = 'LF' AND (d.${sess}_status_at_min IS NULL OR d.${sess}_status_at_min > ${asOfMin}))`,
            );
          } else {
            conds.push(`d.${sess}_status = 'LF'`);
          }
        } else if (st === "SF?") {
          // Surviving pending Short False (failed strictly after asOfMin — aligns Price Model cohort with S? table k).
          if (asOfMin !== null && fullEnd !== undefined && asOfMin < fullEnd) {
            conds.push(
              `(d.${sess}_status = 'SF' AND (d.${sess}_status_at_min IS NULL OR d.${sess}_status_at_min > ${asOfMin}))`,
            );
          } else {
            conds.push(`d.${sess}_status = 'SF'`);
          }
        } else {
          conds.push(`d.${sess}_status = ${sqlStr(st)}`);
        }
      }
      if (flt.broken === "yes" || flt.broken === "no") {
        const bwStart = BROKEN_WINDOW_START[sess];
        if (asOfMin !== null && bwStart !== undefined) {
          // Strictly causal broken evaluation as of `asOfMin`:
          // Never leak whether a session breaks later in the day after `asOfMin`.
          if (asOfMin > bwStart) {
            if (flt.broken === "yes") {
              conds.push(
                `(d.${sess}_broken = TRUE AND d.${sess}_broken_at_min IS NOT NULL AND d.${sess}_broken_at_min <= ${asOfMin})`,
              );
            } else {
              conds.push(
                `(d.${sess}_broken = FALSE OR d.${sess}_broken_at_min IS NULL OR d.${sess}_broken_at_min > ${asOfMin})`,
              );
            }
          }
        } else if (asOfMin !== null && sess === "prev_ny2" && asOfMin < 510 && flt.broken === "no") {
          // Prev NY2's broken window runs 18:00-02:30 ET; before 02:30 ET, "not broken yet" cannot
          // filter against EOD prev_ny2_broken = FALSE without leaking the rest of Asia.
        } else {
          if (flt.broken === "yes") conds.push(`d.${sess}_broken = TRUE`);
          if (flt.broken === "no") conds.push(`d.${sess}_broken = FALSE`);
        }
      }
    }
  }
  if (req.p12Scenario && req.p12Scenario !== "Any") {
    conds.push(`d.p12_scenario = ${sqlStr(req.p12Scenario)}`);
  }
  if (req.alnPattern && req.alnPattern !== "Any") {
    conds.push(`d.aln_pattern = ${sqlStr(req.alnPattern)}`);
  }
  if (req.brokenBroken === true) conds.push("d.broken_broken = TRUE");
  if (req.brokenBroken === false) conds.push("d.broken_broken = FALSE");
  if (req.csC1Dir) conds.push(`cs.roll_safe = TRUE AND cs.c1_dir = ${sqlStr(req.csC1Dir)}`);
  if (req.csC2Dir) conds.push(`cs.roll_safe = TRUE AND cs.c2_dir = ${sqlStr(req.csC2Dir)}`);

  if (req.whereDsl && req.whereDsl.trim().length > 0) {
    const expr = parseConditionDsl(req.whereDsl);
    const compiledSql = compileConditionExpr(expr, compileCtxFor(symCfg));
    conds.push(`(${compiledSql})`);
  }

  return { fromClause, whereClause: conds.join(" AND "), symbolName: symCfg.symbol };
}

function parseDist(
  row: Record<string, unknown> | null | undefined,
  prefix: string,
  unit: string,
): DistributionSummary | null {
  const cnt = asInt(row?.[`${prefix}_n`]) ?? 0;
  const mean = asNum(row?.[`${prefix}_mean`]);
  const qStr = asStr(row?.[`${prefix}_q`]);
  if (cnt <= 0 || mean === null || !qStr) return null;
  const parsed = JSON.parse(qStr) as (number | null)[];
  if (!parsed.every((x): x is number => typeof x === "number")) return null;
  return distributionFromQuantiles(cnt, round(mean), parsed.map((x) => round(x)), unit);
}

export async function runProfilerSuite(
  store: Store,
  config: EdgeStatsConfig,
  req: ProfilerSuiteRequest,
): Promise<ProfilerSuiteResult> {
  await ensureDailyTables(store);
  const { fromClause, whereClause, symbolName } = buildProfilerWhere(config, req);
  const bucketMin = req.bucketMinutes ?? 30;
  const targetColPrefix = req.targetSession === "daily" ? "ny1" : req.targetSession;

  const baseCte = `
    WITH matched AS (
      SELECT d.*,
             row_number() OVER (ORDER BY d.trade_date) AS rn,
             count(*) OVER () AS total
      ${fromClause}
      WHERE ${whereClause}
    )
  `;

  // 1. Total N & Daily Range distributions
  const summaryRow = await store.one(`
    ${baseCte}
    SELECT
      count(*)::INT AS n,
      count(daily_high_bps)::INT AS hi_n,
      avg(daily_high_bps) AS hi_mean,
      to_json(quantile_cont(daily_high_bps, [0.0, 0.10, 0.25, 0.30, 0.50, 0.70, 0.75, 0.90, 0.95, 1.0])) AS hi_q,
      count(daily_low_bps)::INT AS lo_n,
      avg(daily_low_bps) AS lo_mean,
      to_json(quantile_cont(daily_low_bps, [0.0, 0.10, 0.25, 0.30, 0.50, 0.70, 0.75, 0.90, 0.95, 1.0])) AS lo_q,
      count(daily_range_bps)::INT AS rng_n,
      avg(daily_range_bps) AS rng_mean,
      to_json(quantile_cont(daily_range_bps, [0.0, 0.10, 0.25, 0.30, 0.50, 0.70, 0.75, 0.90, 0.95, 1.0])) AS rng_q
    FROM matched
  `);
  const totalN = asInt(summaryRow?.n) ?? 0;
  const guards = applyGuards(totalN, config.minN);

  // 2. 5-way Outcome breakdown + per-outcome broken rate + half/half stability
  const statuses = ["LT", "LF", "ST", "SF", "None"];
  const outcomeRows = await store.all(`
    ${baseCte}
    SELECT
      ${targetColPrefix}_status AS st,
      count(*)::INT AS k,
      coalesce(sum(CASE WHEN rn * 2 <= total THEN 1 ELSE 0 END), 0)::INT AS k1,
      coalesce(sum(CASE WHEN rn * 2 > total THEN 1 ELSE 0 END), 0)::INT AS k2,
      count(${targetColPrefix}_broken)::INT AS brk_n,
      coalesce(sum(CASE WHEN ${targetColPrefix}_broken = TRUE THEN 1 ELSE 0 END), 0)::INT AS brk_k
    FROM matched
    WHERE ${targetColPrefix}_status IS NOT NULL
    GROUP BY st
  `);
  const halfTotals = await store.one(`
    ${baseCte}
    SELECT
      count(*) FILTER (WHERE ${targetColPrefix}_status IS NOT NULL)::INT AS eligible_n,
      count(*) FILTER (WHERE ${targetColPrefix}_status IS NOT NULL AND rn * 2 <= total)::INT AS n1,
      count(*) FILTER (WHERE ${targetColPrefix}_status IS NOT NULL AND rn * 2 > total)::INT AS n2
    FROM matched
  `);
  const eligibleN = asInt(halfTotals?.eligible_n) ?? 0;
  const n1 = asInt(halfTotals?.n1) ?? 0;
  const n2 = asInt(halfTotals?.n2) ?? 0;
  const bySt = new Map(outcomeRows.map((r) => [asStr(r.st) ?? "", r]));

  const outcomes: ProfilerOutcomeRow[] = statuses.map((st) => {
    const r = bySt.get(st);
    const k = asInt(r?.k) ?? 0;
    const k1 = asInt(r?.k1) ?? 0;
    const k2 = asInt(r?.k2) ?? 0;
    const brkN = asInt(r?.brk_n) ?? 0;
    const brkK = asInt(r?.brk_k) ?? 0;
    const w = wilson(k, eligibleN);
    const bw = wilson(brkK, brkN);
    return {
      status: st,
      n: k,
      estimate: w ? round(w.estimate) : null,
      ci95: w ? [round(w.lo), round(w.hi)] : null,
      lowSample: eligibleN < config.minN.warn,
      stability: eligibleN > 0 ? stabilitySplit(n1, k1, n2, k2) : null,
      brokenN: brkN,
      brokenK: brkK,
      brokenRate: bw ? round(bw.estimate) : null,
      brokenCi95: bw ? [round(bw.lo), round(bw.hi)] : null,
    };
  });

  // 3. HOD/LOD time-of-day histograms
  const timeRows = await store.all(`
    ${baseCte}
    SELECT
      b AS bucket_min,
      count(*) FILTER (WHERE floor(hod_min / ${bucketMin}) * ${bucketMin} = b)::INT AS hod_c,
      count(*) FILTER (WHERE floor(lod_min / ${bucketMin}) * ${bucketMin} = b)::INT AS lod_c
    FROM (SELECT unnest(range(0, 1380, ${bucketMin})) AS b) grid
    LEFT JOIN matched ON TRUE
    GROUP BY b
    ORDER BY b
  `);
  const timeBuckets: ProfilerTimeBucket[] = timeRows.map((r) => {
    const bm = asInt(r.bucket_min) ?? 0;
    const hc = asInt(r.hod_c) ?? 0;
    const lc = asInt(r.lod_c) ?? 0;
    return {
      bucketMin: bm,
      etLabel: offsetMinToEtLabel(bm),
      hodCount: hc,
      lodCount: lc,
      hodRate: totalN > 0 ? round(hc / totalN) : 0,
      lodRate: totalN > 0 ? round(lc / totalN) : 0,
    };
  });

  // 3b. Session False-Move & Break Timing Histograms for the selected target session
  const sessTimeRows = await store.all(`
    ${baseCte}
    SELECT
      b AS bucket_min,
      count(*) FILTER (WHERE ${targetColPrefix}_false_break = TRUE AND floor(${targetColPrefix}_status_at_min / ${bucketMin}) * ${bucketMin} = b)::INT AS fc,
      count(*) FILTER (WHERE ${targetColPrefix}_broken = TRUE AND floor(${targetColPrefix}_broken_at_min / ${bucketMin}) * ${bucketMin} = b)::INT AS bc
    FROM (SELECT unnest(range(0, 1380, ${bucketMin})) AS b) grid
    LEFT JOIN matched ON TRUE
    GROUP BY b
    ORDER BY b
  `);
  const sessTimeSummary = await store.one(`
    ${baseCte}
    SELECT
      count(*) FILTER (WHERE ${targetColPrefix}_false_break = TRUE AND ${targetColPrefix}_status_at_min IS NOT NULL)::INT AS fn,
      median(${targetColPrefix}_status_at_min) FILTER (WHERE ${targetColPrefix}_false_break = TRUE) AS fmed,
      count(*) FILTER (WHERE ${targetColPrefix}_broken = TRUE AND ${targetColPrefix}_broken_at_min IS NOT NULL)::INT AS bn,
      median(${targetColPrefix}_broken_at_min) FILTER (WHERE ${targetColPrefix}_broken = TRUE) AS bmed
    FROM matched
  `);
  const fTotal = Math.max(1, asInt(sessTimeSummary?.fn) ?? 0);
  const bTotal = Math.max(1, asInt(sessTimeSummary?.bn) ?? 0);
  const sessionTimeBuckets: ProfilerSessionTimeBucket[] = sessTimeRows
    .map((r) => {
      const bm = asInt(r.bucket_min) ?? 0;
      const fc = asInt(r.fc) ?? 0;
      const bc = asInt(r.bc) ?? 0;
      return {
        bucketMin: bm,
        etLabel: offsetMinToEtLabel(bm),
        falseCount: fc,
        brokenCount: bc,
        falseRate: round(fc / fTotal),
        brokenRate: round(bc / bTotal),
      };
    })
    .filter((b) => b.falseCount > 0 || b.brokenCount > 0);
  const medianFalseMin = asNum(sessTimeSummary?.fmed) !== null ? Math.round(asNum(sessTimeSummary?.fmed)!) : null;
  const medianBrokenMin = asNum(sessTimeSummary?.bmed) !== null ? Math.round(asNum(sessTimeSummary?.bmed)!) : null;

  // 3c. Global / Daily High & Low Range Distribution Histograms (0.1% = 10 bps bins, clamped to [-5%, +5%])
  const highBinRows = await store.all(`
    ${baseCte}
    SELECT
      CAST(least(500, greatest(0, floor(daily_high_bps / 10.0) * 10)) AS INT) AS bin_bps,
      count(*)::INT AS cnt
    FROM matched
    WHERE daily_high_bps IS NOT NULL
    GROUP BY 1
    ORDER BY 1
  `);
  const lowBinRows = await store.all(`
    ${baseCte}
    SELECT
      CAST(greatest(-500, least(0, floor(daily_low_bps / 10.0) * 10)) AS INT) AS bin_bps,
      count(*)::INT AS cnt
    FROM matched
    WHERE daily_low_bps IS NOT NULL
    GROUP BY 1
    ORDER BY 1
  `);
  const highRangeBins: ProfilerRangeBin[] = highBinRows.map((r) => {
    const bp = asInt(r.bin_bps) ?? 0;
    const cnt = asInt(r.cnt) ?? 0;
    return {
      binBps: bp,
      label: bp >= 500 ? ">5.0%" : `+${(bp / 100).toFixed(1)}%`,
      count: cnt,
      rate: totalN > 0 ? round(cnt / totalN) : 0,
    };
  });
  const lowRangeBins: ProfilerRangeBin[] = lowBinRows.map((r) => {
    const bp = asInt(r.bin_bps) ?? 0;
    const cnt = asInt(r.cnt) ?? 0;
    return {
      binBps: bp,
      label: bp <= -500 ? "<-5.0%" : `${(bp / 100).toFixed(1)}%`,
      count: cnt,
      rate: totalN > 0 ? round(cnt / totalN) : 0,
    };
  });

  // 4. HOD/LOD Session Shares
  const sessList = ["asia", "london", "ny1", "ny2", "post_ny2"];
  const shareRows = await store.all(`
    ${baseCte}
    SELECT
      s.sess,
      count(*) FILTER (WHERE matched.hod_session = s.sess)::INT AS hc,
      count(*) FILTER (WHERE matched.lod_session = s.sess)::INT AS lc
    FROM (VALUES ('asia'), ('london'), ('ny1'), ('ny2'), ('post_ny2')) s(sess)
    LEFT JOIN matched ON TRUE
    GROUP BY s.sess
  `);
  const shareMap = new Map(shareRows.map((r) => [asStr(r.sess) ?? "", r]));
  const sessionShares: ProfilerSessionShare[] = sessList.map((sess) => {
    const r = shareMap.get(sess);
    const hc = asInt(r?.hc) ?? 0;
    const lc = asInt(r?.lc) ?? 0;
    const hw = wilson(hc, totalN);
    const lw = wilson(lc, totalN);
    return {
      session: sess,
      hodCount: hc,
      hodRate: hw ? round(hw.estimate) : null,
      hodCi95: hw ? [round(hw.lo), round(hw.hi)] : null,
      lodCount: lc,
      lodRate: lw ? round(lw.estimate) : null,
      lodCi95: lw ? [round(lw.lo), round(lw.hi)] : null,
    };
  });

  // 5. 20 Reference Level Touches in one SQL pass (full-day + target-session mask)
  // Mask bits from daily_profiler.rs: ASIA=1, LONDON=2, NY1=4, NY2=8, P12=16
  const sessionMask =
    req.targetSession === "asia"
      ? 15
      : req.targetSession === "london"
        ? 14
        : req.targetSession === "ny2"
          ? 8
          : 12; // ny1 & daily -> NY1 | NY2 (07:30-16:00 ET)

  const defaultEvalStartMin =
    req.targetSession === "asia"
      ? 90
      : req.targetSession === "london"
        ? 570
        : req.targetSession === "ny2"
          ? 1110
          : 870; // 08:30 ET for ny1 & daily
  const asOfClamped =
    typeof req.asOfMin === "number" && Number.isFinite(req.asOfMin)
      ? Math.max(0, Math.min(1380, Math.floor(req.asOfMin)))
      : null;
  const fwdStartMin = asOfClamped !== null ? Math.max(defaultEvalStartMin, asOfClamped) : defaultEvalStartMin;
  const fwdStartBidx = Math.floor(fwdStartMin / 5);
  const evalStartBidx = Math.floor(defaultEvalStartMin / 5);

  const levelSelects = LEVEL_KEYS.map(
    (lv) => `
      count(touch_${lv})::INT AS n_${lv},
      coalesce(sum(CASE WHEN touch_${lv} = TRUE THEN 1 ELSE 0 END), 0)::INT AS k_${lv},
      coalesce(sum(CASE WHEN (coalesce(touch_${lv}_mask, 0) & ${sessionMask}) > 0 THEN 1 ELSE 0 END), 0)::INT AS rth_${lv},
      median(touch_${lv}_min) FILTER (WHERE touch_${lv} = TRUE) AS med_${lv},
      quantile_cont(touch_${lv}_min, 0.75) FILTER (WHERE touch_${lv} = TRUE AND touch_${lv}_min >= ${defaultEvalStartMin}) AS exp_${lv}
    `,
  ).join(",\n");
  const lvRow = await store.one(`${baseCte} SELECT ${levelSelects} FROM matched`);

  // 5b. Forward-window 5m path scan:
  //   - Exact true Prior Settlement (prev_close) 50% & 100% gap-fill (full-day + forward from fwdStartBidx)
  //   - Exact forward-from-asOfMin touch probabilities & median/p75 expiry times for key levels
  //     (fixes 00:02 ET midnight_open, 07:32 ET open_0730, and 18:05 ET daily_open saturation!)
  const pathLevelsRow = await store.all(`
    ${baseCte},
    day_refs AS (
      SELECT
        m.symbol,
        m.trade_date,
        m.${targetColPrefix}_status AS target_st,
        m.daily_open,
        m.prev_close,
        CASE WHEN m.prev_close > 0 AND m.daily_open > 0 THEN ((m.daily_open / m.prev_close) - 1.0) * 10000.0 ELSE NULL END AS gap_bps,
        CASE WHEN m.daily_open > 0 AND m.p12_high > 0 THEN ((m.p12_high / m.daily_open) - 1.0) * 10000.0 ELSE NULL END AS p12h_bps,
        CASE WHEN m.daily_open > 0 AND m.p12_mid > 0 THEN ((m.p12_mid / m.daily_open) - 1.0) * 10000.0 ELSE NULL END AS p12m_bps,
        CASE WHEN m.daily_open > 0 AND m.p12_low > 0 THEN ((m.p12_low / m.daily_open) - 1.0) * 10000.0 ELSE NULL END AS p12l_bps,
        CASE WHEN m.daily_open > 0 AND m.asia_box_mid > 0 THEN ((m.asia_box_mid / m.daily_open) - 1.0) * 10000.0 ELSE NULL END AS asia_mid_bps,
        CASE WHEN m.daily_open > 0 AND m.london_box_mid > 0 THEN ((m.london_box_mid / m.daily_open) - 1.0) * 10000.0 ELSE NULL END AS london_mid_bps,
        CASE WHEN m.daily_open > 0 AND m.ny1_box_open > 0 THEN ((m.ny1_box_open / m.daily_open) - 1.0) * 10000.0 ELSE NULL END AS open_0730_bps,
        (SELECT arg_min(p0.close_bps_daily_open, p0.bucket_idx) FROM daily_paths_5m p0
         WHERE p0.symbol = m.symbol AND p0.trade_date = m.trade_date AND p0.bucket_idx >= 72 AND p0.bucket_idx <= 75) AS midnight_bps
      FROM matched m
    ),
    per_day AS (
      SELECT
        r.trade_date,
        r.target_st,
        r.gap_bps IS NOT NULL AS has_settle,
        -- Full-day Settlement 50% & 100% gap fill
        max(CASE WHEN r.gap_bps IS NOT NULL AND (
          (r.gap_bps >= 0 AND p.low_bps_prev_close <= r.gap_bps * 0.5) OR
          (r.gap_bps < 0 AND p.high_bps_prev_close >= r.gap_bps * 0.5)
        ) THEN 1 ELSE 0 END) AS s50_all,
        max(CASE WHEN r.gap_bps IS NOT NULL AND (
          (r.gap_bps >= 0 AND p.low_bps_prev_close <= 0.0) OR
          (r.gap_bps < 0 AND p.high_bps_prev_close >= 0.0)
        ) THEN 1 ELSE 0 END) AS s100_all,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.gap_bps IS NOT NULL AND (
          (r.gap_bps >= 0 AND p.low_bps_prev_close <= 0.0) OR
          (r.gap_bps < 0 AND p.high_bps_prev_close >= 0.0)
        )) AS s100_min,
        -- Forward Settlement 50% & 100% gap fill (>= fwdStartBidx)
        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.gap_bps IS NOT NULL AND (
          (r.gap_bps >= 0 AND p.low_bps_prev_close <= r.gap_bps * 0.5) OR
          (r.gap_bps < 0 AND p.high_bps_prev_close >= r.gap_bps * 0.5)
        ) THEN 1 ELSE 0 END) AS s50_fwd,
        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.gap_bps IS NOT NULL AND (
          (r.gap_bps >= 0 AND p.low_bps_prev_close <= 0.0) OR
          (r.gap_bps < 0 AND p.high_bps_prev_close >= 0.0)
        ) THEN 1 ELSE 0 END) AS s100_fwd,
        -- Forward touches (>= fwdStartBidx) & eval-window touch times (>= evalStartBidx) for key open/session levels
        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND p.low_bps_daily_open <= 0.0 AND p.high_bps_daily_open >= 0.0 THEN 1 ELSE 0 END) AS fwd_daily_open,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND p.low_bps_daily_open <= 0.0 AND p.high_bps_daily_open >= 0.0) AS fwd_min_daily_open,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND p.low_bps_daily_open <= 0.0 AND p.high_bps_daily_open >= 0.0) AS ev_min_daily_open,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.midnight_bps IS NOT NULL AND p.low_bps_daily_open <= r.midnight_bps AND p.high_bps_daily_open >= r.midnight_bps THEN 1 ELSE 0 END) AS fwd_midnight_open,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.midnight_bps IS NOT NULL AND p.low_bps_daily_open <= r.midnight_bps AND p.high_bps_daily_open >= r.midnight_bps) AS fwd_min_midnight_open,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.midnight_bps IS NOT NULL AND p.low_bps_daily_open <= r.midnight_bps AND p.high_bps_daily_open >= r.midnight_bps) AS ev_min_midnight_open,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.open_0730_bps IS NOT NULL AND p.low_bps_daily_open <= r.open_0730_bps AND p.high_bps_daily_open >= r.open_0730_bps THEN 1 ELSE 0 END) AS fwd_open_0730,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.open_0730_bps IS NOT NULL AND p.low_bps_daily_open <= r.open_0730_bps AND p.high_bps_daily_open >= r.open_0730_bps) AS fwd_min_open_0730,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.open_0730_bps IS NOT NULL AND p.low_bps_daily_open <= r.open_0730_bps AND p.high_bps_daily_open >= r.open_0730_bps) AS ev_min_open_0730,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.p12h_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12h_bps AND p.high_bps_daily_open >= r.p12h_bps THEN 1 ELSE 0 END) AS fwd_p12h,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.p12h_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12h_bps AND p.high_bps_daily_open >= r.p12h_bps) AS fwd_min_p12h,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.p12h_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12h_bps AND p.high_bps_daily_open >= r.p12h_bps) AS ev_min_p12h,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.p12m_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12m_bps AND p.high_bps_daily_open >= r.p12m_bps THEN 1 ELSE 0 END) AS fwd_p12m,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.p12m_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12m_bps AND p.high_bps_daily_open >= r.p12m_bps) AS fwd_min_p12m,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.p12m_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12m_bps AND p.high_bps_daily_open >= r.p12m_bps) AS ev_min_p12m,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.p12l_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12l_bps AND p.high_bps_daily_open >= r.p12l_bps THEN 1 ELSE 0 END) AS fwd_p12l,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.p12l_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12l_bps AND p.high_bps_daily_open >= r.p12l_bps) AS fwd_min_p12l,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.p12l_bps IS NOT NULL AND p.low_bps_daily_open <= r.p12l_bps AND p.high_bps_daily_open >= r.p12l_bps) AS ev_min_p12l,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.asia_mid_bps IS NOT NULL AND p.low_bps_daily_open <= r.asia_mid_bps AND p.high_bps_daily_open >= r.asia_mid_bps THEN 1 ELSE 0 END) AS fwd_asia_mid,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.asia_mid_bps IS NOT NULL AND p.low_bps_daily_open <= r.asia_mid_bps AND p.high_bps_daily_open >= r.asia_mid_bps) AS fwd_min_asia_mid,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.asia_mid_bps IS NOT NULL AND p.low_bps_daily_open <= r.asia_mid_bps AND p.high_bps_daily_open >= r.asia_mid_bps) AS ev_min_asia_mid,

        max(CASE WHEN p.bucket_idx >= ${fwdStartBidx} AND r.london_mid_bps IS NOT NULL AND p.low_bps_daily_open <= r.london_mid_bps AND p.high_bps_daily_open >= r.london_mid_bps THEN 1 ELSE 0 END) AS fwd_london_mid,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${fwdStartBidx} AND r.london_mid_bps IS NOT NULL AND p.low_bps_daily_open <= r.london_mid_bps AND p.high_bps_daily_open >= r.london_mid_bps) AS fwd_min_london_mid,
        min(p.bucket_idx * 5) FILTER (WHERE p.bucket_idx >= ${evalStartBidx} AND r.london_mid_bps IS NOT NULL AND p.low_bps_daily_open <= r.london_mid_bps AND p.high_bps_daily_open >= r.london_mid_bps) AS ev_min_london_mid,

        -- Also check eval-window (>= evalStartBidx) touch rate for open levels so RTH rate excludes 00:02/07:32/18:05
        max(CASE WHEN p.bucket_idx >= ${evalStartBidx} AND p.low_bps_daily_open <= 0.0 AND p.high_bps_daily_open >= 0.0 THEN 1 ELSE 0 END) AS ev_daily_open,
        max(CASE WHEN p.bucket_idx >= ${evalStartBidx} AND r.midnight_bps IS NOT NULL AND p.low_bps_daily_open <= r.midnight_bps AND p.high_bps_daily_open >= r.midnight_bps THEN 1 ELSE 0 END) AS ev_midnight_open,
        max(CASE WHEN p.bucket_idx >= ${evalStartBidx} AND r.open_0730_bps IS NOT NULL AND p.low_bps_daily_open <= r.open_0730_bps AND p.high_bps_daily_open >= r.open_0730_bps THEN 1 ELSE 0 END) AS ev_open_0730
      FROM day_refs r
      JOIN daily_paths_5m p ON p.symbol = r.symbol AND p.trade_date = r.trade_date
      GROUP BY r.trade_date, r.target_st, r.gap_bps
    )
    SELECT
      CASE WHEN grouping(target_st) = 1 THEN '__ALL__' ELSE coalesce(target_st, 'None') END AS grp,
      count(*)::INT AS n_days,
      count(*) FILTER (WHERE has_settle)::INT AS n_settle,
      sum(s50_all)::INT AS k_s50_all,
      sum(s100_all)::INT AS k_s100_all,
      sum(s50_fwd)::INT AS k_s50_fwd,
      sum(s100_fwd)::INT AS k_s100_fwd,
      median(s100_min) AS med_s100_min,
      sum(fwd_daily_open)::INT AS k_fwd_daily_open,
      sum(ev_daily_open)::INT AS k_ev_daily_open,
      median(fwd_min_daily_open) AS med_fwd_daily_open,
      quantile_cont(ev_min_daily_open, 0.75) AS exp_ev_daily_open,
      sum(fwd_midnight_open)::INT AS k_fwd_midnight_open,
      sum(ev_midnight_open)::INT AS k_ev_midnight_open,
      median(fwd_min_midnight_open) AS med_fwd_midnight_open,
      quantile_cont(ev_min_midnight_open, 0.75) AS exp_ev_midnight_open,
      sum(fwd_open_0730)::INT AS k_fwd_open_0730,
      sum(ev_open_0730)::INT AS k_ev_open_0730,
      median(fwd_min_open_0730) AS med_fwd_open_0730,
      quantile_cont(ev_min_open_0730, 0.75) AS exp_ev_open_0730,
      sum(fwd_p12h)::INT AS k_fwd_p12h,
      median(fwd_min_p12h) AS med_fwd_p12h,
      quantile_cont(ev_min_p12h, 0.75) AS exp_ev_p12h,
      sum(fwd_p12m)::INT AS k_fwd_p12m,
      median(fwd_min_p12m) AS med_fwd_p12m,
      quantile_cont(ev_min_p12m, 0.75) AS exp_ev_p12m,
      sum(fwd_p12l)::INT AS k_fwd_p12l,
      median(fwd_min_p12l) AS med_fwd_p12l,
      quantile_cont(ev_min_p12l, 0.75) AS exp_ev_p12l,
      sum(fwd_asia_mid)::INT AS k_fwd_asia_mid,
      median(fwd_min_asia_mid) AS med_fwd_asia_mid,
      quantile_cont(ev_min_asia_mid, 0.75) AS exp_ev_asia_mid,
      sum(fwd_london_mid)::INT AS k_fwd_london_mid,
      median(fwd_min_london_mid) AS med_fwd_london_mid,
      quantile_cont(ev_min_london_mid, 0.75) AS exp_ev_london_mid
    FROM per_day
    GROUP BY GROUPING SETS ((), (target_st))
  `);

  const allPathRow = pathLevelsRow.find((r) => asStr(r.grp) === "__ALL__") ?? null;
  const pathByOutcome = new Map(
    pathLevelsRow
      .filter((r) => asStr(r.grp) && asStr(r.grp) !== "__ALL__")
      .map((r) => [asStr(r.grp)!, r]),
  );

  const pathTotalDays = asInt(allPathRow?.n_days) ?? 0;
  const FWD_LEVELS = new Set([
    "daily_open",
    "midnight_open",
    "open_0730",
    "p12h",
    "p12m",
    "p12l",
    "asia_mid",
    "london_mid",
  ]);
  const OPEN_SATURATED_LEVELS = new Set(["daily_open", "midnight_open", "open_0730"]);

  const levelTouches: ProfilerLevelTouchRow[] = LEVEL_KEYS.map((lv) => {
    const ln = asInt(lvRow?.[`n_${lv}`]) ?? 0;
    const lk = asInt(lvRow?.[`k_${lv}`]) ?? 0;
    const rthK = asInt(lvRow?.[`rth_${lv}`]) ?? 0;
    const med = asNum(lvRow?.[`med_${lv}`]);
    const expDc = asNum(lvRow?.[`exp_${lv}`]);
    const w = wilson(lk, ln);

    let rthRate: number | null = ln > 0 ? round(rthK / ln) : null;
    let forwardRate: number | null = null;
    let forwardMedianMin: number | null = null;
    let expiryMin: number | null = expDc !== null ? Math.round(expDc) : null;

    if (FWD_LEVELS.has(lv) && pathTotalDays > 0 && allPathRow) {
      const fk = asInt(allPathRow[`k_fwd_${lv}`]) ?? 0;
      forwardRate = round(fk / pathTotalDays);
      const fm = asNum(allPathRow[`med_fwd_${lv}`]);
      forwardMedianMin = fm !== null ? Math.round(fm) : null;
      const ex = asNum(allPathRow[`exp_ev_${lv}`]);
      if (ex !== null) expiryMin = Math.round(ex);
      if (OPEN_SATURATED_LEVELS.has(lv)) {
        const ek = asInt(allPathRow[`k_ev_${lv}`]) ?? 0;
        rthRate = round(ek / pathTotalDays);
      }
    }

    const expired =
      asOfClamped !== null &&
      expiryMin !== null &&
      asOfClamped > expiryMin &&
      forwardRate !== null &&
      forwardRate < 0.35;

    return {
      level: lv,
      n: ln,
      touched: lk,
      rate: w ? round(w.estimate) : null,
      ci95: w ? [round(w.lo), round(w.hi)] : null,
      lowSample: ln < config.minN.warn,
      medianTouchMin: med !== null ? Math.round(med) : null,
      rthRate,
      forwardRate,
      forwardMedianMin,
      expiryMin,
      expired,
    };
  });

  // 5c. True Prior Settlement (prev_close) 50% & 100% Gap-Fill Summary
  const nSettleAll = asInt(allPathRow?.n_settle) ?? 0;
  const settlementGap: ProfilerSettlementGapSummary | null =
    nSettleAll > 0 && allPathRow
      ? {
          n: nSettleAll,
          gap50Rate: round((asInt(allPathRow.k_s50_all) ?? 0) / nSettleAll),
          gap100Rate: round((asInt(allPathRow.k_s100_all) ?? 0) / nSettleAll),
          forwardGap50Rate: round((asInt(allPathRow.k_s50_fwd) ?? 0) / nSettleAll),
          forwardGap100Rate: round((asInt(allPathRow.k_s100_fwd) ?? 0) / nSettleAll),
          medianFillMin:
            asNum(allPathRow.med_s100_min) !== null ? Math.round(asNum(allPathRow.med_s100_min)!) : null,
          byOutcome: ["LT", "LF", "ST", "SF"].map((st) => {
            const pr = pathByOutcome.get(st);
            const ns = asInt(pr?.n_settle) ?? 0;
            return {
              status: st,
              n: ns,
              gap50Rate: ns > 0 ? round((asInt(pr?.k_s50_fwd) ?? 0) / ns) : null,
              gap100Rate: ns > 0 ? round((asInt(pr?.k_s100_fwd) ?? 0) / ns) : null,
            };
          }),
        }
      : null;

  // 5d. Outcome-Conditional Breakdowns (bimodal HOD/LOD + per-outcome distance zones + level hit rates)
  const outDistRows = await store.all(`
    ${baseCte}
    SELECT
      ${targetColPrefix}_status AS st,
      count(*)::INT AS n,
      quantile_cont(daily_high_bps, 0.25) AS hi_p25,
      median(daily_high_bps) AS hi_p50,
      quantile_cont(daily_high_bps, 0.75) AS hi_p75,
      quantile_cont(daily_low_bps, 0.25) AS lo_p25,
      median(daily_low_bps) AS lo_p50,
      quantile_cont(daily_low_bps, 0.75) AS lo_p75,
      median(daily_range_bps) AS rng_p50,
      coalesce(sum(CASE WHEN touch_pdh = TRUE THEN 1 ELSE 0 END), 0)::INT AS k_pdh,
      coalesce(sum(CASE WHEN touch_pdm = TRUE THEN 1 ELSE 0 END), 0)::INT AS k_pdm,
      coalesce(sum(CASE WHEN touch_pdl = TRUE THEN 1 ELSE 0 END), 0)::INT AS k_pdl
    FROM matched
    WHERE ${targetColPrefix}_status IN ('LT', 'LF', 'ST', 'SF')
    GROUP BY st
  `);
  const outTimeRows = await store.all(`
    ${baseCte}
    SELECT
      ${targetColPrefix}_status AS st,
      CAST(floor(hod_min / ${bucketMin}) * ${bucketMin} AS INT) AS hod_b,
      CAST(floor(lod_min / ${bucketMin}) * ${bucketMin} AS INT) AS lod_b,
      CASE WHEN daily_high_bps IS NOT NULL THEN CAST(floor(daily_high_bps / 10.0) * 10 AS INT) ELSE NULL END AS hi_bin,
      CASE WHEN daily_low_bps IS NOT NULL THEN CAST(floor(daily_low_bps / 10.0) * 10 AS INT) ELSE NULL END AS lo_bin
    FROM matched
    WHERE ${targetColPrefix}_status IN ('LT', 'LF', 'ST', 'SF')
  `);

  const outDistMap = new Map(outDistRows.map((r) => [asStr(r.st) ?? "", r]));
  const hodBucketsBySt = new Map<string, Map<number, number>>();
  const lodBucketsBySt = new Map<string, Map<number, number>>();
  const hiBinsBySt = new Map<string, Map<number, number>>();
  const loBinsBySt = new Map<string, Map<number, number>>();
  for (const r of outTimeRows) {
    const st = asStr(r.st) ?? "";
    const hb = asInt(r.hod_b);
    const lb = asInt(r.lod_b);
    const hib = asInt(r.hi_bin);
    const lob = asInt(r.lo_bin);
    if (hb !== null) {
      if (!hodBucketsBySt.has(st)) hodBucketsBySt.set(st, new Map());
      const mp = hodBucketsBySt.get(st)!;
      mp.set(hb, (mp.get(hb) ?? 0) + 1);
    }
    if (lb !== null) {
      if (!lodBucketsBySt.has(st)) lodBucketsBySt.set(st, new Map());
      const mp = lodBucketsBySt.get(st)!;
      mp.set(lb, (mp.get(lb) ?? 0) + 1);
    }
    if (hib !== null) {
      if (!hiBinsBySt.has(st)) hiBinsBySt.set(st, new Map());
      const mp = hiBinsBySt.get(st)!;
      mp.set(hib, (mp.get(hib) ?? 0) + 1);
    }
    if (lob !== null) {
      if (!loBinsBySt.has(st)) loBinsBySt.set(st, new Map());
      const mp = loBinsBySt.get(st)!;
      mp.set(lob, (mp.get(lob) ?? 0) + 1);
    }
  }
  const pickPrimaryAndSecondary = (
    counts: Map<number, number> | undefined,
  ): { primary: number | null; secondary: number | null } => {
    if (!counts || counts.size === 0) return { primary: null, secondary: null };
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const primary = sorted[0]![0];
    const primaryCnt = sorted[0]![1];
    // Secondary mode: at least 90m away from primary and >= 45% of primary count (captures bimodal 09:30 vs 15:45!)
    const sec = sorted.find(([b, c]) => Math.abs(b - primary) >= 90 && c >= Math.max(2, primaryCnt * 0.45));
    return { primary, secondary: sec ? sec[0] : null };
  };
  const pickModeKey = (counts: Map<number, number> | undefined): number | null => {
    if (!counts || counts.size === 0) return null;
    let bestKey: number | null = null;
    let bestCnt = 0;
    for (const [k, c] of counts.entries()) {
      if (c > bestCnt) {
        bestCnt = c;
        bestKey = k;
      }
    }
    return bestKey;
  };

  const outcomeBreakdowns: ProfilerOutcomeBreakdown[] = ["LT", "LF", "ST", "SF"].map((st) => {
    const dr = outDistMap.get(st);
    const pr = pathByOutcome.get(st);
    const n = asInt(dr?.n) ?? 0;
    const pn = asInt(pr?.n_days) ?? 0;
    const ns = asInt(pr?.n_settle) ?? 0;
    const hod = pickPrimaryAndSecondary(hodBucketsBySt.get(st));
    const lod = pickPrimaryAndSecondary(lodBucketsBySt.get(st));
    const hiMode = pickModeKey(hiBinsBySt.get(st));
    const loMode = pickModeKey(loBinsBySt.get(st));
    const rateOf = (k: number | null, denom: number) => (denom > 0 && k !== null ? round(k / denom) : null);

    return {
      status: st,
      n,
      hodModeMin: hod.primary,
      hodModeEt: hod.primary !== null ? offsetMinToEtLabel(hod.primary) : null,
      hodSecondaryMin: hod.secondary,
      hodSecondaryEt: hod.secondary !== null ? offsetMinToEtLabel(hod.secondary) : null,
      lodModeMin: lod.primary,
      lodModeEt: lod.primary !== null ? offsetMinToEtLabel(lod.primary) : null,
      lodSecondaryMin: lod.secondary,
      lodSecondaryEt: lod.secondary !== null ? offsetMinToEtLabel(lod.secondary) : null,
      dailyHighModeBps: hiMode,
      dailyHighP25Bps: asNum(dr?.hi_p25) !== null ? round(asNum(dr?.hi_p25)!) : null,
      dailyHighP50Bps: asNum(dr?.hi_p50) !== null ? round(asNum(dr?.hi_p50)!) : null,
      dailyHighP75Bps: asNum(dr?.hi_p75) !== null ? round(asNum(dr?.hi_p75)!) : null,
      dailyLowModeBps: loMode,
      dailyLowP25Bps: asNum(dr?.lo_p25) !== null ? round(asNum(dr?.lo_p25)!) : null,
      dailyLowP50Bps: asNum(dr?.lo_p50) !== null ? round(asNum(dr?.lo_p50)!) : null,
      dailyLowP75Bps: asNum(dr?.lo_p75) !== null ? round(asNum(dr?.lo_p75)!) : null,
      dailyRangeP50Bps: asNum(dr?.rng_p50) !== null ? round(asNum(dr?.rng_p50)!) : null,
      levels: {
        pdh: rateOf(asInt(dr?.k_pdh), n),
        pdm: rateOf(asInt(dr?.k_pdm), n),
        pdl: rateOf(asInt(dr?.k_pdl), n),
        p12h: rateOf(asInt(pr?.k_fwd_p12h), pn),
        p12m: rateOf(asInt(pr?.k_fwd_p12m), pn),
        p12l: rateOf(asInt(pr?.k_fwd_p12l), pn),
        daily_open: rateOf(asInt(pr?.k_fwd_daily_open), pn),
        midnight_open: rateOf(asInt(pr?.k_fwd_midnight_open), pn),
        open_0730: rateOf(asInt(pr?.k_fwd_open_0730), pn),
        asia_mid: rateOf(asInt(pr?.k_fwd_asia_mid), pn),
        london_mid: rateOf(asInt(pr?.k_fwd_london_mid), pn),
        settle_50: rateOf(asInt(pr?.k_s50_fwd), ns),
        settle_100: rateOf(asInt(pr?.k_s100_fwd), ns),
      },
    };
  });

  // 6. Recent matched dates for drilldown
  const dateRows = await store.all(`
    ${baseCte}
    SELECT CAST(trade_date AS VARCHAR) AS td FROM matched ORDER BY trade_date DESC LIMIT 50
  `);

  return {
    symbol: symbolName,
    targetSession: req.targetSession,
    n: totalN,
    guards,
    outcomes,
    dailyHighDist: parseDist(summaryRow, "hi", "bps"),
    dailyLowDist: parseDist(summaryRow, "lo", "bps"),
    dailyRangeDist: parseDist(summaryRow, "rng", "bps"),
    highRangeBins,
    lowRangeBins,
    timeBuckets,
    sessionTimeBuckets,
    medianFalseMin,
    medianBrokenMin,
    sessionShares,
    levelTouches,
    settlementGap,
    outcomeBreakdowns,
    matchedDates: dateRows.map((r) => asStr(r.td) ?? "").filter(Boolean),
    disclaimer: DISCLAIMER,
  };
}

const SESSION_BUCKET_BOUNDS: Readonly<
  Record<Exclude<ProfilerTargetSession, "daily">, { startIdx: number; endIdx: number }>
> = {
  asia: { startIdx: 0, endIdx: 102 }, // 18:00 - 02:30 ET
  london: { startIdx: 102, endIdx: 162 }, // 02:30 - 07:30 ET
  ny1: { startIdx: 162, endIdx: 210 }, // 07:30 - 11:30 ET
  ny2: { startIdx: 210, endIdx: 264 }, // 11:30 - 16:00 ET
};

export async function runProfilerPriceModel(
  store: Store,
  config: EdgeStatsConfig,
  req: ProfilerSuiteRequest & {
    anchor?: PriceModelAnchor;
    sessionScope?: PriceModelSessionScope;
  },
): Promise<ProfilerPriceModelResult> {
  await ensureDailyTables(store);
  const { fromClause, whereClause, symbolName } = buildProfilerWhere(config, req);
  const bucketMin = req.bucketMinutes ?? 5;
  const groupFactor = Math.max(1, Math.floor(bucketMin / 5));
  const requestedAnchor: PriceModelAnchor = req.anchor ?? "daily_open";
  const anchor: PriceModelAnchor =
    requestedAnchor === "session_open" && req.targetSession === "daily" ? "daily_open" : requestedAnchor;
  const sessionScope: PriceModelSessionScope = req.sessionScope ?? "full_day";

  const sessBounds = req.targetSession !== "daily" ? SESSION_BUCKET_BOUNDS[req.targetSession] : null;
  const bucketConds: string[] = [];
  if (sessBounds && sessionScope === "session_only") {
    bucketConds.push(`p.bucket_idx >= ${sessBounds.startIdx}`, `p.bucket_idx < ${sessBounds.endIdx}`);
  } else if (sessBounds && sessionScope === "session_to_eod") {
    bucketConds.push(`p.bucket_idx >= ${sessBounds.startIdx}`);
  }

  let matchedSelect = "d.symbol, d.trade_date";
  let hiExpr: string;
  let loExpr: string;
  let clExpr: string;
  let validExpr: string;

  if (anchor === "session_open" && req.targetSession !== "daily") {
    const openCol = `d.${req.targetSession}_box_open`;
    matchedSelect = `d.symbol, d.trade_date, d.daily_open AS d_open, ${openCol} AS s_open`;
    hiExpr = "(((m.d_open * (1.0 + p.high_bps_daily_open / 10000.0)) / m.s_open) - 1.0) * 10000.0";
    loExpr = "(((m.d_open * (1.0 + p.low_bps_daily_open / 10000.0)) / m.s_open) - 1.0) * 10000.0";
    clExpr = "(((m.d_open * (1.0 + p.close_bps_daily_open / 10000.0)) / m.s_open) - 1.0) * 10000.0";
    validExpr = "p.close_bps_daily_open IS NOT NULL AND m.d_open > 0 AND m.s_open > 0";
  } else if (anchor === "prev_close") {
    hiExpr = "p.high_bps_prev_close";
    loExpr = "p.low_bps_prev_close";
    clExpr = "p.close_bps_prev_close";
    validExpr = "p.close_bps_prev_close IS NOT NULL";
  } else {
    hiExpr = "p.high_bps_daily_open";
    loExpr = "p.low_bps_daily_open";
    clExpr = "p.close_bps_daily_open";
    validExpr = "p.close_bps_daily_open IS NOT NULL";
  }

  const pathWhere = [validExpr, ...bucketConds].join(" AND ");

  const countRow = await store.one(`
    SELECT count(*)::INT AS n ${fromClause} WHERE ${whereClause}
  `);
  const n = asInt(countRow?.n) ?? 0;
  const guards = applyGuards(n, config.minN);

  const rows = await store.all(`
    WITH matched AS (
      SELECT ${matchedSelect} ${fromClause} WHERE ${whereClause}
    ),
    rebinned AS (
      SELECT
        p.trade_date,
        CAST(floor(p.bucket_idx / ${groupFactor}) * ${groupFactor} AS INT) AS bidx,
        max(${hiExpr}) AS hi,
        min(${loExpr}) AS lo,
        arg_max(${clExpr}, p.bucket_idx) AS cl
      FROM daily_paths_5m p
      JOIN matched m ON m.symbol = p.symbol AND m.trade_date = p.trade_date
      WHERE ${pathWhere}
      GROUP BY p.trade_date, bidx
    )
    SELECT
      bidx,
      count(*)::INT AS cnt,
      median(hi) AS med_hi,
      median(lo) AS med_lo,
      median(cl) AS med_cl,
      quantile_cont(cl, 0.25) AS p25_cl,
      quantile_cont(cl, 0.75) AS p75_cl,
      max(hi) AS max_hi,
      min(lo) AS min_lo
    FROM rebinned
    GROUP BY bidx
    ORDER BY bidx
  `);

  const points: PriceModelPoint[] = rows.map((r) => {
    const bidx = asInt(r.bidx) ?? 0;
    return {
      bucketIdx: bidx,
      etLabel: offsetMinToEtLabel(bidx * 5),
      n: asInt(r.cnt) ?? 0,
      medianHighBps: round(asNum(r.med_hi) ?? 0),
      medianLowBps: round(asNum(r.med_lo) ?? 0),
      medianCloseBps: round(asNum(r.med_cl) ?? 0),
      p25CloseBps: round(asNum(r.p25_cl) ?? 0),
      p75CloseBps: round(asNum(r.p75_cl) ?? 0),
      maxHighBps: round(asNum(r.max_hi) ?? 0),
      minLowBps: round(asNum(r.min_lo) ?? 0),
    };
  });

  return {
    symbol: symbolName,
    targetSession: req.targetSession,
    n,
    bucketMinutes: bucketMin,
    anchor,
    sessionScope,
    guards,
    points,
    disclaimer: DISCLAIMER,
  };
}

function currentEtSession(nowMs = Date.now()): "asia" | "london" | "ny1" | "ny2" | "post_ny2" {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  if (mins >= 18 * 60 || mins < 2 * 60 + 30) return "asia";
  if (mins < 7 * 60 + 30) return "london";
  if (mins < 11 * 60 + 30) return "ny1";
  if (mins < 16 * 60) return "ny2";
  return "post_ny2";
}

function resolveLiveStoragePath(symCfg: SymbolConfig, store: Store): string | null {
  const name = symCfg.external?.name ?? symCfg.symbol.replace(/\d+$/, "");
  const repoRoot = resolve(dirname(store.dataDir), "..", "..");
  const p = resolve(repoRoot, "data", "live", `live_storage_-${name}.parquet`);
  return existsSync(p) ? p : null;
}

function resolveRollsPath(symCfg: SymbolConfig, store: Store): string | null {
  const root = (symCfg.external?.name ?? symCfg.symbol.replace(/\d+$/, "")).toUpperCase();
  const baseDir = dirname(store.dataDir);
  const candidates: string[] = [];
  if (symCfg.external) {
    const extRoot = resolve(baseDir, symCfg.external.root);
    candidates.push(resolve(dirname(dirname(extRoot)), "rolls", `${root}.parquet`));
    candidates.push(resolve(dirname(extRoot), "rolls", `${root}.parquet`));
  }
  const repoRoot = resolve(baseDir, "..", "..");
  candidates.push(resolve(repoRoot, "data", "market", "rolls", `${root}.parquet`));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const etDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hour12: false,
});

function etGlobexTradeDateIso(ms: number): string {
  const parts = Object.fromEntries(
    etDateFormatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const y = Number(parts.year);
  const mo = Number(parts.month);
  const d = Number(parts.day);
  const h = Number(parts.hour) % 24;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (h >= 18) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * Compute today's LIVE Daily Profiler context directly from `data/live/live_storage_-<NAME>.parquet`
 * via `crates/spine_wasm::daily_profiler_batch` (ADR-039 single causal engine),
 * falling back to the latest `daily_context` row if live storage is unavailable.
 */
export async function detectLiveProfilerContext(
  store: Store,
  config: EdgeStatsConfig,
  symbol: string,
): Promise<ProfilerLiveContext | null> {
  await ensureDailyTables(store);
  const symCfg = findSymbol(config, symbol);
  const activeSess = currentEtSession();
  const livePath = resolveLiveStoragePath(symCfg, store);

  if (livePath) {
    try {
      // Load the last ~5 calendar days of 1m bars so prev_ny1/prev_ny2 + today's Asia/London/NY1/NY2 are causally populated
      const rows = await store.all(`
        SELECT time, open, high, low, close, coalesce(volume, 0) AS volume
        FROM read_parquet(${sqlPath(livePath)})
        WHERE time >= (SELECT max(time) - 5 * 86400000 FROM read_parquet(${sqlPath(livePath)}))
        ORDER BY time
      `);
      const n = rows.length;
      if (n >= 10) {
        const rollsPath = resolveRollsPath(symCfg, store);
        const rollDates = new Set<string>();
        if (rollsPath) {
          try {
            const rollRows = await store.all(
              `SELECT CAST(trading_date AS VARCHAR) AS td FROM read_parquet(${sqlPath(rollsPath)})`,
            );
            for (const rr of rollRows) {
              const td = asStr(rr.td);
              if (td) rollDates.add(td.slice(0, 10));
            }
          } catch {
            // gracefully fall back to empty roll set
          }
        }

        const tsOpenS = new Float64Array(n);
        const open = new Float64Array(n);
        const high = new Float64Array(n);
        const low = new Float64Array(n);
        const close = new Float64Array(n);
        const volume = new Float64Array(n);
        const isRoll = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          const r = rows[i]!;
          const ms = asNum(r.time) ?? 0;
          tsOpenS[i] = Math.floor(ms / 1000);
          open[i] = asNum(r.open) ?? 0;
          high[i] = asNum(r.high) ?? 0;
          low[i] = asNum(r.low) ?? 0;
          close[i] = asNum(r.close) ?? 0;
          volume[i] = asNum(r.volume) ?? 0;
          if (rollDates.size > 0 && rollDates.has(etGlobexTradeDateIso(ms))) {
            isRoll[i] = 1;
          }
        }
        const batch = runDailyProfilerBatch(tsOpenS, open, high, low, close, volume, isRoll);
        const latest = batch.days[batch.days.length - 1];
        if (latest) {
          return {
            tradeDate: latest.trade_date,
            currentSession: activeSess,
            source: "live_storage",
            asiaStatus: latest.asia.status,
            asiaBroken: latest.asia.broken,
            londonStatus: latest.london.status,
            londonBroken: latest.london.broken,
            ny1Status: latest.ny1.status,
            ny1Broken: latest.ny1.broken,
            ny2Status: latest.ny2.status,
            ny2Broken: latest.ny2.broken,
            prevNy1Status: latest.prev_ny1_status,
            prevNy1Broken: latest.prev_ny1_broken,
            prevNy2Status: latest.prev_ny2_status,
            prevNy2Broken: latest.prev_ny2_broken,
            p12Scenario: latest.p12_scenario,
            alnPattern: latest.aln_pattern,
            brokenBroken: latest.broken_broken,
            isRollDay: latest.is_roll_day,
            complete: latest.complete,
          };
        }
      }
    } catch {
      // fall through to daily_context
    }
  }

  const row = await store.one(`
    SELECT CAST(trade_date AS VARCHAR) AS tradeDate,
           asia_status AS asiaStatus, asia_broken AS asiaBroken,
           london_status AS londonStatus, london_broken AS londonBroken,
           ny1_status AS ny1Status, ny1_broken AS ny1Broken,
           ny2_status AS ny2Status, ny2_broken AS ny2Broken,
           prev_ny1_status AS prevNy1Status, prev_ny1_broken AS prevNy1Broken,
           prev_ny2_status AS prevNy2Status, prev_ny2_broken AS prevNy2Broken,
           p12_scenario AS p12Scenario, aln_pattern AS alnPattern, broken_broken AS brokenBroken,
           is_roll_day AS isRollDay, complete
    FROM daily_context
    WHERE symbol = ${sqlStr(symCfg.symbol)}
    ORDER BY trade_date DESC
    LIMIT 1
  `);
  if (!row) return null;
  const asBool = (v: unknown) => (typeof v === "boolean" ? v : null);
  return {
    tradeDate: asStr(row.tradeDate) ?? "",
    currentSession: activeSess,
    source: "daily_context",
    asiaStatus: asStr(row.asiaStatus),
    asiaBroken: asBool(row.asiaBroken),
    londonStatus: asStr(row.londonStatus),
    londonBroken: asBool(row.londonBroken),
    ny1Status: asStr(row.ny1Status),
    ny1Broken: asBool(row.ny1Broken),
    ny2Status: asStr(row.ny2Status),
    ny2Broken: asBool(row.ny2Broken),
    prevNy1Status: asStr(row.prevNy1Status),
    prevNy1Broken: asBool(row.prevNy1Broken),
    prevNy2Status: asStr(row.prevNy2Status),
    prevNy2Broken: asBool(row.prevNy2Broken),
    p12Scenario: asStr(row.p12Scenario),
    alnPattern: asStr(row.alnPattern),
    brokenBroken: asBool(row.brokenBroken),
    isRollDay: Boolean(row.isRollDay),
    complete: Boolean(row.complete),
  };
}
