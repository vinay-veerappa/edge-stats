/*
  Point-in-time expanding-window Edge Stats LUT exporter (ADR-041 §4.4).
  Writes `<outDir>/stats/<ROOT>_lut.parquet` (ZSTD, atomic rename) so Rust
  `spine_data::stats_lut` / `chartd` / `spine_ffi` can consume historical
  conditional probabilities without lookahead or DuckDB dependency.
*/
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyGuards, wilson } from "../stats/stats";
import type { Store } from "../store/store";
import { sqlDate, sqlPath, sqlStr } from "../util/sql";
import { asInt, asNum, asStr } from "../util/values";

export interface ExportLutOptions {
  symbol: string;
  root: string;
  outDir: string;
  sessionKey?: string;
  cutoffs?: string[];
  warnFloor?: number;
  refuseFloor?: number;
}

export interface StatsLutRow {
  as_of_date: string;
  domain: string;
  state_key: string;
  outcome: string;
  n_eligible: number;
  n_success: number;
  rate: number | null;
  ci_lo: number | null;
  ci_hi: number | null;
  mfe_p30_bps: number | null;
  mfe_p50_bps: number | null;
  mfe_p70_bps: number | null;
  mae_p30_bps: number | null;
  mae_p50_bps: number | null;
  mae_p70_bps: number | null;
  low_sample: boolean;
}

export interface ExportLutSummary {
  path: string;
  root: string;
  sessionKey: string;
  cutoffs: string[];
  rows: number;
}

const LUT_COLUMNS: { name: string; type: string }[] = [
  { name: "as_of_date", type: "DATE" },
  { name: "domain", type: "VARCHAR" },
  { name: "state_key", type: "VARCHAR" },
  { name: "outcome", type: "VARCHAR" },
  { name: "n_eligible", type: "UINTEGER" },
  { name: "n_success", type: "UINTEGER" },
  { name: "rate", type: "DOUBLE" },
  { name: "ci_lo", type: "DOUBLE" },
  { name: "ci_hi", type: "DOUBLE" },
  { name: "mfe_p30_bps", type: "DOUBLE" },
  { name: "mfe_p50_bps", type: "DOUBLE" },
  { name: "mfe_p70_bps", type: "DOUBLE" },
  { name: "mae_p30_bps", type: "DOUBLE" },
  { name: "mae_p50_bps", type: "DOUBLE" },
  { name: "mae_p70_bps", type: "DOUBLE" },
  { name: "low_sample", type: "BOOLEAN" },
];

function buildGapStateKey(
  gapDir: string | null,
  gapBucket: string | null,
  dow: string | null,
): string {
  const parts: string[] = [];
  if (gapDir !== null) parts.push(`dir=${gapDir}`);
  if (gapBucket !== null) parts.push(`bucket=${gapBucket}`);
  if (dow !== null) parts.push(`dow=${dow}`);
  return parts.length > 0 ? parts.join("|") : "all";
}

function buildHonestRow(
  asOfDate: string,
  domain: string,
  stateKey: string,
  outcome: string,
  raw: Record<string, unknown>,
  warnFloor: number,
  refuseFloor: number,
): StatsLutRow {
  const nEligible = asInt(raw.n_eligible) ?? 0;
  const nSuccess = asInt(raw.n_success) ?? 0;
  const guards = applyGuards(nEligible, { warn: warnFloor, refuse: refuseFloor });
  const w = !guards.refused ? wilson(nSuccess, nEligible) : null;

  return {
    as_of_date: asOfDate,
    domain,
    state_key: stateKey,
    outcome,
    n_eligible: nEligible,
    n_success: nSuccess,
    rate: w ? w.estimate : null,
    ci_lo: w ? w.lo : null,
    ci_hi: w ? w.hi : null,
    mfe_p30_bps: guards.refused ? null : asNum(raw.mfe_p30_bps),
    mfe_p50_bps: guards.refused ? null : asNum(raw.mfe_p50_bps),
    mfe_p70_bps: guards.refused ? null : asNum(raw.mfe_p70_bps),
    mae_p30_bps: guards.refused ? null : asNum(raw.mae_p30_bps),
    mae_p50_bps: guards.refused ? null : asNum(raw.mae_p50_bps),
    mae_p70_bps: guards.refused ? null : asNum(raw.mae_p70_bps),
    low_sample: guards.lowSample,
  };
}

async function resolveSessionKey(store: Store, symbol: string, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const row = await store
    .one(
      `SELECT session_key
       FROM session_features
       WHERE symbol = ${sqlStr(symbol)}
       GROUP BY session_key
       ORDER BY (session_key = 'rth') DESC, count(*) DESC, session_key ASC
       LIMIT 1`,
    )
    .catch(() => null);
  return asStr(row?.session_key) ?? "rth";
}

async function resolveCutoffs(
  store: Store,
  symbol: string,
  sessionKey: string,
  explicit?: string[],
): Promise<string[]> {
  if (explicit !== undefined) {
    for (const d of explicit) sqlDate(d);
    return [...new Set(explicit)].sort();
  }
  const rows = await store
    .all(
      `SELECT CAST(max(trade_date) AS VARCHAR) AS cutoff
       FROM session_features
       WHERE symbol = ${sqlStr(symbol)}
         AND session_key = ${sqlStr(sessionKey)}
         AND complete = TRUE
       GROUP BY date_trunc('month', trade_date)
       ORDER BY 1`,
    )
    .catch(() => []);
  const cutoffs: string[] = [];
  for (const r of rows) {
    const c = asStr(r.cutoff);
    if (c) cutoffs.push(c.slice(0, 10));
  }
  return [...new Set(cutoffs)].sort();
}

export async function exportStatsLut(
  store: Store,
  opts: ExportLutOptions,
): Promise<ExportLutSummary> {
  const warnFloor = opts.warnFloor ?? 30;
  const refuseFloor = opts.refuseFloor ?? 10;
  const rootUpper = opts.root.toUpperCase();
  const sym = sqlStr(opts.symbol);
  const sessionKey = await resolveSessionKey(store, opts.symbol, opts.sessionKey);
  const sess = sqlStr(sessionKey);
  const cutoffs = await resolveCutoffs(store, opts.symbol, sessionKey, opts.cutoffs);

  const hasFeatures =
    (await store
      .one(`SELECT 1 AS ok FROM pragma_table_info('session_features') LIMIT 1`)
      .catch(() => null)) !== null;

  const lutRows: StatsLutRow[] = [];

  if (hasFeatures) {
    for (const cutoff of cutoffs) {
      const cutSql = sqlDate(cutoff);
      const baseWhere = `
        symbol = ${sym}
        AND session_key = ${sess}
        AND complete = TRUE
        AND trade_date <= ${cutSql}
      `;

      // Gap fill outcomes conditioned on (gap_dir, gap_bucket, day_of_week)
      const gapFillRows = await store.all(`
        SELECT
          CASE WHEN grouping(gap_dir) = 0 THEN gap_dir ELSE NULL END AS gap_dir,
          CASE WHEN grouping(gap_bucket) = 0 THEN gap_bucket ELSE NULL END AS gap_bucket,
          CASE WHEN grouping(dow) = 0 THEN dow ELSE NULL END AS dow,
          count(*)::INT AS n_eligible,
          count(*) FILTER (WHERE gap_filled = TRUE)::INT AS n_success,
          quantile_cont(mfe_bps, 0.30) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p30_bps,
          quantile_cont(mfe_bps, 0.50) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p50_bps,
          quantile_cont(mfe_bps, 0.70) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p70_bps,
          quantile_cont(mae_bps, 0.30) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p30_bps,
          quantile_cont(mae_bps, 0.50) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p50_bps,
          quantile_cont(mae_bps, 0.70) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p70_bps
        FROM session_features
        WHERE ${baseWhere}
          AND NOT coalesce(is_roll_day, FALSE)
          AND gap_dir IN ('up', 'down')
          AND gap_filled IS NOT NULL
        GROUP BY GROUPING SETS (
          (),
          (gap_dir),
          (gap_bucket),
          (dow),
          (gap_dir, gap_bucket),
          (gap_dir, dow),
          (gap_bucket, dow),
          (gap_dir, gap_bucket, dow)
        )
        HAVING
          (grouping(gap_dir) = 1 OR gap_dir IS NOT NULL)
          AND (grouping(gap_bucket) = 1 OR gap_bucket IS NOT NULL)
          AND (grouping(dow) = 1 OR dow IS NOT NULL)
      `);

      for (const r of gapFillRows) {
        const stateKey = buildGapStateKey(asStr(r.gap_dir), asStr(r.gap_bucket), asStr(r.dow));
        lutRows.push(
          buildHonestRow(cutoff, "gap", stateKey, "gap_fill", r, warnFloor, refuseFloor),
        );
      }

      // Gap reversal outcomes among filled gaps
      const gapRevRows = await store.all(`
        SELECT
          CASE WHEN grouping(gap_dir) = 0 THEN gap_dir ELSE NULL END AS gap_dir,
          CASE WHEN grouping(gap_bucket) = 0 THEN gap_bucket ELSE NULL END AS gap_bucket,
          CASE WHEN grouping(dow) = 0 THEN dow ELSE NULL END AS dow,
          count(*)::INT AS n_eligible,
          count(*) FILTER (WHERE gap_reversed = TRUE)::INT AS n_success,
          quantile_cont(mfe_bps, 0.30) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p30_bps,
          quantile_cont(mfe_bps, 0.50) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p50_bps,
          quantile_cont(mfe_bps, 0.70) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p70_bps,
          quantile_cont(mae_bps, 0.30) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p30_bps,
          quantile_cont(mae_bps, 0.50) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p50_bps,
          quantile_cont(mae_bps, 0.70) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p70_bps
        FROM session_features
        WHERE ${baseWhere}
          AND NOT coalesce(is_roll_day, FALSE)
          AND gap_dir IN ('up', 'down')
          AND gap_filled = TRUE
          AND gap_reversed IS NOT NULL
        GROUP BY GROUPING SETS (
          (),
          (gap_dir),
          (gap_bucket),
          (dow),
          (gap_dir, gap_bucket),
          (gap_dir, dow)
        )
        HAVING
          (grouping(gap_dir) = 1 OR gap_dir IS NOT NULL)
          AND (grouping(gap_bucket) = 1 OR gap_bucket IS NOT NULL)
          AND (grouping(dow) = 1 OR dow IS NOT NULL)
      `);

      for (const r of gapRevRows) {
        const stateKey = buildGapStateKey(asStr(r.gap_dir), asStr(r.gap_bucket), asStr(r.dow));
        lutRows.push(
          buildHonestRow(cutoff, "gap", stateKey, "gap_reverse", r, warnFloor, refuseFloor),
        );
      }

      // Session close-green conditioned on day_of_week
      const greenRows = await store.all(`
        SELECT
          CASE WHEN grouping(dow) = 0 THEN dow ELSE NULL END AS dow,
          count(*)::INT AS n_eligible,
          count(*) FILTER (WHERE green = TRUE)::INT AS n_success,
          quantile_cont(mfe_bps, 0.30) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p30_bps,
          quantile_cont(mfe_bps, 0.50) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p50_bps,
          quantile_cont(mfe_bps, 0.70) FILTER (WHERE mfe_bps IS NOT NULL) AS mfe_p70_bps,
          quantile_cont(mae_bps, 0.30) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p30_bps,
          quantile_cont(mae_bps, 0.50) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p50_bps,
          quantile_cont(mae_bps, 0.70) FILTER (WHERE mae_bps IS NOT NULL) AS mae_p70_bps
        FROM session_features
        WHERE ${baseWhere}
          AND green IS NOT NULL
        GROUP BY GROUPING SETS ((), (dow))
        HAVING (grouping(dow) = 1 OR dow IS NOT NULL)
      `);

      for (const r of greenRows) {
        const dow = asStr(r.dow);
        const stateKey = dow !== null ? `dow=${dow}` : "all";
        lutRows.push(
          buildHonestRow(cutoff, "session", stateKey, "close_green", r, warnFloor, refuseFloor),
        );
      }
    }
  }

  const statsDir = join(opts.outDir, "stats");
  mkdirSync(statsDir, { recursive: true });
  const finalPath = join(statsDir, `${rootUpper}_lut.parquet`);
  const tmpPath = `${finalPath}.tmp`;

  const ddlCols = LUT_COLUMNS.map((c) => `${c.name} ${c.type}`).join(", ");
  await store.run(`CREATE OR REPLACE TEMP TABLE _lut_export_rows (${ddlCols})`);

  let ndjsonPath: string | null = null;
  try {
    if (lutRows.length > 0) {
      ndjsonPath = join(store.tmpDir, `lut-export-${randomUUID()}.ndjson`);
      const lines = lutRows.map((row) => JSON.stringify(row));
      writeFileSync(ndjsonPath, lines.join("\n"));
      const columnSpec = LUT_COLUMNS.map((c) => `'${c.name}': '${c.type}'`).join(", ");
      await store.run(`
        INSERT INTO _lut_export_rows BY NAME
        SELECT * FROM read_json(${sqlPath(ndjsonPath)}, format = 'newline_delimited',
                                columns = {${columnSpec}})
      `);
    }

    await store.run(`
      COPY (
        SELECT * FROM _lut_export_rows
        ORDER BY as_of_date, domain, state_key, outcome
      ) TO ${sqlPath(tmpPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `);
    renameSync(tmpPath, finalPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  } finally {
    if (ndjsonPath) {
      try {
        unlinkSync(ndjsonPath);
      } catch {
        // best effort
      }
    }
    await store.run("DROP TABLE IF EXISTS _lut_export_rows").catch(() => {});
  }

  return {
    path: finalPath,
    root: rootUpper,
    sessionKey,
    cutoffs,
    rows: lutRows.length,
  };
}
