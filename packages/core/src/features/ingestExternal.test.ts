/*
  Tests for ADR-041 Slice 3b (`ingestDerivedGaps`, `ingestDailyGexRegime`).
*/
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "../store/store";
import { sqlPath } from "../util/sql";
import { asBool, asInt, asNum, asStr } from "../util/values";
import { ingestDailyGexRegime, ingestDerivedGaps } from "./ingestExternal";

function etSec(isoDate: string, hh: number, mm: number): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Math.floor(
    DateTime.fromObject(
      { year: y, month: m, day: d, hour: hh, minute: mm },
      { zone: "America/New_York" },
    ).toSeconds(),
  );
}

describe("ADR-041 Slice 3b: ingestExternal", () => {
  let tmpDir: string;
  let storeDir: string;
  let marketDir: string;
  let store: Store;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "edge-stats-ingest-ext-"));
    storeDir = join(tmpDir, "store");
    marketDir = join(tmpDir, "market");
    mkdirSync(join(marketDir, "derived", "gaps"), { recursive: true });
    mkdirSync(join(marketDir, "gex"), { recursive: true });
    store = await Store.open(storeDir);
  });

  afterAll(async () => {
    await store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("ingests derived/gaps/<ROOT>.parquet and replaces only the target symbol", async () => {
    const nqGapsPath = join(marketDir, "derived", "gaps", "NQ.parquet");
    const esGapsPath = join(marketDir, "derived", "gaps", "ES.parquet");

    const t1 = etSec("2026-03-09", 9, 30);
    const t2 = etSec("2026-03-10", 9, 30);

    await store.run(`
      COPY (
        SELECT * FROM (VALUES
          (1::UBIGINT, 'org'::VARCHAR, DATE '2026-03-09', ${t1}::BIGINT,
           20000.0::DOUBLE, 20050.0::DOUBLE, 20000.0::DOUBLE, 20050.0::DOUBLE, 20025.0::DOUBLE, 25.0::DOUBLE,
           FALSE::BOOLEAN, ${(t1 + 300)}::BIGINT, ${(t1 + 600)}::BIGINT, NULL::BIGINT),
          (2::UBIGINT, 'ndog'::VARCHAR, DATE '2026-03-10', ${t2}::BIGINT,
           20080.0::DOUBLE, 20040.0::DOUBLE, 20040.0::DOUBLE, 20080.0::DOUBLE, 20060.0::DOUBLE, -19.92::DOUBLE,
           TRUE::BOOLEAN, NULL::BIGINT, NULL::BIGINT, NULL::BIGINT)
        ) AS t(
          gap_id, kind, trade_date, known_at_ts,
          prev_close, new_open, gap_lo, gap_hi, gap_mid, gap_bps,
          is_roll, first_touch_ts, mid_touch_ts, full_fill_ts
        )
      ) TO ${sqlPath(nqGapsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);

    await store.run(`
      COPY (
        SELECT * FROM (VALUES
          (10::UBIGINT, 'org'::VARCHAR, DATE '2026-03-09', ${t1}::BIGINT,
           5600.0::DOUBLE, 5610.0::DOUBLE, 5600.0::DOUBLE, 5610.0::DOUBLE, 5605.0::DOUBLE, 17.86::DOUBLE,
           FALSE::BOOLEAN, ${(t1 + 120)}::BIGINT, ${(t1 + 240)}::BIGINT, ${(t1 + 480)}::BIGINT)
        ) AS t(
          gap_id, kind, trade_date, known_at_ts,
          prev_close, new_open, gap_lo, gap_hi, gap_mid, gap_bps,
          is_roll, first_touch_ts, mid_touch_ts, full_fill_ts
        )
      ) TO ${sqlPath(esGapsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);

    const nqCount = await ingestDerivedGaps(store, { symbol: "NQ1", parquetPath: nqGapsPath });
    expect(nqCount).toBe(2);

    const esCount = await ingestDerivedGaps(store, { symbol: "ES1", parquetPath: esGapsPath });
    expect(esCount).toBe(1);

    // Re-write NQ with a single updated row -> NQ1 replaced, ES1 untouched
    await store.run(`
      COPY (
        SELECT * FROM (VALUES
          (3::UBIGINT, 'nwog'::VARCHAR, DATE '2026-03-16', ${etSec("2026-03-15", 18, 0)}::BIGINT,
           20100.0::DOUBLE, 20140.0::DOUBLE, 20100.0::DOUBLE, 20140.0::DOUBLE, 20120.0::DOUBLE, 19.9::DOUBLE,
           FALSE::BOOLEAN, NULL::BIGINT, NULL::BIGINT, NULL::BIGINT)
        ) AS t(
          gap_id, kind, trade_date, known_at_ts,
          prev_close, new_open, gap_lo, gap_hi, gap_mid, gap_bps,
          is_roll, first_touch_ts, mid_touch_ts, full_fill_ts
        )
      ) TO ${sqlPath(nqGapsPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);

    const nqCount2 = await ingestDerivedGaps(store, { symbol: "NQ1", parquetPath: nqGapsPath });
    expect(nqCount2).toBe(1);

    const allRows = await store.all(`
      SELECT symbol, gap_id, kind, CAST(trade_date AS VARCHAR) AS trade_date,
             known_at_ts, gap_bps, is_roll, full_fill_ts
      FROM derived_gaps
      ORDER BY symbol, gap_id
    `);
    expect(allRows).toHaveLength(2);
    expect(asStr(allRows[0]?.symbol)).toBe("ES1");
    expect(asInt(allRows[0]?.gap_id)).toBe(10);
    expect(asInt(allRows[0]?.full_fill_ts)).toBe(t1 + 480);

    expect(asStr(allRows[1]?.symbol)).toBe("NQ1");
    expect(asInt(allRows[1]?.gap_id)).toBe(3);
    expect(asStr(allRows[1]?.kind)).toBe("nwog");
    expect(asStr(allRows[1]?.trade_date)).toBe("2026-03-16");
    expect(asBool(allRows[1]?.is_roll)).toBe(false);
    expect(allRows[1]?.full_fill_ts).toBeNull();
  });

  it("ingests daily 09:30 ET GEX regime and falls back to earliest snapshot when none >= 09:30 ET", async () => {
    const nqGexPath = join(marketDir, "gex", "NQ.parquet");
    const esGexPath = join(marketDir, "gex", "ES.parquet");

    // 2026-03-09 (EDT): 08:30, 09:30, 11:00 intraday + 09:30 weekly -> must select 09:30 intraday
    const d1_0830 = etSec("2026-03-09", 8, 30);
    const d1_0930 = etSec("2026-03-09", 9, 30);
    const d1_1100 = etSec("2026-03-09", 11, 0);

    // 2026-01-15 (EST): only pre-market 08:15 and 08:45 -> must select earliest (08:15)
    const d2_0815 = etSec("2026-01-15", 8, 15);
    const d2_0845 = etSec("2026-01-15", 8, 45);

    // 2026-03-10 (EDT): 09:35 and 10:00 -> must select earliest >= 09:30 (09:35)
    const d3_0935 = etSec("2026-03-10", 9, 35);
    const d3_1000 = etSec("2026-03-10", 10, 0);

    await store.run(`
      COPY (
        SELECT * FROM (VALUES
          (${d1_0830}::BIGINT, DATE '2026-03-09', 'intraday'::VARCHAR,
           20080.0::DOUBLE, -200.0::DOUBLE, 'neg_gamma'::VARCHAR,
           20100.0::DOUBLE, 9.96::DOUBLE, 20200.0::DOUBLE, 19900.0::DOUBLE, 75.0::DOUBLE,
           20230.0::DOUBLE, 19930.0::DOUBLE, NULL::VARCHAR),
          (${d1_0930}::BIGINT, DATE '2026-03-09', 'weekly'::VARCHAR,
           20095.0::DOUBLE, 5000.0::DOUBLE, 'pos_gamma'::VARCHAR,
           19950.0::DOUBLE, -72.1::DOUBLE, 20500.0::DOUBLE, 19700.0::DOUBLE, NULL::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR),
          (${d1_0930}::BIGINT, DATE '2026-03-09', 'intraday'::VARCHAR,
           20100.0::DOUBLE, 1250.0::DOUBLE, 'pos_gamma'::VARCHAR,
           20050.0::DOUBLE, -24.88::DOUBLE, 20250.0::DOUBLE, 19950.0::DOUBLE, 85.0::DOUBLE,
           20270.85::DOUBLE, 19929.15::DOUBLE, '{"gamma_flip":20050.0}'::VARCHAR),
          (${d1_1100}::BIGINT, DATE '2026-03-09', 'intraday'::VARCHAR,
           20150.0::DOUBLE, -400.0::DOUBLE, 'neg_gamma'::VARCHAR,
           20160.0::DOUBLE, 4.96::DOUBLE, 20300.0::DOUBLE, 20000.0::DOUBLE, 80.0::DOUBLE,
           20311.2::DOUBLE, 19988.8::DOUBLE, NULL::VARCHAR),
          (${d2_0845}::BIGINT, DATE '2026-01-15', 'intraday'::VARCHAR,
           19520.0::DOUBLE, 300.0::DOUBLE, 'pos_gamma'::VARCHAR,
           19500.0::DOUBLE, -10.2::DOUBLE, 19700.0::DOUBLE, 19400.0::DOUBLE, 65.0::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR),
          (${d2_0815}::BIGINT, DATE '2026-01-15', 'intraday'::VARCHAR,
           19500.0::DOUBLE, -150.0::DOUBLE, 'neg_gamma'::VARCHAR,
           NULL::DOUBLE, NULL::DOUBLE, 19650.0::DOUBLE, 19350.0::DOUBLE, NULL::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR),
          (${d3_1000}::BIGINT, DATE '2026-03-10', 'intraday'::VARCHAR,
           20220.0::DOUBLE, 900.0::DOUBLE, 'pos_gamma'::VARCHAR,
           20180.0::DOUBLE, -19.8::DOUBLE, 20400.0::DOUBLE, 20050.0::DOUBLE, 70.0::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR),
          (${d3_0935}::BIGINT, DATE '2026-03-10', 'intraday'::VARCHAR,
           20200.0::DOUBLE, 650.0::DOUBLE, 'pos_gamma'::VARCHAR,
           20175.0::DOUBLE, -12.38::DOUBLE, 20350.0::DOUBLE, 20025.0::DOUBLE, 72.5::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR)
        ) AS t(
          known_at_ts, trade_date, scope,
          spot, net_gex, gex_regime,
          zero_gamma, zero_gamma_dist_bps, call_wall, put_wall, em_0dte_bps,
          em_upper, em_lower, levels_json
        )
      ) TO ${sqlPath(nqGexPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);

    await store.run(`
      COPY (
        SELECT * FROM (VALUES
          (${d1_0930}::BIGINT, DATE '2026-03-09', '0dte'::VARCHAR,
           5610.0::DOUBLE, 420.0::DOUBLE, 'pos_gamma'::VARCHAR,
           5600.0::DOUBLE, -17.8::DOUBLE, 5650.0::DOUBLE, 5580.0::DOUBLE, 55.0::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR)
        ) AS t(
          known_at_ts, trade_date, scope,
          spot, net_gex, gex_regime,
          zero_gamma, zero_gamma_dist_bps, call_wall, put_wall, em_0dte_bps,
          em_upper, em_lower, levels_json
        )
      ) TO ${sqlPath(esGexPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);

    const nqDays = await ingestDailyGexRegime(store, { symbol: "NQ1", parquetPath: nqGexPath });
    expect(nqDays).toBe(3);

    const esDays = await ingestDailyGexRegime(store, { symbol: "ES1", parquetPath: esGexPath });
    expect(esDays).toBe(1);

    const rows = await store.all(`
      SELECT symbol,
             CAST(trade_date AS VARCHAR) AS trade_date,
             open_known_at_ts,
             open_spot,
             open_net_gex,
             open_gex_regime,
             open_zero_gamma,
             open_zero_gamma_dist_bps,
             open_call_wall,
             open_put_wall,
             open_em_0dte_bps
      FROM daily_gex_regime
      WHERE symbol = 'NQ1'
      ORDER BY trade_date
    `);

    expect(rows).toHaveLength(3);

    // 2026-01-15 (EST): fallback to earliest snapshot (08:15 ET)
    expect(asStr(rows[0]?.trade_date)).toBe("2026-01-15");
    expect(asInt(rows[0]?.open_known_at_ts)).toBe(d2_0815);
    expect(asNum(rows[0]?.open_spot)).toBe(19500.0);
    expect(asNum(rows[0]?.open_net_gex)).toBe(-150.0);
    expect(asStr(rows[0]?.open_gex_regime)).toBe("neg_gamma");
    expect(rows[0]?.open_zero_gamma).toBeNull();
    expect(rows[0]?.open_em_0dte_bps).toBeNull();

    // 2026-03-09 (EDT): 09:30 ET intraday snapshot chosen over 08:30, 11:00, and weekly
    expect(asStr(rows[1]?.trade_date)).toBe("2026-03-09");
    expect(asInt(rows[1]?.open_known_at_ts)).toBe(d1_0930);
    expect(asNum(rows[1]?.open_spot)).toBe(20100.0);
    expect(asNum(rows[1]?.open_net_gex)).toBe(1250.0);
    expect(asStr(rows[1]?.open_gex_regime)).toBe("pos_gamma");
    expect(asNum(rows[1]?.open_zero_gamma)).toBe(20050.0);
    expect(asNum(rows[1]?.open_zero_gamma_dist_bps)).toBeCloseTo(-24.88, 6);
    expect(asNum(rows[1]?.open_call_wall)).toBe(20250.0);
    expect(asNum(rows[1]?.open_put_wall)).toBe(19950.0);
    expect(asNum(rows[1]?.open_em_0dte_bps)).toBe(85.0);

    // 2026-03-10 (EDT): earliest >= 09:30 ET (09:35 ET)
    expect(asStr(rows[2]?.trade_date)).toBe("2026-03-10");
    expect(asInt(rows[2]?.open_known_at_ts)).toBe(d3_0935);
    expect(asNum(rows[2]?.open_spot)).toBe(20200.0);

    // Re-ingest NQ1 with fewer days -> replaces NQ1 only, keeps ES1
    await store.run(`
      COPY (
        SELECT * FROM (VALUES
          (${d1_1100}::BIGINT, DATE '2026-03-09', 'intraday'::VARCHAR,
           20150.0::DOUBLE, -400.0::DOUBLE, 'neg_gamma'::VARCHAR,
           20160.0::DOUBLE, 4.96::DOUBLE, 20300.0::DOUBLE, 20000.0::DOUBLE, 80.0::DOUBLE,
           NULL::DOUBLE, NULL::DOUBLE, NULL::VARCHAR)
        ) AS t(
          known_at_ts, trade_date, scope,
          spot, net_gex, gex_regime,
          zero_gamma, zero_gamma_dist_bps, call_wall, put_wall, em_0dte_bps,
          em_upper, em_lower, levels_json
        )
      ) TO ${sqlPath(nqGexPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);
    const nqDaysAfter = await ingestDailyGexRegime(store, {
      symbol: "NQ1",
      parquetPath: nqGexPath,
    });
    expect(nqDaysAfter).toBe(1);

    const esRow = await store.one(`SELECT open_spot FROM daily_gex_regime WHERE symbol = 'ES1'`);
    expect(asNum(esRow?.open_spot)).toBe(5610.0);
  });
});
