/*
  Tests for ADR-041 Slice 3:
  1. Expanding-window point-in-time LUT exporter (`exportStatsLut`) — non-leakage,
     min-N statistical honesty (< 10 refuse floor, < 30 warn floor, Wilson 95% CI),
     monthly auto-cutoffs, and ZSTD Parquet round-trip via DuckDB.
  2. Live Daily Profiler roll-date mask (`detectLiveProfilerContext` Gap G4 fix).
*/
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configSchema } from "../config";
import { detectLiveProfilerContext } from "../query/profilerSuite";
import { wilson } from "../stats/stats";
import { Store } from "../store/store";
import { sqlPath } from "../util/sql";
import { asBool, asInt, asNum, asStr } from "../util/values";
import { exportStatsLut } from "./exportLut";
import { featuresDdl } from "./schema";

const ADR_041_LUT_COLUMNS = [
  "as_of_date",
  "domain",
  "state_key",
  "outcome",
  "n_eligible",
  "n_success",
  "rate",
  "ci_lo",
  "ci_hi",
  "mfe_p30_bps",
  "mfe_p50_bps",
  "mfe_p70_bps",
  "mae_p30_bps",
  "mae_p50_bps",
  "mae_p70_bps",
  "low_sample",
];

function etMs(isoDate: string, hh: number, mm: number): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return DateTime.fromObject(
    { year: y, month: m, day: d, hour: hh, minute: mm },
    { zone: "America/New_York" },
  ).toMillis();
}

describe("ADR-041 Slice 3: exportStatsLut & live isRoll mask", () => {
  let tmpDir: string;
  let storeDir: string;
  let outDir: string;
  let store: Store;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "edge-stats-lut-"));
    storeDir = join(tmpDir, "store");
    outDir = join(tmpDir, "market");
    store = await Store.open(storeDir);

    await store.run(featuresDdl([5, 15, 30]));

    const values: string[] = [];
    let dayCounter = 0;
    const addRow = (
      tradeDate: string,
      dow: string,
      gapDir: string,
      gapBucket: string,
      gapFilled: boolean,
      gapReversed: boolean,
      green: boolean,
      mfeBps: number,
      maeBps: number,
      isRollDay = false,
    ) => {
      dayCounter += 1;
      const startTs = 1700000000000 + dayCounter * 86400000;
      const endTs = startTs + 3600000;
      values.push(
        `('NQ1', 'rth', DATE '${tradeDate}', 'NQ1|rth|${tradeDate}', ${startTs}, ${endTs}, FALSE, ${isRollDay ? "TRUE" : "FALSE"}, TRUE, 390, '${dow}', ${Number(tradeDate.slice(5, 7))}, ${Number(tradeDate.slice(0, 4))}, ${green ? "TRUE" : "FALSE"}, '${gapDir}', '${gapBucket}', ${gapFilled ? "TRUE" : "FALSE"}, ${gapReversed ? "TRUE" : "FALSE"}, ${mfeBps}, ${maeBps})`,
      );
    };

    // 2024-06: 12 up gaps (9 filled), 5 down gaps (3 filled -> < 10 refuse floor!)
    for (let i = 1; i <= 12; i++) {
      const dd = String(i).padStart(2, "0");
      addRow(`2024-06-${dd}`, i % 2 === 0 ? "Tue" : "Wed", "up", "m", i <= 9, i <= 3, i <= 8, 20 + i, -10 - i);
    }
    for (let i = 13; i <= 17; i++) {
      const dd = String(i).padStart(2, "0");
      addRow(`2024-06-${dd}`, "Thu", "down", "s", i <= 15, false, false, 15 + i, -12 - i);
    }
    // 2024-06-18: roll day should be excluded from gap statistics
    addRow("2024-06-18", "Tue", "up", "xl", false, false, true, 50, -5, true);

    // 2025-03: 20 more up gaps (5 filled) -> cumulative up = 32 (14 filled), >= 30 warn floor
    for (let i = 1; i <= 20; i++) {
      const dd = String(i).padStart(2, "0");
      addRow(`2025-03-${dd}`, "Mon", "up", "m", i <= 5, i <= 2, i <= 10, 30 + i, -20 - i);
    }

    await store.run(`
      INSERT INTO session_features (
        symbol, session_key, trade_date, session_id, start_ts, end_ts,
        is_half_day, is_roll_day, complete, bar_count, dow, month, year,
        green, gap_dir, gap_bucket, gap_filled, gap_reversed, mfe_bps, mae_bps
      ) VALUES ${values.join(",\n")}
    `);
  }, 60_000);

  afterAll(async () => {
    await store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces expanding-window non-leakage, <10 refuse floor, Wilson CI, and ZSTD Parquet schema", async () => {
    const summary = await exportStatsLut(store, {
      symbol: "NQ1",
      root: "nq",
      outDir,
      cutoffs: ["2024-12-31", "2025-12-31"],
    });

    const expectedPath = join(outDir, "stats", "NQ_lut.parquet");
    expect(summary.path).toBe(expectedPath);
    expect(summary.root).toBe("NQ");
    expect(summary.cutoffs).toEqual(["2024-12-31", "2025-12-31"]);
    expect(existsSync(expectedPath)).toBe(true);
    expect(existsSync(`${expectedPath}.tmp`)).toBe(false);

    // Verify column names and Arrow/DuckDB schema directly from the Parquet file
    const desc = await store.all(`DESCRIBE SELECT * FROM read_parquet(${sqlPath(expectedPath)})`);
    expect(desc.map((c) => asStr(c.column_name))).toEqual(ADR_041_LUT_COLUMNS);
    const typeMap = Object.fromEntries(desc.map((c) => [asStr(c.column_name), asStr(c.column_type)]));
    expect(typeMap.as_of_date).toBe("DATE");
    expect(typeMap.n_eligible).toBe("UINTEGER");
    expect(typeMap.n_success).toBe("UINTEGER");
    expect(typeMap.low_sample).toBe("BOOLEAN");

    const rows = await store.all(`
      SELECT CAST(as_of_date AS VARCHAR) AS as_of_date,
             domain, state_key, outcome,
             n_eligible, n_success, rate, ci_lo, ci_hi,
             mfe_p30_bps, mfe_p50_bps, mfe_p70_bps,
             mae_p30_bps, mae_p50_bps, mae_p70_bps,
             low_sample
      FROM read_parquet(${sqlPath(expectedPath)})
      ORDER BY as_of_date, domain, state_key, outcome
    `);

    // 1. 2024 cutoff must exclude all 2025 sessions (12 up gaps, 9 filled, low_sample=true)
    const up2024 = rows.find(
      (r) =>
        asStr(r.as_of_date) === "2024-12-31" &&
        asStr(r.domain) === "gap" &&
        asStr(r.state_key) === "dir=up" &&
        asStr(r.outcome) === "gap_fill",
    );
    expect(up2024).toBeDefined();
    expect(asInt(up2024?.n_eligible)).toBe(12);
    expect(asInt(up2024?.n_success)).toBe(9);
    expect(asBool(up2024?.low_sample)).toBe(true);
    const w2024 = wilson(9, 12)!;
    expect(asNum(up2024?.rate)).toBeCloseTo(w2024.estimate, 10);
    expect(asNum(up2024?.ci_lo)).toBeCloseTo(w2024.lo, 10);
    expect(asNum(up2024?.ci_hi)).toBeCloseTo(w2024.hi, 10);
    expect(asNum(up2024?.mfe_p30_bps)).not.toBeNull();
    expect(asNum(up2024?.mfe_p50_bps)).not.toBeNull();
    expect(asNum(up2024?.mfe_p70_bps)).not.toBeNull();
    expect(asNum(up2024?.mae_p30_bps)).not.toBeNull();
    expect(asNum(up2024?.mae_p50_bps)).not.toBeNull();
    expect(asNum(up2024?.mae_p70_bps)).not.toBeNull();

    // 2. 2025 cutoff includes both 2024 and 2025 (12 + 20 = 32 up gaps, 9 + 5 = 14 filled, low_sample=false)
    const up2025 = rows.find(
      (r) =>
        asStr(r.as_of_date) === "2025-12-31" &&
        asStr(r.domain) === "gap" &&
        asStr(r.state_key) === "dir=up" &&
        asStr(r.outcome) === "gap_fill",
    );
    expect(up2025).toBeDefined();
    expect(asInt(up2025?.n_eligible)).toBe(32);
    expect(asInt(up2025?.n_success)).toBe(14);
    expect(asBool(up2025?.low_sample)).toBe(false);
    const w2025 = wilson(14, 32)!;
    expect(asNum(up2025?.rate)).toBeCloseTo(w2025.estimate, 10);
    expect(asNum(up2025?.ci_lo)).toBeCloseTo(w2025.lo, 10);
    expect(asNum(up2025?.ci_hi)).toBeCloseTo(w2025.hi, 10);

    // 3. < 10 refuse floor: dir=down has n_eligible = 5 < 10 -> rate/ci_lo/ci_hi are null
    const down2024 = rows.find(
      (r) =>
        asStr(r.as_of_date) === "2024-12-31" &&
        asStr(r.domain) === "gap" &&
        asStr(r.state_key) === "dir=down" &&
        asStr(r.outcome) === "gap_fill",
    );
    expect(down2024).toBeDefined();
    expect(asInt(down2024?.n_eligible)).toBe(5);
    expect(asInt(down2024?.n_success)).toBe(3);
    expect(down2024?.rate).toBeNull();
    expect(down2024?.ci_lo).toBeNull();
    expect(down2024?.ci_hi).toBeNull();
    expect(asBool(down2024?.low_sample)).toBe(true);
  });

  it("derives monthly expanding-window cutoffs automatically when cutoffs is omitted", async () => {
    const autoOutDir = join(tmpDir, "auto-out");
    const summary = await exportStatsLut(store, {
      symbol: "NQ1",
      root: "NQ",
      outDir: autoOutDir,
    });

    expect(summary.cutoffs).toEqual(["2024-06-18", "2025-03-20"]);
    const readBack = await store.all(`
      SELECT CAST(as_of_date AS VARCHAR) AS as_of_date, n_eligible
      FROM read_parquet(${sqlPath(summary.path)})
      WHERE domain = 'gap' AND state_key = 'dir=up' AND outcome = 'gap_fill'
      ORDER BY as_of_date
    `);
    expect(readBack.map((r) => [asStr(r.as_of_date), asInt(r.n_eligible)])).toEqual([
      ["2024-06-18", 12],
      ["2025-03-20", 32],
    ]);
  });

  it("applies rolls/<ROOT>.parquet roll mask in detectLiveProfilerContext (Gap G4)", async () => {
    const liveRepo = join(tmpDir, "repo");
    const liveStoreDir = join(liveRepo, "apps", "edgestats", ".edge-stats");
    const dataLiveDir = join(liveRepo, "data", "live");
    const dataRollsDir = join(liveRepo, "data", "market", "rolls");
    const extBarsDir = join(liveRepo, "data", "market", "bars", "1m", "NQ");
    mkdirSync(dataLiveDir, { recursive: true });
    mkdirSync(dataRollsDir, { recursive: true });
    mkdirSync(extBarsDir, { recursive: true });

    const liveStore = await Store.open(liveStoreDir);
    try {
      const liveParquet = join(dataLiveDir, "live_storage_-NQ.parquet");
      const bars: string[] = [];
      // Day 1 (2025-03-16) and Day 2 (2025-03-17, roll day)
      const addBar = (cal: string, hh: number, mm: number, o: number, h: number, l: number, c: number) => {
        bars.push(`(${etMs(cal, hh, mm)}::BIGINT, ${o}, ${h}, ${l}, ${c}, 100.0)`);
      };
      addBar("2025-03-14", 18, 0, 20000, 20020, 19990, 20010);
      addBar("2025-03-14", 20, 0, 20010, 20030, 20005, 20025);
      addBar("2025-03-16", 18, 0, 20100, 20120, 20090, 20110);
      addBar("2025-03-16", 20, 0, 20110, 20130, 20105, 20125);
      addBar("2025-03-17", 2, 30, 20115, 20125, 20100, 20120);
      addBar("2025-03-17", 4, 0, 20120, 20140, 20115, 20135);
      addBar("2025-03-17", 7, 30, 20130, 20145, 20125, 20140);
      addBar("2025-03-17", 9, 30, 20140, 20170, 20135, 20165);
      addBar("2025-03-17", 11, 30, 20165, 20180, 20155, 20175);
      addBar("2025-03-17", 13, 0, 20175, 20195, 20170, 20190);
      addBar("2025-03-17", 16, 0, 20185, 20190, 20180, 20188);

      await liveStore.run(`
        COPY (
          SELECT * FROM (VALUES ${bars.join(", ")}) AS t(time, open, high, low, close, volume)
        ) TO ${sqlPath(liveParquet)} (FORMAT PARQUET)
      `);

      const cfg = configSchema.parse({
        dataDir: liveStoreDir,
        symbols: [
          {
            symbol: "NQ1",
            assetClass: "future",
            external: { root: extBarsDir.replace(/\\NQ$/, ""), name: "NQ" },
          },
        ],
      });

      // Without rolls parquet: gracefully falls back to isRollDay = false
      const ctxNoRoll = await detectLiveProfilerContext(liveStore, cfg, "NQ1");
      expect(ctxNoRoll?.source).toBe("live_storage");
      expect(ctxNoRoll?.tradeDate).toBe("2025-03-17");
      expect(ctxNoRoll?.isRollDay).toBe(false);

      // With rolls/NQ.parquet marking 2025-03-17: isRollDay becomes true
      const rollsParquet = join(dataRollsDir, "NQ.parquet");
      await liveStore.run(`
        COPY (
          SELECT DATE '2025-03-17' AS trading_date,
                 'NQH25' AS from_contract,
                 'NQM25' AS to_contract,
                 12.5::DOUBLE AS gap,
                 1.001::DOUBLE AS ratio
        ) TO ${sqlPath(rollsParquet)} (FORMAT PARQUET)
      `);

      const ctxWithRoll = await detectLiveProfilerContext(liveStore, cfg, "NQ1");
      expect(ctxWithRoll?.source).toBe("live_storage");
      expect(ctxWithRoll?.tradeDate).toBe("2025-03-17");
      expect(ctxWithRoll?.isRollDay).toBe(true);
    } finally {
      await liveStore.close();
    }
  });
});
