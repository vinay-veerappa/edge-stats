/*
  External context ingesters (ADR-041 Slice 3b):
  - `ingestDerivedGaps`: loads `data/market/derived/gaps/<ROOT>.parquet` into `derived_gaps`.
  - `ingestDailyGexRegime`: reduces intraday `data/market/gex/<ROOT>.parquet` snapshots to
    one daily 09:30 ET opening regime row per `(symbol, trade_date)` in `daily_gex_regime`.
*/
import { existsSync } from "node:fs";
import type { Store } from "../store/store";
import { sqlPath, sqlStr } from "../util/sql";
import { asInt } from "../util/values";

export interface IngestExternalOptions {
  symbol: string;
  parquetPath: string;
}

export async function ensureDerivedGapsTable(store: Store): Promise<void> {
  await store.run(`
    CREATE TABLE IF NOT EXISTS derived_gaps (
      symbol VARCHAR NOT NULL,
      gap_id UBIGINT NOT NULL,
      kind VARCHAR NOT NULL,
      trade_date DATE NOT NULL,
      known_at_ts BIGINT NOT NULL,
      prev_close DOUBLE NOT NULL,
      new_open DOUBLE NOT NULL,
      gap_lo DOUBLE NOT NULL,
      gap_hi DOUBLE NOT NULL,
      gap_mid DOUBLE NOT NULL,
      gap_bps DOUBLE NOT NULL,
      is_roll BOOLEAN NOT NULL,
      first_touch_ts BIGINT,
      mid_touch_ts BIGINT,
      full_fill_ts BIGINT,
      PRIMARY KEY (symbol, gap_id)
    )
  `);
}

export async function ensureDailyGexRegimeTable(store: Store): Promise<void> {
  await store.run(`
    CREATE TABLE IF NOT EXISTS daily_gex_regime (
      symbol VARCHAR NOT NULL,
      trade_date DATE NOT NULL,
      open_known_at_ts BIGINT NOT NULL,
      open_spot DOUBLE NOT NULL,
      open_net_gex DOUBLE NOT NULL,
      open_gex_regime VARCHAR NOT NULL,
      open_zero_gamma DOUBLE,
      open_zero_gamma_dist_bps DOUBLE,
      open_call_wall DOUBLE,
      open_put_wall DOUBLE,
      open_em_0dte_bps DOUBLE,
      PRIMARY KEY (symbol, trade_date)
    )
  `);
}

export async function ingestDerivedGaps(
  store: Store,
  opts: IngestExternalOptions,
): Promise<number> {
  if (!existsSync(opts.parquetPath)) {
    throw new Error(`derived gaps parquet not found: ${opts.parquetPath}`);
  }
  await ensureDerivedGapsTable(store);

  const sym = sqlStr(opts.symbol);
  const pathSql = sqlPath(opts.parquetPath);

  await store.run("BEGIN TRANSACTION");
  try {
    await store.run(`DELETE FROM derived_gaps WHERE symbol = ${sym}`);
    await store.run(`
      INSERT INTO derived_gaps (
        symbol, gap_id, kind, trade_date, known_at_ts,
        prev_close, new_open, gap_lo, gap_hi, gap_mid, gap_bps,
        is_roll, first_touch_ts, mid_touch_ts, full_fill_ts
      )
      SELECT
        ${sym} AS symbol,
        CAST(gap_id AS UBIGINT) AS gap_id,
        CAST(kind AS VARCHAR) AS kind,
        CAST(trade_date AS DATE) AS trade_date,
        CAST(known_at_ts AS BIGINT) AS known_at_ts,
        CAST(prev_close AS DOUBLE) AS prev_close,
        CAST(new_open AS DOUBLE) AS new_open,
        CAST(gap_lo AS DOUBLE) AS gap_lo,
        CAST(gap_hi AS DOUBLE) AS gap_hi,
        CAST(gap_mid AS DOUBLE) AS gap_mid,
        CAST(gap_bps AS DOUBLE) AS gap_bps,
        CAST(is_roll AS BOOLEAN) AS is_roll,
        CAST(first_touch_ts AS BIGINT) AS first_touch_ts,
        CAST(mid_touch_ts AS BIGINT) AS mid_touch_ts,
        CAST(full_fill_ts AS BIGINT) AS full_fill_ts
      FROM read_parquet(${pathSql})
    `);
    await store.run("COMMIT");
  } catch (err) {
    await store.run("ROLLBACK").catch(() => {});
    throw err;
  }

  const row = await store.one(
    `SELECT count(*)::INT AS n FROM derived_gaps WHERE symbol = ${sym}`,
  );
  return asInt(row?.n) ?? 0;
}

export async function ingestDailyGexRegime(
  store: Store,
  opts: IngestExternalOptions,
): Promise<number> {
  if (!existsSync(opts.parquetPath)) {
    throw new Error(`GEX parquet not found: ${opts.parquetPath}`);
  }
  await ensureDailyGexRegimeTable(store);

  const sym = sqlStr(opts.symbol);
  const pathSql = sqlPath(opts.parquetPath);

  await store.run("BEGIN TRANSACTION");
  try {
    await store.run(`DELETE FROM daily_gex_regime WHERE symbol = ${sym}`);
    await store.run(`
      INSERT INTO daily_gex_regime (
        symbol,
        trade_date,
        open_known_at_ts,
        open_spot,
        open_net_gex,
        open_gex_regime,
        open_zero_gamma,
        open_zero_gamma_dist_bps,
        open_call_wall,
        open_put_wall,
        open_em_0dte_bps
      )
      WITH ranked AS (
        SELECT
          CAST(trade_date AS DATE) AS trade_date,
          CAST(known_at_ts AS BIGINT) AS open_known_at_ts,
          CAST(spot AS DOUBLE) AS open_spot,
          CAST(net_gex AS DOUBLE) AS open_net_gex,
          CAST(gex_regime AS VARCHAR) AS open_gex_regime,
          CAST(zero_gamma AS DOUBLE) AS open_zero_gamma,
          CAST(zero_gamma_dist_bps AS DOUBLE) AS open_zero_gamma_dist_bps,
          CAST(call_wall AS DOUBLE) AS open_call_wall,
          CAST(put_wall AS DOUBLE) AS open_put_wall,
          CAST(em_0dte_bps AS DOUBLE) AS open_em_0dte_bps,
          row_number() OVER (
            PARTITION BY CAST(trade_date AS DATE)
            ORDER BY
              CASE WHEN lower(CAST(scope AS VARCHAR)) = 'weekly' THEN 1 ELSE 0 END ASC,
              CASE
                WHEN to_timestamp(CAST(known_at_ts AS BIGINT)) >= (
                  (CAST(CAST(trade_date AS DATE) AS TIMESTAMP) + INTERVAL '9 hours 30 minutes')
                  AT TIME ZONE 'America/New_York'
                ) THEN 0
                ELSE 1
              END ASC,
              CAST(known_at_ts AS BIGINT) ASC,
              CASE
                WHEN lower(CAST(scope AS VARCHAR)) = 'intraday' THEN 0
                WHEN lower(CAST(scope AS VARCHAR)) = '0dte' THEN 1
                ELSE 2
              END ASC,
              CAST(scope AS VARCHAR) ASC
          ) AS rn
        FROM read_parquet(${pathSql})
      )
      SELECT
        ${sym} AS symbol,
        trade_date,
        open_known_at_ts,
        open_spot,
        open_net_gex,
        open_gex_regime,
        open_zero_gamma,
        open_zero_gamma_dist_bps,
        open_call_wall,
        open_put_wall,
        open_em_0dte_bps
      FROM ranked
      WHERE rn = 1
    `);
    await store.run("COMMIT");
  } catch (err) {
    await store.run("ROLLBACK").catch(() => {});
    throw err;
  }

  const row = await store.one(
    `SELECT count(*)::INT AS n FROM daily_gex_regime WHERE symbol = ${sym}`,
  );
  return asInt(row?.n) ?? 0;
}
