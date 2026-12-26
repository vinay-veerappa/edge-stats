/*
  Unified Multi-Timeframe Candle Projection Engine.
  Combines three complementary statistical lenses over `cs_candles`:
    1. Wick Science (BVDS-style slot wick zones [Q25, Q90], causal reversal rates,
       Standard 75/50/25/10% & Overextension 25/10/5% survival bands, mean survival
       marker, live conditional survival, prev-H/L sweep matrix, first_extreme).
    2. Range Probability (TamaraKGreen-style 12-decile open_pos bucket, close-only
       resolve rate & conditional direction, train/test split, analytical random-walk
       geometry baseline & +pp edge, parallel MTF radar, rolling live drift scorecard).
    3. Candle Science v17.5 (optional 16-dim sig_mask & prior-range size regime
       conditioning with transparent hierarchical backoff + Wilson 95% CIs).
*/
import type { EdgeStatsConfig } from "../config";
import { defaultSessionKey, findSymbol } from "../config";
import { ensureDailyTables } from "../features/dailySchema";
import { computeOpenPosBucket, currentGlobexTradeDateIso } from "../features/deriveDaily";
import { CS_DIM_BIT, type CsDimName } from "../features/spineAdapter";
import { applyGuards, wilson, type GuardResult } from "../stats/stats";
import type { Store } from "../store/store";
import { sqlDate, sqlStr } from "../util/sql";
import { asNum, asStr, round } from "../util/values";
import {
  CANDLE_SCIENCE_TF_MS,
  type CandleScienceTf,
} from "./candleScienceSuite";
import { compileConditionExpr } from "./compile";
import { compileCtxFor, DISCLAIMER } from "./execute";
import { parseConditionDsl } from "./parser";

export type ProjectionMode = "standard" | "overextension" | "full";
export type C2SizeRegime = "small" | "normal" | "large";
export type MacroFilterMode = "off" | "clean" | "event_only";

export const ALL_PROJECTION_TFS: CandleScienceTf[] = [
  "15m",
  "30m",
  "1h",
  "2h",
  "3h",
  "4h",
  "1d",
];

export interface CandleProjectionRequest {
  symbol: string;
  tf?: CandleScienceTf;
  /** NY local wall-clock slot e.g. "05:30" (auto-detected from latest bar if omitted; ignored for 1d). */
  slot?: string;
  /** Optional day-of-week filter (1=Mon .. 5=Fri), useful for 1d. */
  dow?: number;
  /** Current candle open price (defaults to latest bar open). */
  open?: number;
  prevHigh?: number;
  prevLow?: number;
  prevBull?: boolean;
  /** Optional live forming high/low for live conditional survival & sweep status. */
  liveHigh?: number;
  liveLow?: number;
  /** Fraction of current HTF candle elapsed in [0, 1) for time-decay conditional survival. */
  elapsedFrac?: number;
  mode?: ProjectionMode;
  dims?: Partial<Record<CsDimName, boolean>>;
  c2SizeRegime?: C2SizeRegime;
  macroFilter?: MacroFilterMode;
  /** Exponential recency half-life in sessions (0 or omitted = equal weights). */
  halfLifeSessions?: number;
  /** Scale bps bands by trailing-20-slot vol / full-sample vol (default true). */
  volScale?: boolean;
  whereDsl?: string;
  since?: string;
  until?: string;
  includeRadar?: boolean;
  includeDrift?: boolean;
  trackN?: number;
  minN?: number;
}

export interface SurvivalBand {
  p: number;
  bps: number;
  pts: number | null;
  price: number | null;
  atrMult: number | null;
  activeInMode: boolean;
}

export interface MeanSurvivalMarker {
  bps: number;
  pts: number | null;
  price: number | null;
  empiricalSurvival: number;
}

export interface WickZoneSide {
  n: number;
  fromBps: number | null;
  toBps: number | null;
  fromPts: number | null;
  toPts: number | null;
  fromPrice: number | null;
  toPrice: number | null;
  /** Median (P50) adverse excursion (MAE) before closing in the favored direction. */
  medBps: number | null;
  medPts: number | null;
  medPrice: number | null;
  /** Causal: P(closes in expected reversal direction | excursion reached Q25 inner edge). */
  causalReversalN: number;
  causalReversalRate: number | null;
  causalReversalCi95: [number, number] | null;
  /** Causal: P(excursion stays <= Q90 outer edge | excursion reached Q25 inner edge). */
  holdRate: number | null;
  holdCi95: [number, number] | null;
}

export interface CandleScienceBias {
  dir: "UP" | "DOWN" | "NEUTRAL";
  bullRate: number | null;
  n: number;
  c2Conditioned: boolean;
  /** Cross-check against Range Probability: 'confirmed' (agree), 'conflict' (oppose), 'cs_only' (RP neutral), 'neutral'. */
  status: "confirmed" | "conflict" | "cs_only" | "neutral";
}

export interface LiveConditionalTarget {
  pUnconditional: number;
  bps: number;
  pts: number | null;
  price: number | null;
  condProb: number | null;
  /** Time-decay adjusted conditional survival given `elapsedFrac` remaining in the bar. */
  timeAdjCondProb: number | null;
  condCi95: [number, number] | null;
  denomN: number;
}

export interface LiveSurvivalState {
  elapsedFrac: number | null;
  uNowBps: number | null;
  uNowPts: number | null;
  survivalUpNow: number | null;
  nextTargetsUp: LiveConditionalTarget[];
  dNowBps: number | null;
  dNowPts: number | null;
  survivalDownNow: number | null;
  nextTargetsDown: LiveConditionalTarget[];
}

export interface PrevSweepBranch {
  n: number;
  takeHighRate: number | null;
  takeHighCi95: [number, number] | null;
  takeLowRate: number | null;
  takeLowCi95: [number, number] | null;
}

export interface RangeProbabilityLayer {
  openPos: number | null;
  openPosBucket: number | null;
  bucketLabel: string | null;
  n: number;
  resolvedN: number;
  resolveRate: number | null;
  resolveCi95: [number, number] | null;
  condDirection: "UP" | "DOWN" | "NEUTRAL";
  condAboveRate: number | null;
  condAboveCi95: [number, number] | null;
  condBelowRate: number | null;
  condBelowCi95: [number, number] | null;
  unconditional: {
    abovePrevHigh: number | null;
    belowPrevLow: number | null;
    insideNoResult: number | null;
  };
  trainTest: {
    trainN: number;
    trainRate: number | null;
    testN: number;
    testRate: number | null;
  };
  geometryBaseline: {
    sigmaRatio: number | null;
    geomResolveRate: number | null;
    geomCondAboveRate: number | null;
    edgeVsGeometryPp: number | null;
  };
  qualifies70: boolean;
  backedOff: boolean;
}

export interface DriftScorecard {
  calls: number;
  resolved: number;
  unresolved: number;
  claimedWinRate: number | null;
  actualWinRate: number | null;
  driftPp: number | null;
  claimedResolveRate: number | null;
  actualResolveRate: number | null;
}

export interface MtfRadarRow {
  tf: CandleScienceTf;
  slotEt: string | null;
  openPos: number | null;
  bucketLabel: string | null;
  condDirection: "UP" | "DOWN" | "NEUTRAL";
  condProb: number | null;
  resolveRate: number | null;
  edgeVsGeometryPp: number | null;
  n: number;
  qualifies70: boolean;
}

export interface CandleProjectionResult {
  meta: {
    symbol: string;
    tf: CandleScienceTf;
    slotEt: string | null;
    dow: number | null;
    mode: ProjectionMode;
    openPrice: number | null;
    prevHigh: number | null;
    prevLow: number | null;
    prevBull: boolean | null;
    n: number;
    bullCount: number;
    bearCount: number;
    dojiCount: number;
    slotAvgRangeBps: number | null;
    slotAvgRangePts: number | null;
    slotMedianRangeBps: number | null;
    recentSlotMedianRangeBps: number | null;
    volScaleFactor: number;
    halfLifeSessions: number;
    guards: GuardResult;
    condUsed: string[];
    condDropped: string[];
    disclaimer: string;
  };
  wickScience: {
    wickZones: {
      below: WickZoneSide;
      above: WickZoneSide;
    };
    extensionZones: {
      up: SurvivalBand[];
      down: SurvivalBand[];
      meanUp: MeanSurvivalMarker | null;
      meanDown: MeanSurvivalMarker | null;
    };
    liveSurvival: LiveSurvivalState | null;
    prevSweep: {
      afterBull: PrevSweepBranch;
      afterBear: PrevSweepBranch;
      activeCondition: "bull" | "bear" | null;
      thisCandleSoFar: {
        tookHigh: boolean | null;
        tookLow: boolean | null;
      };
    };
    firstExtreme: {
      n: number;
      highFirstRate: number | null;
      highFirstCi95: [number, number] | null;
      lowFirstRate: number | null;
    };
  };
  rangeProbability: RangeProbabilityLayer;
  csBias: CandleScienceBias;
  driftScorecard: DriftScorecard | null;
  mtfRadar: MtfRadarRow[] | null;
}

interface RawCsRow {
  barTs: number;
  slotEt: string;
  c2H: number;
  c2L: number;
  c2Dir: string;
  c3O: number;
  c3H: number;
  c3L: number;
  c3C: number;
  c3Bull: boolean;
  c3hGtC2h: boolean;
  c3lLtC2l: boolean;
  c3cGtC2h: boolean;
  c3cGtC2l: boolean;
  mfeLongBps: number;
  mfeShortBps: number;
  openPos: number | null;
  openPosBucket: number | null;
  firstExtreme: string | null;
}

export function openPosBucketLabel(bucket: number | null): string | null {
  if (bucket === null) return null;
  if (bucket <= 0) return "< 0.0";
  if (bucket >= 11) return ">= 1.0";
  const lo = ((bucket - 1) / 10).toFixed(1);
  const hi = (bucket / 10).toFixed(1);
  return `${lo} - ${hi}`;
}

/** Standard normal CDF via Abramowitz & Stegun 7.1.26 (error < 1.5e-7). */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * Analytical symmetric random-walk geometry baseline for a candle opening at
 * `openPos` in [0, 1] of the prior range, with step dispersion `sigmaRatio`
 * (median next-bar range / prior-bar range).
 */
export function computeGeometryBaseline(
  openPos: number | null,
  sigmaRatio: number | null,
): { geomResolveRate: number | null; geomCondAboveRate: number | null } {
  if (openPos === null || !Number.isFinite(openPos)) {
    return { geomResolveRate: null, geomCondAboveRate: null };
  }
  const sigma = Math.max(0.25, Math.min(3.0, sigmaRatio ?? 1.0));
  const pUp = 1 - normalCdf((1 - openPos) / sigma);
  const pDn = normalCdf(-openPos / sigma);
  const pRes = Math.min(1, pUp + pDn);
  const pCondUp = pRes > 1e-9 ? pUp / pRes : 0.5;
  return {
    geomResolveRate: round(pRes, 4),
    geomCondAboveRate: round(pCondUp, 4),
  };
}

function sortedQuantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const frac = pos - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

interface WeightedVal {
  v: number;
  w: number;
}

/** Compute recency-weighted empirical quantile (falls back to equal weights when all w=1). */
function weightedQuantile(items: WeightedVal[], q: number): number | null {
  if (items.length === 0) return null;
  if (items.length === 1) return items[0]!.v;
  const sorted = [...items].sort((a, b) => a.v - b.v);
  let totalW = 0;
  for (const it of sorted) totalW += it.w;
  if (!(totalW > 0)) return sortedQuantile(sorted.map((x) => x.v), q);
  const target = Math.max(0, Math.min(1, q)) * totalW;
  let cum = 0;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const prevCum = cum;
    cum += cur.w;
    if (cum >= target) {
      if (i === 0 || cur.w <= 0) return cur.v;
      const prev = sorted[i - 1]!;
      const frac = Math.max(0, Math.min(1, (target - prevCum) / cur.w));
      return prev.v + (cur.v - prev.v) * frac;
    }
  }
  return sorted[sorted.length - 1]!.v;
}

function weightedMean(items: WeightedVal[]): number | null {
  if (items.length === 0) return null;
  let sumVW = 0;
  let sumW = 0;
  for (const it of items) {
    sumVW += it.v * it.w;
    sumW += it.w;
  }
  return sumW > 0 ? sumVW / sumW : null;
}

function weightedSurvivalAt(items: WeightedVal[], threshold: number): number {
  if (items.length === 0) return 0;
  let sumHit = 0;
  let sumW = 0;
  for (const it of items) {
    sumW += it.w;
    if (it.v >= threshold) sumHit += it.w;
  }
  return sumW > 0 ? sumHit / sumW : 0;
}

function recencyWeight(idx: number, total: number, halfLifeSessions: number): number {
  if (!(halfLifeSessions > 0) || total <= 1) return 1;
  const age = total - 1 - idx;
  return Math.pow(0.5, age / halfLifeSessions);
}

function bpsToPts(bps: number | null, openPrice: number | null): number | null {
  if (bps === null || openPrice === null || !Number.isFinite(openPrice) || openPrice <= 0) {
    return null;
  }
  return round((bps * openPrice) / 10_000, 2);
}

function buildBitMasks(dims?: Partial<Record<CsDimName, boolean>>): {
  activeMask: number;
  expectedMask: number;
} {
  let activeMask = 0;
  let expectedMask = 0;
  if (!dims) return { activeMask, expectedMask };
  for (const [k, val] of Object.entries(dims)) {
    if (typeof val !== "boolean") continue;
    const bitIdx = CS_DIM_BIT[k as CsDimName];
    if (bitIdx === undefined) continue;
    const bit = 1 << bitIdx;
    activeMask |= bit;
    if (val) expectedMask |= bit;
  }
  return { activeMask, expectedMask };
}

function buildSurvivalBands(
  weightedBps: WeightedVal[],
  openPrice: number | null,
  medianRangeBps: number | null,
  volScaleFactor: number,
  sign: 1 | -1,
  mode: ProjectionMode,
): { bands: SurvivalBand[]; mean: MeanSurvivalMarker | null } {
  if (weightedBps.length === 0) return { bands: [], mean: null };
  const probs = [0.75, 0.7, 0.5, 0.3, 0.25, 0.1, 0.05];
  const bands: SurvivalBand[] = [];
  for (const p of probs) {
    const qVal = weightedQuantile(weightedBps, 1 - p);
    if (qVal === null) continue;
    const scaledBps = qVal * volScaleFactor;
    const bps = round(scaledBps, 2);
    const pts = bpsToPts(bps, openPrice);
    const price = pts !== null && openPrice !== null ? round(openPrice + sign * pts, 2) : null;
    const atrMult =
      medianRangeBps !== null && medianRangeBps > 0 ? round(qVal / medianRangeBps, 2) : null;
    const activeInMode =
      mode === "full"
        ? true
        : mode === "overextension"
          ? p <= 0.3
          : p >= 0.1;
    bands.push({ p, bps, pts, price, atrMult, activeInMode });
  }
  const rawMean = weightedMean(weightedBps) ?? 0;
  const reachedFrac = weightedSurvivalAt(weightedBps, rawMean);
  const meanBps = round(rawMean * volScaleFactor, 2);
  const meanPts = bpsToPts(meanBps, openPrice);
  const mean: MeanSurvivalMarker = {
    bps: meanBps,
    pts: meanPts,
    price: meanPts !== null && openPrice !== null ? round(openPrice + sign * meanPts, 2) : null,
    empiricalSurvival: round(reachedFrac, 4),
  };
  return { bands, mean };
}

function computeWickZoneSide(
  allRows: RawCsRow[],
  weights: number[],
  side: "below" | "above",
  openPrice: number | null,
  volScaleFactor: number,
): WickZoneSide {
  const wicks: WeightedVal[] = [];
  for (let i = 0; i < allRows.length; i++) {
    const r = allRows[i]!;
    const matchDir = side === "below" ? r.c3C > r.c3O : r.c3C < r.c3O;
    if (!matchDir) continue;
    const v = side === "below" ? r.mfeShortBps : r.mfeLongBps;
    if (Number.isFinite(v) && v >= 0) wicks.push({ v, w: weights[i] ?? 1 });
  }

  const q25 = weightedQuantile(wicks, 0.25);
  const q50 = weightedQuantile(wicks, 0.5);
  const q90 = weightedQuantile(wicks, 0.9);
  const fromBps = q25 !== null ? round(q25 * volScaleFactor, 2) : null;
  const medBps = q50 !== null ? round(q50 * volScaleFactor, 2) : null;
  const toBps = q90 !== null ? round(q90 * volScaleFactor, 2) : null;
  const fromPts = bpsToPts(fromBps, openPrice);
  const medPts = bpsToPts(medBps, openPrice);
  const toPts = bpsToPts(toBps, openPrice);
  const sign = side === "below" ? -1 : 1;
  const fromPrice =
    fromPts !== null && openPrice !== null ? round(openPrice + sign * fromPts, 2) : null;
  const medPrice =
    medPts !== null && openPrice !== null ? round(openPrice + sign * medPts, 2) : null;
  const toPrice = toPts !== null && openPrice !== null ? round(openPrice + sign * toPts, 2) : null;

  // Causal probabilities: over ALL candles that traded into the unscaled wick zone (>= q25)
  let causalN = 0;
  let revK = 0;
  let holdK = 0;
  if (q25 !== null && q90 !== null) {
    for (const r of allRows) {
      const exc = side === "below" ? r.mfeShortBps : r.mfeLongBps;
      if (exc >= q25) {
        causalN++;
        if (side === "below" ? r.c3C > r.c3O : r.c3C < r.c3O) revK++;
        if (exc <= q90) holdK++;
      }
    }
  }
  const revW = causalN > 0 ? wilson(revK, causalN) : null;
  const holdW = causalN > 0 ? wilson(holdK, causalN) : null;

  return {
    n: wicks.length,
    fromBps,
    toBps,
    fromPts,
    toPts,
    fromPrice,
    toPrice,
    medBps,
    medPts,
    medPrice,
    causalReversalN: causalN,
    causalReversalRate: revW ? round(revW.estimate, 4) : null,
    causalReversalCi95: revW ? [round(revW.lo, 4), round(revW.hi, 4)] : null,
    holdRate: holdW ? round(holdW.estimate, 4) : null,
    holdCi95: holdW ? [round(holdW.lo, 4), round(holdW.hi, 4)] : null,
  };
}

function computeLiveSurvival(
  uSorted: number[],
  dSorted: number[],
  upBands: SurvivalBand[],
  downBands: SurvivalBand[],
  openPrice: number | null,
  volScaleFactor: number,
  liveHigh?: number,
  liveLow?: number,
  elapsedFrac?: number,
): LiveSurvivalState | null {
  if (openPrice === null || openPrice <= 0 || (liveHigh === undefined && liveLow === undefined)) {
    return null;
  }
  const clampedElapsed =
    elapsedFrac !== undefined && Number.isFinite(elapsedFrac)
      ? Math.max(0, Math.min(0.99, elapsedFrac))
      : null;
  const remSqrt = clampedElapsed !== null ? Math.sqrt(Math.max(0.01, 1 - clampedElapsed)) : 1;

  const evalSide = (
    sorted: number[],
    bands: SurvivalBand[],
    nowBps: number | null,
  ): { survivalNow: number | null; targets: LiveConditionalTarget[] } => {
    if (nowBps === null || sorted.length === 0) return { survivalNow: null, targets: [] };
    // Map live excursion back to unscaled historical bps space
    const invScale = volScaleFactor > 0 ? 1 / volScaleFactor : 1;
    const nowUnscaled = nowBps * invScale;
    const denom = sorted.filter((x) => x >= nowUnscaled).length;
    const survivalNow = round(denom / sorted.length, 4);
    const targets: LiveConditionalTarget[] = [];
    for (const b of bands) {
      if (b.bps <= nowBps) continue;
      const targetUnscaled = b.bps * invScale;
      const num = sorted.filter((x) => x >= targetUnscaled).length;
      const w = denom > 0 ? wilson(num, denom) : null;
      // Time-decay adjusted conditional survival: scale remaining distance by 1/sqrt(1 - elapsedFrac)
      let timeAdj: number | null = w ? round(w.estimate, 4) : null;
      if (clampedElapsed !== null && denom > 0) {
        const effTarget = nowUnscaled + (targetUnscaled - nowUnscaled) / remSqrt;
        const numAdj = sorted.filter((x) => x >= effTarget).length;
        timeAdj = round(numAdj / denom, 4);
      }
      targets.push({
        pUnconditional: b.p,
        bps: b.bps,
        pts: b.pts,
        price: b.price,
        condProb: w ? round(w.estimate, 4) : null,
        timeAdjCondProb: timeAdj,
        condCi95: w ? [round(w.lo, 4), round(w.hi, 4)] : null,
        denomN: denom,
      });
    }
    return { survivalNow, targets };
  };

  const uNowPts = liveHigh !== undefined ? round(Math.max(0, liveHigh - openPrice), 2) : null;
  const uNowBps = uNowPts !== null ? round((uNowPts / openPrice) * 10_000, 2) : null;
  const dNowPts = liveLow !== undefined ? round(Math.max(0, openPrice - liveLow), 2) : null;
  const dNowBps = dNowPts !== null ? round((dNowPts / openPrice) * 10_000, 2) : null;

  const up = evalSide(uSorted, upBands, uNowBps);
  const dn = evalSide(dSorted, downBands, dNowBps);
  return {
    elapsedFrac: clampedElapsed !== null ? round(clampedElapsed, 3) : null,
    uNowBps,
    uNowPts,
    survivalUpNow: up.survivalNow,
    nextTargetsUp: up.targets,
    dNowBps,
    dNowPts,
    survivalDownNow: dn.survivalNow,
    nextTargetsDown: dn.targets,
  };
}

function computeSweepBranch(rows: RawCsRow[]): PrevSweepBranch {
  const n = rows.length;
  if (n === 0) {
    return { n: 0, takeHighRate: null, takeHighCi95: null, takeLowRate: null, takeLowCi95: null };
  }
  let kHi = 0;
  let kLo = 0;
  for (const r of rows) {
    if (r.c3hGtC2h) kHi++;
    if (r.c3lLtC2l) kLo++;
  }
  const wHi = wilson(kHi, n);
  const wLo = wilson(kLo, n);
  return {
    n,
    takeHighRate: wHi ? round(wHi.estimate, 4) : null,
    takeHighCi95: wHi ? [round(wHi.lo, 4), round(wHi.hi, 4)] : null,
    takeLowRate: wLo ? round(wLo.estimate, 4) : null,
    takeLowCi95: wLo ? [round(wLo.lo, 4), round(wLo.hi, 4)] : null,
  };
}

function computeRangeProbability(
  slotRows: RawCsRow[],
  openPos: number | null,
  minN: number,
): RangeProbabilityLayer {
  const bucket = computeOpenPosBucket(openPos);
  const label = openPosBucketLabel(bucket);

  let matched =
    bucket !== null
      ? slotRows.filter((r) => r.openPosBucket === bucket)
      : slotRows;
  let backedOff = false;
  if (bucket !== null && matched.length < minN && slotRows.length > matched.length) {
    // Back off to adjacent deciles (+/- 1) if exact decile is too thin
    const adj = slotRows.filter(
      (r) => r.openPosBucket !== null && Math.abs(r.openPosBucket - bucket) <= 1,
    );
    if (adj.length > matched.length) {
      matched = adj;
      backedOff = true;
    }
  }

  const n = matched.length;
  let kUp = 0;
  let kDn = 0;
  const ratios: number[] = [];
  for (const r of matched) {
    if (r.c3cGtC2h) kUp++;
    else if (!r.c3cGtC2l) kDn++;
    const c2R = r.c2H - r.c2L;
    const c3R = r.c3H - r.c3L;
    if (c2R > 0 && c3R >= 0) ratios.push(c3R / c2R);
  }
  const kRes = kUp + kDn;
  const wRes = n > 0 ? wilson(kRes, n) : null;
  const wUp = kRes > 0 ? wilson(kUp, kRes) : null;
  const wDn = kRes > 0 ? wilson(kDn, kRes) : null;

  const condAbove = wUp ? round(wUp.estimate, 4) : null;
  const condBelow = wDn ? round(wDn.estimate, 4) : null;
  const condDirection: "UP" | "DOWN" | "NEUTRAL" =
    condAbove === null || condBelow === null
      ? "NEUTRAL"
      : condAbove > condBelow
        ? "UP"
        : condBelow > condAbove
          ? "DOWN"
          : "NEUTRAL";

  // Chronological 50/50 train/test split on matched rows
  const mid = Math.floor(n / 2);
  const evalDirRate = (slice: RawCsRow[]): { n: number; rate: number | null } => {
    let up = 0;
    let dn = 0;
    for (const r of slice) {
      if (r.c3cGtC2h) up++;
      else if (!r.c3cGtC2l) dn++;
    }
    const res = up + dn;
    if (res === 0) return { n: slice.length, rate: null };
    const hit = condDirection === "DOWN" ? dn : up;
    return { n: slice.length, rate: round(hit / res, 4) };
  };
  const train = evalDirRate(matched.slice(0, mid));
  const test = evalDirRate(matched.slice(mid));

  ratios.sort((a, b) => a - b);
  const sigmaRatio = sortedQuantile(ratios, 0.5);
  const geom = computeGeometryBaseline(openPos, sigmaRatio);
  const edgePp =
    condAbove !== null && geom.geomCondAboveRate !== null
      ? round((condAbove - geom.geomCondAboveRate) * 100, 2)
      : null;

  const domProb =
    condAbove !== null && condBelow !== null ? Math.max(condAbove, condBelow) : null;

  return {
    openPos: openPos !== null ? round(openPos, 4) : null,
    openPosBucket: bucket,
    bucketLabel: label,
    n,
    resolvedN: kRes,
    resolveRate: wRes ? round(wRes.estimate, 4) : null,
    resolveCi95: wRes ? [round(wRes.lo, 4), round(wRes.hi, 4)] : null,
    condDirection,
    condAboveRate: condAbove,
    condAboveCi95: wUp ? [round(wUp.lo, 4), round(wUp.hi, 4)] : null,
    condBelowRate: condBelow,
    condBelowCi95: wDn ? [round(wDn.lo, 4), round(wDn.hi, 4)] : null,
    unconditional: {
      abovePrevHigh: n > 0 ? round(kUp / n, 4) : null,
      belowPrevLow: n > 0 ? round(kDn / n, 4) : null,
      insideNoResult: n > 0 ? round((n - kRes) / n, 4) : null,
    },
    trainTest: {
      trainN: train.n,
      trainRate: train.rate,
      testN: test.n,
      testRate: test.rate,
    },
    geometryBaseline: {
      sigmaRatio: sigmaRatio !== null ? round(sigmaRatio, 3) : null,
      geomResolveRate: geom.geomResolveRate,
      geomCondAboveRate: geom.geomCondAboveRate,
      edgeVsGeometryPp: edgePp,
    },
    qualifies70: domProb !== null && domProb >= 0.7 && n >= minN,
    backedOff,
  };
}

const DRIFT_CACHE_TTL_MS = 5 * 60_000;
const RADAR_CACHE_TTL_MS = 30_000;
const driftCache = new Map<string, { expiresAt: number; value: DriftScorecard | null }>();
const radarCache = new Map<string, { expiresAt: number; value: MtfRadarRow[] }>();

/**
 * Rolling live drift scorecard (leave-one-out audit over the last `trackN`
 * qualifying >=70% calls for this `(symbol, tf)`). Cached for 5 minutes.
 */
async function computeDriftScorecard(
  store: Store,
  symbol: string,
  tf: CandleScienceTf,
  trackN: number,
  minCellN: number,
): Promise<DriftScorecard | null> {
  const cacheKey = `${symbol}:${tf}:${trackN}:${minCellN}`;
  const hit = driftCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) return hit.value;

  const rows = await store.all(`
    WITH base AS (
      SELECT
        bar_ts,
        coalesce(slot_et, '18:00') AS slot_et,
        open_pos_bucket,
        CASE WHEN c3c_gt_c2h THEN 1 ELSE 0 END AS is_up,
        CASE WHEN NOT c3c_gt_c2l THEN 1 ELSE 0 END AS is_dn
      FROM cs_candles
      WHERE symbol = ${sqlStr(symbol)}
        AND tf = ${sqlStr(tf)}
        AND complete = TRUE
        AND roll_safe = TRUE
        AND open_pos_bucket IS NOT NULL
    ),
    cell_totals AS (
      SELECT
        slot_et,
        open_pos_bucket,
        count(*)::INT AS cell_n,
        sum(is_up)::INT AS cell_up,
        sum(is_dn)::INT AS cell_dn
      FROM base
      GROUP BY slot_et, open_pos_bucket
    )
    SELECT
      b.is_up,
      b.is_dn,
      (t.cell_n - 1) AS loo_n,
      (t.cell_up - b.is_up) AS loo_up,
      (t.cell_dn - b.is_dn) AS loo_dn
    FROM base b
    JOIN cell_totals t
      ON t.slot_et = b.slot_et AND t.open_pos_bucket = b.open_pos_bucket
    WHERE (t.cell_n - 1) >= ${Math.max(5, minCellN)}
    ORDER BY b.bar_ts DESC
    LIMIT ${Math.max(trackN * 4, 400)}
  `);

  let calls = 0;
  let resolved = 0;
  let actualWins = 0;
  let sumClaimedWin = 0;
  let sumClaimedRes = 0;

  for (const r of rows) {
    if (calls >= trackN) break;
    const looN = asNum(r.loo_n) ?? 0;
    const looUp = asNum(r.loo_up) ?? 0;
    const looDn = asNum(r.loo_dn) ?? 0;
    const looRes = looUp + looDn;
    if (looN <= 0 || looRes <= 0) continue;
    const pUp = looUp / looRes;
    const pDn = looDn / looRes;
    const domProb = Math.max(pUp, pDn);
    if (domProb < 0.7) continue;

    const callDir = pUp >= pDn ? "UP" : "DOWN";
    const isUp = (asNum(r.is_up) ?? 0) === 1;
    const isDn = (asNum(r.is_dn) ?? 0) === 1;
    const isRes = isUp || isDn;

    calls++;
    sumClaimedRes += looRes / looN;
    if (isRes) {
      resolved++;
      sumClaimedWin += domProb;
      if ((callDir === "UP" && isUp) || (callDir === "DOWN" && isDn)) {
        actualWins++;
      }
    }
  }

  if (calls === 0) {
    driftCache.set(cacheKey, { expiresAt: Date.now() + DRIFT_CACHE_TTL_MS, value: null });
    return null;
  }
  const claimedWin = resolved > 0 ? sumClaimedWin / resolved : null;
  const actualWin = resolved > 0 ? actualWins / resolved : null;
  const result: DriftScorecard = {
    calls,
    resolved,
    unresolved: calls - resolved,
    claimedWinRate: claimedWin !== null ? round(claimedWin, 4) : null,
    actualWinRate: actualWin !== null ? round(actualWin, 4) : null,
    driftPp:
      claimedWin !== null && actualWin !== null
        ? round((actualWin - claimedWin) * 100, 2)
        : null,
    claimedResolveRate: round(sumClaimedRes / calls, 4),
    actualResolveRate: round(resolved / calls, 4),
  };
  driftCache.set(cacheKey, { expiresAt: Date.now() + DRIFT_CACHE_TTL_MS, value: result });
  return result;
}

async function computeMtfRadar(
  store: Store,
  symbol: string,
  minN: number,
): Promise<MtfRadarRow[]> {
  const cacheKey = `${symbol}:${minN}`;
  const hit = radarCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) return hit.value;

  const out: MtfRadarRow[] = [];
  for (const tf of ALL_PROJECTION_TFS) {
    const latest = await store.one(`
      SELECT slot_et, open_pos, open_pos_bucket, c2_h, c2_l, c3_o
      FROM cs_candles
      WHERE symbol = ${sqlStr(symbol)} AND tf = ${sqlStr(tf)}
      ORDER BY bar_ts DESC
      LIMIT 1
    `);
    if (!latest) continue;
    const slotEt = asStr(latest.slot_et) ?? "18:00";
    const c2H = asNum(latest.c2_h);
    const c2L = asNum(latest.c2_l);
    const c3O = asNum(latest.c3_o);
    const openPos =
      asNum(latest.open_pos) ??
      (c2H !== null && c2L !== null && c3O !== null && c2H > c2L
        ? (c3O - c2L) / (c2H - c2L)
        : null);
    const bucket = computeOpenPosBucket(openPos);
    if (bucket === null) {
      out.push({
        tf,
        slotEt,
        openPos: null,
        bucketLabel: null,
        condDirection: "NEUTRAL",
        condProb: null,
        resolveRate: null,
        edgeVsGeometryPp: null,
        n: 0,
        qualifies70: false,
      });
      continue;
    }

    const slotFilter = tf === "1d" ? "" : `AND slot_et = ${sqlStr(slotEt)}`;
    const agg = await store.one(`
      SELECT
        count(*)::INT AS n,
        coalesce(sum(CASE WHEN c3c_gt_c2h THEN 1 ELSE 0 END), 0)::INT AS k_up,
        coalesce(sum(CASE WHEN NOT c3c_gt_c2l THEN 1 ELSE 0 END), 0)::INT AS k_dn,
        median(CASE WHEN c2_h > c2_l THEN (c3_h - c3_l) / (c2_h - c2_l) END) AS med_ratio
      FROM cs_candles
      WHERE symbol = ${sqlStr(symbol)}
        AND tf = ${sqlStr(tf)}
        AND complete = TRUE
        AND roll_safe = TRUE
        ${slotFilter}
        AND open_pos_bucket = ${bucket}
    `);

    const n = asNum(agg?.n) ?? 0;
    const kUp = asNum(agg?.k_up) ?? 0;
    const kDn = asNum(agg?.k_dn) ?? 0;
    const kRes = kUp + kDn;
    const resRate = n > 0 ? round(kRes / n, 4) : null;
    const pUp = kRes > 0 ? kUp / kRes : null;
    const pDn = kRes > 0 ? kDn / kRes : null;
    const condDirection: "UP" | "DOWN" | "NEUTRAL" =
      pUp === null || pDn === null
        ? "NEUTRAL"
        : pUp > pDn
          ? "UP"
          : pDn > pUp
            ? "DOWN"
            : "NEUTRAL";
    const condProb = pUp !== null && pDn !== null ? round(Math.max(pUp, pDn), 4) : null;
    const geom = computeGeometryBaseline(openPos, asNum(agg?.med_ratio));
    const edgePp =
      pUp !== null && geom.geomCondAboveRate !== null
        ? round((pUp - geom.geomCondAboveRate) * 100, 2)
        : null;

    out.push({
      tf,
      slotEt: tf === "1d" ? "18:00" : slotEt,
      openPos: openPos !== null ? round(openPos, 4) : null,
      bucketLabel: openPosBucketLabel(bucket),
      condDirection,
      condProb,
      resolveRate: resRate,
      edgeVsGeometryPp: edgePp,
      n,
      qualifies70: condProb !== null && condProb >= 0.7 && n >= minN,
    });
  }
  radarCache.set(cacheKey, { expiresAt: Date.now() + RADAR_CACHE_TTL_MS, value: out });
  return out;
}

export async function runCandleProjection(
  store: Store,
  config: EdgeStatsConfig,
  req: CandleProjectionRequest,
): Promise<CandleProjectionResult> {
  await ensureDailyTables(store);
  const symCfg = findSymbol(config, req.symbol);
  const defaultKey = defaultSessionKey(symCfg);
  const tf: CandleScienceTf = req.tf ?? "15m";
  const mode: ProjectionMode = req.mode ?? "standard";
  const minN = Math.max(1, req.minN ?? config.minN.warn ?? 30);

  // 1. Resolve latest bar context (slot, open, prev H/L, prev bull) when omitted
  const latestRow = await store.one(`
    SELECT slot_et, c2_h, c2_l, c2_dir, c3_o, dow
    FROM cs_candles
    WHERE symbol = ${sqlStr(symCfg.symbol)} AND tf = ${sqlStr(tf)}
    ORDER BY bar_ts DESC
    LIMIT 1
  `);

  const slotEt = tf === "1d" ? null : (req.slot ?? asStr(latestRow?.slot_et) ?? null);
  const openPrice = req.open ?? asNum(latestRow?.c3_o);
  const prevHigh = req.prevHigh ?? asNum(latestRow?.c2_h);
  const prevLow = req.prevLow ?? asNum(latestRow?.c2_l);
  const prevBull =
    req.prevBull !== undefined
      ? req.prevBull
      : latestRow?.c2_dir
        ? asStr(latestRow.c2_dir) === "bull"
        : null;

  const { activeMask, expectedMask } = buildBitMasks(req.dims);
  const condUsed: string[] = [];
  const condDropped: string[] = [];

  const halfLifeSessions =
    req.halfLifeSessions !== undefined && Number.isFinite(req.halfLifeSessions)
      ? Math.max(0, req.halfLifeSessions)
      : 0;
  const useVolScale = req.volScale !== false;
  const macroFilter: MacroFilterMode = req.macroFilter ?? "off";

  const fetchRows = async (
    useDims: boolean,
    useSizeRegime: boolean,
    useMacro: boolean,
  ): Promise<RawCsRow[]> => {
    const conds: string[] = [
      `cs.symbol = ${sqlStr(symCfg.symbol)}`,
      `cs.tf = ${sqlStr(tf)}`,
      "cs.complete = TRUE",
      "cs.roll_safe = TRUE",
    ];
    if (tf === "1d") {
      conds.push(`cs.trade_date < DATE ${sqlStr(currentGlobexTradeDateIso())}`);
    } else {
      const tfMs = CANDLE_SCIENCE_TF_MS[tf];
      conds.push(`cs.bar_ts + ${tfMs} <= ${Date.now()}`);
      if (slotEt) conds.push(`cs.slot_et = ${sqlStr(slotEt)}`);
    }
    if (req.dow !== undefined) conds.push(`cs.dow = ${Math.floor(req.dow)}`);
    if (useDims && activeMask !== 0) {
      conds.push(`(cs.sig_mask & ${activeMask}) = ${expectedMask}`);
    }
    if (req.since) conds.push(`cs.trade_date >= ${sqlDate(req.since)}`);
    if (req.until) conds.push(`cs.trade_date <= ${sqlDate(req.until)}`);
    const dslParts: string[] = [];
    if (req.whereDsl && req.whereDsl.trim().length > 0) {
      dslParts.push(`(${req.whereDsl.trim()})`);
    }
    if (useMacro && macroFilter === "clean") {
      dslParts.push("(NOT eventDay('FOMC') AND NOT eventDay('CPI') AND NOT eventDay('NFP'))");
    } else if (useMacro && macroFilter === "event_only") {
      dslParts.push("(eventDay('FOMC') OR eventDay('CPI') OR eventDay('NFP'))");
    }
    if (dslParts.length > 0) {
      const expr = parseConditionDsl(dslParts.join(" AND "));
      const compiledSql = compileConditionExpr(expr, compileCtxFor(symCfg));
      conds.push(`(${compiledSql})`);
    }

    const fromClause = `
      FROM cs_candles cs
      LEFT JOIN daily_context d ON d.symbol = cs.symbol AND d.trade_date = cs.trade_date
      LEFT JOIN session_features f ON f.symbol = cs.symbol AND f.trade_date = cs.trade_date AND f.session_key = ${sqlStr(defaultKey)}
    `;

    const raw = await store.all(`
      SELECT
        cs.bar_ts,
        coalesce(cs.slot_et, '18:00') AS slot_et,
        cs.c2_h, cs.c2_l, cs.c2_dir,
        cs.c3_o, cs.c3_h, cs.c3_l, cs.c3_c,
        cs.c3_bull, cs.c3h_gt_c2h, cs.c3l_lt_c2l, cs.c3c_gt_c2h, cs.c3c_gt_c2l,
        cs.mfe_long_c3o_bps, cs.mfe_short_c3o_bps,
        cs.open_pos, cs.open_pos_bucket, cs.first_extreme
      ${fromClause}
      WHERE ${conds.join(" AND ")}
      ORDER BY cs.bar_ts ASC
    `);

    const mapped: RawCsRow[] = raw.map((r) => {
      const c2H = asNum(r.c2_h) ?? 0;
      const c2L = asNum(r.c2_l) ?? 0;
      const c3O = asNum(r.c3_o) ?? 0;
      const op =
        asNum(r.open_pos) ?? (c2H > c2L ? (c3O - c2L) / (c2H - c2L) : null);
      const opB =
        asNum(r.open_pos_bucket) !== null
          ? Math.floor(asNum(r.open_pos_bucket)!)
          : computeOpenPosBucket(op);
      return {
        barTs: asNum(r.bar_ts) ?? 0,
        slotEt: asStr(r.slot_et) ?? "18:00",
        c2H,
        c2L,
        c2Dir: asStr(r.c2_dir) ?? "bull",
        c3O,
        c3H: asNum(r.c3_h) ?? 0,
        c3L: asNum(r.c3_l) ?? 0,
        c3C: asNum(r.c3_c) ?? 0,
        c3Bull: Boolean(r.c3_bull),
        c3hGtC2h: Boolean(r.c3h_gt_c2h),
        c3lLtC2l: Boolean(r.c3l_lt_c2l),
        c3cGtC2h: Boolean(r.c3c_gt_c2h),
        c3cGtC2l: Boolean(r.c3c_gt_c2l),
        mfeLongBps: asNum(r.mfe_long_c3o_bps) ?? 0,
        mfeShortBps: asNum(r.mfe_short_c3o_bps) ?? 0,
        openPos: op,
        openPosBucket: opB,
        firstExtreme: asStr(r.first_extreme),
      };
    });

    if (!useSizeRegime || !req.c2SizeRegime || mapped.length === 0) return mapped;
    const c2RangesBps = mapped
      .map((r) => (r.c3O > 0 ? ((r.c2H - r.c2L) / r.c3O) * 10_000 : 0))
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const medC2 = sortedQuantile(c2RangesBps, 0.5) ?? 0;
    if (medC2 <= 0) return mapped;
    return mapped.filter((r) => {
      const ratio = r.c3O > 0 ? (((r.c2H - r.c2L) / r.c3O) * 10_000) / medC2 : 1;
      if (req.c2SizeRegime === "small") return ratio < 0.75;
      if (req.c2SizeRegime === "large") return ratio > 1.33;
      return ratio >= 0.75 && ratio <= 1.33;
    });
  };

  // 2. Hierarchical backoff when optional conditioners drop N below minN
  const hasMacro = macroFilter !== "off";
  let rows = await fetchRows(activeMask !== 0, Boolean(req.c2SizeRegime), hasMacro);
  if (req.c2SizeRegime && rows.length < minN) {
    condDropped.push(`c2SizeRegime:${req.c2SizeRegime}`);
    rows = await fetchRows(activeMask !== 0, false, hasMacro);
  } else if (req.c2SizeRegime) {
    condUsed.push(`c2SizeRegime:${req.c2SizeRegime}`);
  }
  if (hasMacro && rows.length < minN) {
    condDropped.push(`macro:${macroFilter}`);
    rows = await fetchRows(activeMask !== 0, false, false);
  } else if (hasMacro) {
    condUsed.push(`macro:${macroFilter}`);
  }
  if (activeMask !== 0 && rows.length < minN) {
    condDropped.push("dims");
    rows = await fetchRows(false, false, false);
  } else if (activeMask !== 0) {
    condUsed.push("dims");
  }
  if (slotEt) condUsed.unshift(`slot:${slotEt}`);
  if (req.dow !== undefined) condUsed.push(`dow:${req.dow}`);

  const n = rows.length;
  const guards = applyGuards(n, config.minN);

  let bullCount = 0;
  let bearCount = 0;
  let dojiCount = 0;
  const chronoRangesBps: number[] = [];
  const weights: number[] = new Array(n);
  const uWeighted: WeightedVal[] = [];
  const dWeighted: WeightedVal[] = [];
  const uSorted: number[] = [];
  const dSorted: number[] = [];
  const afterBullRows: RawCsRow[] = [];
  const afterBearRows: RawCsRow[] = [];
  let firstH = 0;
  let firstL = 0;

  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    const w = recencyWeight(i, n, halfLifeSessions);
    weights[i] = w;
    if (r.c3C > r.c3O) bullCount++;
    else if (r.c3C < r.c3O) bearCount++;
    else dojiCount++;

    if (r.c3O > 0) chronoRangesBps.push(((r.c3H - r.c3L) / r.c3O) * 10_000);
    if (Number.isFinite(r.mfeLongBps)) {
      const u = Math.max(0, r.mfeLongBps);
      uSorted.push(u);
      uWeighted.push({ v: u, w });
    }
    if (Number.isFinite(r.mfeShortBps)) {
      const d = Math.max(0, r.mfeShortBps);
      dSorted.push(d);
      dWeighted.push({ v: d, w });
    }
    if (r.c2Dir === "bull") afterBullRows.push(r);
    else afterBearRows.push(r);

    if (r.firstExtreme === "H") firstH++;
    else if (r.firstExtreme === "L") firstL++;
  }

  const rangesSorted = [...chronoRangesBps].sort((a, b) => a - b);
  const recent20 = chronoRangesBps.slice(-20).sort((a, b) => a - b);
  uSorted.sort((a, b) => a - b);
  dSorted.sort((a, b) => a - b);

  const slotAvgRangeBps =
    rangesSorted.length > 0
      ? round(rangesSorted.reduce((a, b) => a + b, 0) / rangesSorted.length, 2)
      : null;
  const slotMedianRangeBps =
    rangesSorted.length > 0 ? round(sortedQuantile(rangesSorted, 0.5) ?? 0, 2) : null;
  const recentSlotMedianRangeBps =
    recent20.length >= 5 ? round(sortedQuantile(recent20, 0.5) ?? 0, 2) : null;

  const rawVolRatio =
    useVolScale &&
    slotMedianRangeBps !== null &&
    slotMedianRangeBps > 0 &&
    recentSlotMedianRangeBps !== null &&
    recentSlotMedianRangeBps > 0
      ? recentSlotMedianRangeBps / slotMedianRangeBps
      : 1;
  const volScaleFactor = round(Math.max(0.5, Math.min(2.5, rawVolRatio)), 3);

  // 3. Wick Science Layer (recency-weighted + vol-scaled + time-decay live survival)
  const wickBelow = computeWickZoneSide(rows, weights, "below", openPrice, volScaleFactor);
  const wickAbove = computeWickZoneSide(rows, weights, "above", openPrice, volScaleFactor);
  const extUp = buildSurvivalBands(
    uWeighted,
    openPrice,
    slotMedianRangeBps,
    volScaleFactor,
    1,
    mode,
  );
  const extDn = buildSurvivalBands(
    dWeighted,
    openPrice,
    slotMedianRangeBps,
    volScaleFactor,
    -1,
    mode,
  );
  const liveSurvival = computeLiveSurvival(
    uSorted,
    dSorted,
    extUp.bands,
    extDn.bands,
    openPrice,
    volScaleFactor,
    req.liveHigh,
    req.liveLow,
    req.elapsedFrac,
  );

  const feN = firstH + firstL;
  const feW = feN > 0 ? wilson(firstH, feN) : null;

  // 4. Range Probability Layer
  const openPos =
    openPrice !== null && prevHigh !== null && prevLow !== null && prevHigh > prevLow
      ? (openPrice - prevLow) / (prevHigh - prevLow)
      : null;
  const rangeProbability = computeRangeProbability(rows, openPos, minN);

  // 4b. Candle Science C2 -> C3 Close Bias & Cross-Check against Range Probability
  // Empirical OOS study (2023-2026): 4h/1d C2->C3 bias is predictive at >=54%/<=46%;
  // intraday 15m-3h needs a stricter >=57%/<=43% bar to avoid 50/50 noise.
  const csPool =
    prevBull === true
      ? afterBullRows
      : prevBull === false
        ? afterBearRows
        : rows;
  const useC2Pool = prevBull !== null && csPool.length >= Math.min(minN, 25);
  const csRows = useC2Pool ? csPool : rows;
  const csN = csRows.length;
  const csBullK = csRows.reduce((acc, r) => acc + (r.c3C > r.c3O ? 1 : 0), 0);
  const csBullRate = csN > 0 ? round(csBullK / csN, 4) : null;
  const isHigherTf = tf === "4h" || tf === "1d";
  const csThresh = isHigherTf ? 0.54 : 0.57;
  const csMinN = isHigherTf ? 30 : 50;
  const csDir: "UP" | "DOWN" | "NEUTRAL" =
    csBullRate === null || csN < csMinN
      ? "NEUTRAL"
      : csBullRate >= csThresh
        ? "UP"
        : csBullRate <= 1 - csThresh
          ? "DOWN"
          : "NEUTRAL";
  const rpDomProb =
    rangeProbability.condDirection === "UP"
      ? rangeProbability.condAboveRate
      : rangeProbability.condDirection === "DOWN"
        ? rangeProbability.condBelowRate
        : null;
  const rpActive =
    rangeProbability.condDirection !== "NEUTRAL" && rpDomProb !== null && rpDomProb >= 0.58;
  const csStatus: CandleScienceBias["status"] =
    csDir === "NEUTRAL"
      ? "neutral"
      : !rpActive
        ? "cs_only"
        : csDir === rangeProbability.condDirection
          ? "confirmed"
          : "conflict";
  const csBias: CandleScienceBias = {
    dir: csDir,
    bullRate: csBullRate,
    n: csN,
    c2Conditioned: useC2Pool,
    status: csStatus,
  };

  // 5. Optional Drift Scorecard & MTF Radar
  const driftScorecard =
    req.includeDrift !== false
      ? await computeDriftScorecard(store, symCfg.symbol, tf, req.trackN ?? 100, Math.min(minN, 15))
      : null;
  const mtfRadar =
    req.includeRadar !== false
      ? await computeMtfRadar(store, symCfg.symbol, minN)
      : null;

  return {
    meta: {
      symbol: symCfg.symbol,
      tf,
      slotEt,
      dow: req.dow ?? null,
      mode,
      openPrice,
      prevHigh,
      prevLow,
      prevBull,
      n,
      bullCount,
      bearCount,
      dojiCount,
      slotAvgRangeBps,
      slotAvgRangePts: bpsToPts(
        slotAvgRangeBps !== null ? slotAvgRangeBps * volScaleFactor : null,
        openPrice,
      ),
      slotMedianRangeBps,
      recentSlotMedianRangeBps,
      volScaleFactor,
      halfLifeSessions,
      guards,
      condUsed,
      condDropped,
      disclaimer: DISCLAIMER,
    },
    wickScience: {
      wickZones: {
        below: wickBelow,
        above: wickAbove,
      },
      extensionZones: {
        up: extUp.bands,
        down: extDn.bands,
        meanUp: extUp.mean,
        meanDown: extDn.mean,
      },
      liveSurvival,
      prevSweep: {
        afterBull: computeSweepBranch(afterBullRows),
        afterBear: computeSweepBranch(afterBearRows),
        activeCondition: prevBull === true ? "bull" : prevBull === false ? "bear" : null,
        thisCandleSoFar: {
          tookHigh:
            req.liveHigh !== undefined && prevHigh !== null ? req.liveHigh > prevHigh : null,
          tookLow:
            req.liveLow !== undefined && prevLow !== null ? req.liveLow < prevLow : null,
        },
      },
      firstExtreme: {
        n: feN,
        highFirstRate: feW ? round(feW.estimate, 4) : null,
        highFirstCi95: feW ? [round(feW.lo, 4), round(feW.hi, 4)] : null,
        lowFirstRate: feW ? round(1 - feW.estimate, 4) : null,
      },
    },
    rangeProbability,
    csBias,
    driftScorecard,
    mtfRadar,
  };
}
