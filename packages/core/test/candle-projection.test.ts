/*
  Unit & end-to-end integration tests for the Unified Candle Projection Engine
  (Wick Science + Range Probability + Candle Science over 15m/30m/1h/2h/3h/4h/1d).
*/
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_PROJECTION_TFS,
  Store,
  computeGeometryBaseline,
  configSchema,
  normalCdf,
  openPosBucketLabel,
  runCandleProjection,
  runMtfCandleProjection,
  syncSymbols,
  type EdgeStatsConfig,
} from "../src/index";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function etMs(isoDate: string, hh: number, mm: number): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return DateTime.fromObject(
    { year: y, month: m, day: d, hour: hh, minute: mm },
    { zone: "America/New_York" },
  ).toMillis();
}

describe("Unified Candle Projection Engine (Wick Science + Range Probability + Candle Science)", () => {
  it("computes symmetric random-walk geometry baseline accurately", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 5);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 3);

    const mid = computeGeometryBaseline(0.5, 1.0);
    expect(mid.geomCondAboveRate).toBeCloseTo(0.5, 4);

    // Opening at 0.85 of prior range is much closer to prev high than prev low -> >70% pure geometry
    const highOpen = computeGeometryBaseline(0.85, 1.0);
    expect(highOpen.geomCondAboveRate!).toBeGreaterThan(0.65);
    expect(highOpen.geomCondAboveRate!).toBeLessThan(0.85);

    const lowOpen = computeGeometryBaseline(0.15, 1.0);
    expect(lowOpen.geomCondAboveRate!).toBeCloseTo(1 - highOpen.geomCondAboveRate!, 3);

    expect(openPosBucketLabel(0)).toBe("< 0.0");
    expect(openPosBucketLabel(9)).toBe("0.8 - 0.9");
    expect(openPosBucketLabel(11)).toBe(">= 1.0");
  });

  describe("End-to-end derivation (15m/30m/1h/2h/3h/4h/1d) and projection query", () => {
    let tmpDir: string;
    let store: Store;
    let config: EdgeStatsConfig;

    beforeAll(async () => {
      tmpDir = mkdtempSync(join(tmpdir(), "edge-stats-proj-"));
      mkdirSync(join(tmpDir, "calendar"), { recursive: true });
      mkdirSync(join(tmpDir, "events"), { recursive: true });
      copyFileSync(join(repoRoot, "data", "holidays", "cme.json"), join(tmpDir, "calendar", "cme.json"));
      copyFileSync(join(repoRoot, "data", "holidays", "nyse.json"), join(tmpDir, "calendar", "nyse.json"));

      // Build 12 deterministic Globex days with 1m bars across 09:00-16:00 ET so all TFs
      // (15m, 30m, 1h, 2h, 3h, 4h, 1d) have rich completed triplets + first_extreme order.
      const csvPath = join(tmpDir, "nq-proj-1m.csv");
      const lines = ["ts,open,high,low,close,volume,contract"];

      const dates = [
        "2025-01-06", "2025-01-07", "2025-01-08", "2025-01-09", "2025-01-10",
        "2025-01-13", "2025-01-14", "2025-01-15", "2025-01-16", "2025-01-17",
        "2025-01-21", "2025-01-22",
      ];

      for (let dIdx = 0; dIdx < dates.length; dIdx++) {
        const cal = dates[dIdx]!;
        const base = 20000 + dIdx * 40;
        const bullDay = dIdx % 3 !== 2; // 8 bull, 4 bear

        // Generate 3 bars per 15m block from 09:00 to 15:45 ET
        for (let h = 9; h <= 15; h++) {
          for (let q = 0; q < 4; q++) {
            const m0 = q * 15;
            const slotBase = base + (h - 9) * 15 + q * 3;
            if (bullDay) {
              // Low printed first at :01, high printed later at :10 -> first_extreme = 'L'
              lines.push(`${etMs(cal, h, m0)},${slotBase},${slotBase + 4},${slotBase - 2},${slotBase + 1},100,NQH5`);
              lines.push(`${etMs(cal, h, m0 + 1)},${slotBase + 1},${slotBase + 3},${slotBase - 12 - (dIdx % 5)},${slotBase - 5},120,NQH5`);
              lines.push(`${etMs(cal, h, m0 + 10)},${slotBase - 5},${slotBase + 22 + (dIdx % 7) * 2},${slotBase - 4},${slotBase + 16},150,NQH5`);
            } else {
              // High printed first at :01, low printed later at :10 -> first_extreme = 'H'
              lines.push(`${etMs(cal, h, m0)},${slotBase},${slotBase + 2},${slotBase - 4},${slotBase - 1},100,NQH5`);
              lines.push(`${etMs(cal, h, m0 + 1)},${slotBase - 1},${slotBase + 11 + (dIdx % 4)},${slotBase - 2},${slotBase + 4},120,NQH5`);
              lines.push(`${etMs(cal, h, m0 + 10)},${slotBase + 4},${slotBase + 5},${slotBase - 25 - (dIdx % 6) * 2},${slotBase - 18},150,NQH5`);
            }
          }
        }
      }

      writeFileSync(csvPath, lines.join("\n"));

      config = configSchema.parse({
        dataDir: tmpDir,
        minN: { warn: 3, refuse: 1 },
        symbols: [
          {
            symbol: "PROJ_NQ",
            adapter: "csv",
            assetClass: "future",
            defaultSession: "rth",
            tf: "1m",
            orWindows: [5, 15, 30],
            ibWindow: 60,
            adapterOptions: {
              path: csvPath,
              tsUnit: "ms",
              mapping: {
                ts: "ts",
                open: "open",
                high: "high",
                low: "low",
                close: "close",
                volume: "volume",
                contract: "contract",
              },
            },
          },
        ],
      });

      store = await Store.open(tmpDir);
      await syncSymbols(store, config, { derive: true, full: true });
    }, 30_000);

    afterAll(async () => {
      if (store) await store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it("derives cs_candles for all 7 timeframes including 30m, 2h, 3h with slot_et & first_extreme", async () => {
      const counts = await store.all(`
        SELECT tf, count(*)::INT AS n, count(slot_et)::INT AS with_slot, count(first_extreme)::INT AS with_fe
        FROM cs_candles
        WHERE symbol = 'PROJ_NQ'
        GROUP BY tf
      `);
      const byTf = new Map(counts.map((r) => [String(r.tf), r]));
      for (const tf of ALL_PROJECTION_TFS) {
        const row = byTf.get(tf);
        expect(row, `missing cs_candles for tf=${tf}`).toBeDefined();
        expect(Number(row!.n)).toBeGreaterThan(0);
        expect(Number(row!.with_slot)).toBe(Number(row!.n));
      }
      // Intraday 3h & 15m must have first_extreme populated from 1m bars
      expect(Number(byTf.get("3h")!.with_fe)).toBeGreaterThan(0);
      expect(Number(byTf.get("15m")!.with_fe)).toBeGreaterThan(0);

      // 3h 15:00 slot must be flagged truncated = TRUE
      const trunc = await store.all(`
        SELECT slot_et, truncated FROM cs_candles
        WHERE symbol = 'PROJ_NQ' AND tf = '3h' AND slot_et = '15:00'
        LIMIT 1
      `);
      expect(trunc.length).toBe(1);
      expect(Boolean(trunc[0]!.truncated)).toBe(true);
    });

    it("returns unified Wick Science + Range Probability + live survival + MTF radar", async () => {
      const res = await runCandleProjection(store, config, {
        symbol: "PROJ_NQ",
        tf: "15m",
        slot: "09:30",
        open: 20500,
        prevHigh: 20510,
        prevLow: 20460,
        prevBull: true,
        liveHigh: 20512,
        liveLow: 20494,
        mode: "standard",
        minN: 3,
      });

      expect(res.meta.symbol).toBe("PROJ_NQ");
      expect(res.meta.tf).toBe("15m");
      expect(res.meta.slotEt).toBe("09:30");
      expect(res.meta.n).toBe(12);
      expect(res.meta.bullCount).toBe(8);
      expect(res.meta.bearCount).toBe(4);

      // Wick zones (below = bull lower wicks, above = bear upper wicks)
      expect(res.wickScience.wickZones.below.n).toBe(8);
      expect(res.wickScience.wickZones.below.fromBps!).toBeGreaterThan(0);
      expect(res.wickScience.wickZones.below.toBps!).toBeGreaterThanOrEqual(
        res.wickScience.wickZones.below.fromBps!,
      );
      expect(res.wickScience.wickZones.below.causalReversalRate).not.toBeNull();
      expect(res.wickScience.wickZones.below.causalReversalCi95).not.toBeNull();
      expect(Number.isFinite(res.wickScience.wickZones.below.causalReversalCi95![0])).toBe(true);
      expect(Number.isFinite(res.wickScience.wickZones.below.causalReversalCi95![1])).toBe(true);
      expect(res.wickScience.wickZones.below.causalReversalCi95![0]).toBeGreaterThanOrEqual(0);
      expect(res.wickScience.wickZones.below.causalReversalCi95![1]).toBeLessThanOrEqual(1);

      // Extension zones: 7 survival levels (75/70/50/30/25/10/5% — includes 30/50/70 MFE) + mean marker
      expect(res.wickScience.extensionZones.up.length).toBe(7);
      expect(res.csBias).toBeDefined();
      expect(res.wickScience.wickZones.below.medPrice).not.toBeNull();
      expect(res.wickScience.extensionZones.meanUp).not.toBeNull();
      expect(res.wickScience.extensionZones.meanUp!.empiricalSurvival).toBeGreaterThan(0);
      expect(res.wickScience.extensionZones.meanUp!.empiricalSurvival).toBeLessThanOrEqual(1);

      // Live conditional survival
      expect(res.wickScience.liveSurvival).not.toBeNull();
      expect(res.wickScience.liveSurvival!.uNowPts).toBe(12);
      expect(res.wickScience.liveSurvival!.dNowPts).toBe(6);

      // Prev sweep live status
      expect(res.wickScience.prevSweep.activeCondition).toBe("bull");
      expect(res.wickScience.prevSweep.thisCandleSoFar.tookHigh).toBe(true);
      expect(res.wickScience.prevSweep.thisCandleSoFar.tookLow).toBe(false);

      // First extreme: 8 bull days printed L first, 4 bear days printed H first
      expect(res.wickScience.firstExtreme.n).toBe(12);
      expect(res.wickScience.firstExtreme.lowFirstRate!).toBeCloseTo(8 / 12, 2);

      // Range Probability layer (openPos = (20500 - 20460) / (20510 - 20460) = 0.80 -> bucket 9)
      expect(res.rangeProbability.openPos).toBeCloseTo(0.8, 3);
      expect(res.rangeProbability.openPosBucket).toBe(9);
      expect(res.rangeProbability.bucketLabel).toBe("0.8 - 0.9");
      expect(res.rangeProbability.geometryBaseline.geomCondAboveRate).not.toBeNull();

      // Unconditional split sums to ~1.0 when n > 0
      if (res.rangeProbability.n > 0) {
        const u = res.rangeProbability.unconditional;
        expect((u.abovePrevHigh ?? 0) + (u.belowPrevLow ?? 0) + (u.insideNoResult ?? 0)).toBeCloseTo(1, 2);
      }

      // Parallel MTF radar includes 3h, 4h, 1h, 15m, 1d
      expect(res.mtfRadar).not.toBeNull();
      const radarTfs = res.mtfRadar!.map((r) => r.tf);
      expect(radarTfs).toContain("15m");
      expect(radarTfs).toContain("3h");
      expect(radarTfs).toContain("4h");
      expect(radarTfs).toContain("1d");
    });

    it("supports 3h timeframe projection and hierarchical backoff on thin conditioners", async () => {
      const res = await runCandleProjection(store, config, {
        symbol: "PROJ_NQ",
        tf: "3h",
        slot: "09:00",
        dims: { c1_bull: false, c2_bull: false, c3o_gt_c2h: true },
        c2SizeRegime: "large",
        minN: 5,
        includeRadar: false,
        includeDrift: false,
      });
      expect(res.meta.tf).toBe("3h");
      expect(res.meta.n).toBeGreaterThan(0);
      expect(res.meta.condDropped.length).toBeGreaterThan(0);
    });

    it("applies recency weighting, vol scaling, and time-decay live conditional survival", async () => {
      const early = await runCandleProjection(store, config, {
        symbol: "PROJ_NQ",
        tf: "15m",
        slot: "09:30",
        open: 20500,
        liveHigh: 20505,
        elapsedFrac: 0.1,
        halfLifeSessions: 6,
        volScale: true,
        macroFilter: "clean",
        minN: 3,
        includeRadar: false,
        includeDrift: false,
      });
      const late = await runCandleProjection(store, config, {
        symbol: "PROJ_NQ",
        tf: "15m",
        slot: "09:30",
        open: 20500,
        liveHigh: 20505,
        elapsedFrac: 0.9,
        halfLifeSessions: 6,
        volScale: true,
        macroFilter: "clean",
        minN: 3,
        includeRadar: false,
        includeDrift: false,
      });

      expect(early.meta.halfLifeSessions).toBe(6);
      expect(early.meta.volScaleFactor).toBeGreaterThanOrEqual(0.5);
      expect(early.meta.volScaleFactor).toBeLessThanOrEqual(2.5);
      expect(early.wickScience.liveSurvival?.elapsedFrac).toBeCloseTo(0.1, 2);
      expect(late.wickScience.liveSurvival?.elapsedFrac).toBeCloseTo(0.9, 2);

      const earlyT = early.wickScience.liveSurvival?.nextTargetsUp[0];
      const lateT = late.wickScience.liveSurvival?.nextTargetsUp[0];
      expect(earlyT).toBeDefined();
      expect(lateT).toBeDefined();
      expect(lateT!.timeAdjCondProb!).toBeLessThanOrEqual(earlyT!.timeAdjCondProb!);
    });

    it("returns authoritative MTF HTF columns with valid OHLC & live-envelop invariants", async () => {
      const mtf = await runMtfCandleProjection(store, config, {
        symbol: "PROJ_NQ",
        tfs: ["1h", "4h", "1d"],
        halfLifeSessions: 6,
        volScale: true,
        minN: 3,
      });
      expect(mtf.symbol).toBe("PROJ_NQ");
      expect(mtf.columns.length).toBe(3);
      for (const col of mtf.columns) {
        expect(col.live.open).toBeGreaterThan(0);
        expect(col.live.high).toBeGreaterThanOrEqual(col.live.low);
        for (const scen of [col.projected.bull, col.projected.bear]) {
          if (!scen) continue;
          expect(scen.high).toBeGreaterThanOrEqual(Math.max(scen.open, scen.close, col.live.high));
          expect(scen.low).toBeLessThanOrEqual(Math.min(scen.open, scen.close, col.live.low));
        }
      }
    });
  });
});
