import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { classifyEntryLocationTags, fetchChartdBars } from "./locationEngine";
import type { InstrumentCoachState, MarketCoachingSnapshot } from "./scanner";

const DEFAULT_JOURNAL_URL = "http://127.0.0.1:3300";
const DEFAULT_NT8_BRIDGE_URL = "http://localhost:7890";
const DEFAULT_CHARTD_URL = "http://127.0.0.1:8001";
const START_MARKER = "<!-- MARKET_COACH_START -->";
const END_MARKER = "<!-- MARKET_COACH_END -->";
const SESSION_PLAN_START = "<!-- SESSION_PLAN_START -->";
const SESSION_PLAN_END = "<!-- SESSION_PLAN_END -->";

const SYMBOL_ROOTS: Record<string, string[]> = {
  ES1: ["ES", "MES"],
  NQ1: ["NQ", "MNQ"],
  YM1: ["YM", "MYM"],
};

const TRADE_GATE_RULES: Array<{ key: keyof TradeGateInput["gates"]; label: string }> = [
  { key: "windowOk", label: "1. Planned Window (Before Entry)" },
  { key: "htfTargetNamed", label: "2. Zoomed Out & HTF Target Named (At Entry)" },
  { key: "cleanStop", label: "3. Clean Hard Stop / Declared Boundary (In Trade)" },
];

export interface JournalTradeRow {
  key?: string;
  symbol?: string;
  openedAt?: string;
  closedAt?: string | null;
  stopLoss?: number | null;
  profitTarget?: number | null;
  netPnl?: number;
  direction?: string;
  avgEntry?: number | null;
  entryPrice?: number | null;
  reviewedAt?: string | null;
  tagsJson?: string | null;
}

export interface JournalSyncOptions {
  syncNt8First?: boolean;
  captureScreenshots?: boolean;
  nt8BridgeUrl?: string;
  nt8BridgeToken?: string | null;
  extraTradeDates?: string[];
  chartdUrl?: string;
  nowMs?: number;
}

export interface SessionPlanInput {
  date: string;
  session: string;
  bias: string;
  htfTargetNote: string;
  dolPrice?: number | null;
  keyWalls?: string | string[] | null;
  accountGroup: string;
  maxStopBps?: number | null;
  checks: Record<string, boolean> | string[];
}

export interface SessionPlanSaveResult {
  saved: boolean;
  date: string;
}

export interface TradeGateInput {
  tradeKey: string;
  gates: {
    windowOk: boolean;
    htfTargetNamed: boolean;
    cleanStop: boolean;
  };
  modelTag?: string;
  honestyTag?: string;
}

export interface TradeGateResult {
  tradeKey: string;
  score: number;
  tagsApplied: string[];
  rulesRecorded: number;
}

export interface RecentJournalTrade {
  key: string;
  symbol: string;
  direction: string | null;
  netPnl: number | null;
  openedAt: string | null;
  closedAt: string;
  reviewedAt: string | null;
  tags: string[];
}

export function tagsForInstrument(
  inst: InstrumentCoachState,
  bestInstrument: string | null,
): string[] {
  const tags: string[] = [];
  if (inst.org.orgInto30m) tags.push("coach:org_into_30m");
  if (inst.org.orgAway30m) tags.push("coach:org_away_30m");
  if (inst.orb30.orb25ExtReject !== "NONE") tags.push("coach:orb25_ext_rej");
  if (inst.fvg10am.status === "HELD") tags.push("coach:10am_fvg_held");
  if (inst.fvg10am.status === "VIOLATED") tags.push("coach:10am_fvg_violated");
  if (inst.noonGate === "NO_NOON_FADE") tags.push("coach:no_noon_fade");
  if (inst.chopTimer.active) tags.push("coach:am_impulse_100bps");
  if (bestInstrument === inst.symbol) tags.push("coach:best_pick");
  return tags;
}

export function formatJournalSummary(snapshot: MarketCoachingSnapshot): string {
  const lines = [
    START_MARKER,
    `### Market Coach Summary (${snapshot.tradeDate})`,
    `- **Routing:** ${snapshot.routing.headline}`,
  ];
  for (const inst of snapshot.instruments) {
    lines.push(
      `- **${inst.symbol}:** ORG ${inst.org.gapBps ?? "—"}bps (${inst.org.gapDir}) | ORB30 ${inst.orb30.rangeBps ?? "—"}bps (${inst.orb30.orb25ExtReject}) | 10am FVG ${inst.fvg10am.status} (MAE ${inst.fvg10am.maeBps ?? "—"}bps) | Noon ${inst.noonGate}`,
    );
  }
  lines.push(END_MARKER);
  return lines.join("\n");
}

function mergeMarkerBlock(
  existingNote: string,
  startMarker: string,
  endMarker: string,
  block: string,
): string {
  const start = existingNote.indexOf(startMarker);
  const end = existingNote.indexOf(endMarker);
  if (start !== -1 && end !== -1 && end > start) {
    const before = existingNote.slice(0, start).trimEnd();
    const after = existingNote.slice(end + endMarker.length).trimStart();
    return [before, block, after].filter(Boolean).join("\n\n");
  }
  return existingNote.trim() ? `${existingNote.trimEnd()}\n\n${block}` : block;
}

export function mergeDayNote(existingNote: string, coachBlock: string): string {
  return mergeMarkerBlock(existingNote, START_MARKER, END_MARKER, coachBlock);
}

export function formatSessionPlanSummary(plan: SessionPlanInput): string {
  const lines = [
    SESSION_PLAN_START,
    `### Pre-Session Plan (${plan.date} · ${plan.session})`,
    `- **Bias:** ${plan.bias}`,
    `- **Account Group:** ${plan.accountGroup}`,
    `- **HTF Target:** ${plan.htfTargetNote}`,
  ];
  if (plan.dolPrice !== undefined && plan.dolPrice !== null && Number.isFinite(plan.dolPrice)) {
    lines.push(`- **DOL Price:** ${plan.dolPrice}`);
  }
  if (plan.keyWalls !== undefined && plan.keyWalls !== null) {
    const wallsText = Array.isArray(plan.keyWalls)
      ? plan.keyWalls.filter(Boolean).join(", ")
      : plan.keyWalls.trim();
    if (wallsText) {
      lines.push(`- **Key Walls:** ${wallsText}`);
    }
  }
  if (
    plan.maxStopBps !== undefined &&
    plan.maxStopBps !== null &&
    Number.isFinite(plan.maxStopBps)
  ) {
    lines.push(`- **Max Stop:** ${plan.maxStopBps} bps`);
  }
  const checksSummary = Array.isArray(plan.checks)
    ? plan.checks.join(", ")
    : Object.entries(plan.checks)
        .map(([k, v]) => `${v ? "[x]" : "[ ]"} ${k}`)
        .join(" · ");
  if (checksSummary) {
    lines.push(`- **Checks:** ${checksSummary}`);
  }
  lines.push(SESSION_PLAN_END);
  return lines.join("\n");
}

export function mergeSessionPlanNote(existingNote: string, planBlock: string): string {
  return mergeMarkerBlock(existingNote, SESSION_PLAN_START, SESSION_PLAN_END, planBlock);
}

export async function saveSessionPlanToJournal(
  plan: SessionPlanInput,
  journalUrl = DEFAULT_JOURNAL_URL,
  fetchFn: typeof fetch = fetch,
): Promise<SessionPlanSaveResult> {
  const encodedDate = encodeURIComponent(plan.date);
  const getRes = await fetchFn(`${journalUrl}/api/journal/${encodedDate}`);
  if (!getRes.ok) {
    throw new Error(`Journal GET ${getRes.status}`);
  }
  const dayData = (await getRes.json()) as { note?: string };
  const mergedNote = mergeSessionPlanNote(
    dayData.note ?? "",
    formatSessionPlanSummary(plan),
  );
  const putRes = await fetchFn(`${journalUrl}/api/journal/${encodedDate}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ note: mergedNote }),
  });
  if (!putRes.ok) {
    throw new Error(`Journal PUT ${putRes.status}`);
  }
  return { saved: true, date: plan.date };
}

export function classifyTradeTimeTags(openedAtIso: string): string[] {
  const dt = DateTime.fromISO(openedAtIso).setZone("America/New_York");
  if (!dt.isValid) return [];
  const hourStr = String(dt.hour).padStart(2, "0");
  const mins = dt.hour * 60 + dt.minute;
  let windowTag = "window:other";
  if (mins >= 9 * 60 + 30 && mins <= 9 * 60 + 59) {
    windowTag = "window:pre_10am";
  } else if (mins >= 10 * 60 && mins <= 11 * 60 + 29) {
    windowTag = "window:am_orb";
  } else if (mins >= 11 * 60 + 30 && mins <= 11 * 60 + 59) {
    windowTag = "window:am_bleed_1130";
  } else if (mins >= 12 * 60 && mins <= 13 * 60 + 29) {
    windowTag = "window:ny_lunch";
  } else if (mins >= 13 * 60 + 30 && mins <= 13 * 60 + 59) {
    windowTag = "window:pm_orb_form";
  } else if (mins >= 14 * 60 && mins <= 15 * 60 + 14) {
    windowTag = "window:pm_orb";
  } else if (mins >= 18 * 60 && mins <= 20 * 60 + 59) {
    windowTag = "window:globex_open";
  } else if (mins >= 21 * 60 && mins <= 22 * 60 + 59) {
    windowTag = "window:asia_early";
  } else if (mins >= 23 * 60 || mins <= 59) {
    windowTag = "window:asia_late_bleed";
  }
  return [`hour_et:${hourStr}`, windowTag];
}

/**
 * Returns the journal calendar dates that can hold trades for the current session.
 * During RTH/morning ET == UTC == CME Globex date (1 date).
 * During Globex evening (18:00–23:59 ET), Trade Journal (UTC) / CME trade date is
 * tomorrow while ET calendar date is today, so both are returned (newest first).
 */
export function resolveActiveJournalDates(now: DateTime = DateTime.now()): string[] {
  const et = now.setZone("America/New_York");
  const etDate = et.toISODate()!;
  const utcDate = now.toUTC().toISODate()!;
  const globexDate = et.hour >= 18 ? et.plus({ days: 1 }).toISODate()! : etDate;
  return Array.from(new Set([globexDate, utcDate, etDate]));
}

export function normalizeNt8ChartSymbol(symbol: string): string {
  const trimmed = symbol.trim();
  const match = /^([A-Z0-9]+?)[FGHJKMNQUVXZ]\d{1,2}$/.exec(trimmed);
  return match ? match[1] : trimmed;
}

function toChartdSymbol(rawSymbol: string): string {
  const base = normalizeNt8ChartSymbol(rawSymbol.trim().split(/\s+/)[0] ?? rawSymbol)
    .toUpperCase()
    .replace(/^\//, "");
  if (base === "NQ" || base === "MNQ" || base === "NQ1") return "/NQ";
  if (base === "ES" || base === "MES" || base === "ES1") return "/ES";
  if (base === "YM" || base === "MYM" || base === "YM1") return "/YM";
  if (base === "RTY" || base === "M2K" || base === "RTY1") return "/RTY";
  if (base === "GC" || base === "MGC") return "/GC";
  if (base === "CL" || base === "MCL") return "/CL";
  return rawSymbol.trim();
}

function parseTradeTags(tagsJson: string | null | undefined): string[] {
  if (!tagsJson) return [];
  try {
    const parsed = JSON.parse(tagsJson);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

export interface JournalSyncResult {
  tradeDate: string;
  tradesMatched: number;
  tagsApplied: Record<string, number>;
  noteUpdated: boolean;
  nt8SyncedAccounts: number;
  ntxSyncedAccounts?: number;
  nt8SyncError?: string;
  screenshotsCaptured: number;
  screenshotsSkipped: number;
  screenshotErrors: string[];
}

async function postBulkTag(
  journalUrl: string,
  fetchFn: typeof fetch,
  keys: string[],
  tag: string,
): Promise<boolean> {
  if (keys.length === 0) return false;
  const res = await fetchFn(`${journalUrl}/api/trades/bulk`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ keys, action: "tag", tag }),
  });
  return res.ok;
}

function resolveNt8BridgeToken(explicitToken?: string | null): string | null {
  if (explicitToken !== undefined) {
    const trimmed = explicitToken?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  const envToken = process.env.NT8_BRIDGE_TOKEN?.trim();
  if (envToken) return envToken;
  const tokenPath =
    process.env.NT8_TOKEN_PATH?.trim() ||
    (process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "Documents", "NinjaTrader 8", "mcp_token.txt")
      : "");
  if (tokenPath && existsSync(tokenPath)) {
    const fileToken = readFileSync(tokenPath, "utf8").trim();
    if (fileToken) return fileToken;
  }
  return null;
}

export async function syncCoachingToJournal(
  snapshot: MarketCoachingSnapshot,
  journalUrl = DEFAULT_JOURNAL_URL,
  fetchFn: typeof fetch = fetch,
  options?: JournalSyncOptions,
): Promise<JournalSyncResult> {
  const syncNt8First = options?.syncNt8First ?? false;
  const captureScreenshots = options?.captureScreenshots ?? false;
  const nt8BridgeUrl =
    options?.nt8BridgeUrl ?? process.env.NT8_BRIDGE_URL ?? DEFAULT_NT8_BRIDGE_URL;

  let nt8SyncedAccounts = 0;
  let ntxSyncedAccounts = 0;
  let nt8SyncError: string | undefined;
  if (syncNt8First) {
    try {
      const syncedByName = new Map<string, string>();
      try {
        const accountsRes = await fetchFn(`${journalUrl}/api/accounts`);
        if (accountsRes.ok) {
          const accountsData = (await accountsRes.json()) as {
            accounts?: Array<{
              id?: string;
              name?: string;
              broker?: string;
              kind?: string;
              archivedAt?: string | null;
            }>;
          };
          for (const a of accountsData.accounts ?? []) {
            if (a.archivedAt || a.kind !== "sync") continue;
            const id = a.id?.trim() ?? "";
            const name = a.name?.trim() ?? "";
            if (id && name) {
              syncedByName.set(name, id);
            }
          }
        }
      } catch {
        // Gracefully treat syncedByName as empty if /api/accounts is unavailable
      }

      const nt8Res = await fetchFn(`${journalUrl}/api/nt8-sync`);
      if (!nt8Res.ok) {
        nt8SyncError = `NT8 sync GET ${nt8Res.status}`;
      } else {
        const nt8Data = (await nt8Res.json()) as {
          accounts?: Array<{ name?: string; realizedPnL?: number }>;
        };
        const ntxActiveIds: string[] = [];
        const nt8OnlyNames: string[] = [];
        for (const a of nt8Data.accounts ?? []) {
          const name = a.name?.trim() ?? "";
          if (!name) continue;
          const syncedId = syncedByName.get(name);
          if (syncedId) {
            if (typeof a.realizedPnL === "number" && a.realizedPnL !== 0 && !ntxActiveIds.includes(syncedId)) {
              ntxActiveIds.push(syncedId);
            }
          } else {
            nt8OnlyNames.push(name);
          }
        }

        for (const id of ntxActiveIds) {
          const actionRes = await fetchFn(
            `${journalUrl}/api/accounts/${encodeURIComponent(id)}/actions`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "sync" }),
            },
          );
          if (actionRes.ok) {
            ntxSyncedAccounts += 1;
          }
        }

        if (nt8OnlyNames.length > 0) {
          const commitRes = await fetchFn(`${journalUrl}/api/nt8-sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              accounts: nt8OnlyNames,
              mode: "commit",
              source: "session",
              acknowledgeWarnings: true,
            }),
          });
          if (commitRes.ok) {
            nt8SyncedAccounts = nt8OnlyNames.length;
          } else {
            nt8SyncError = `NT8 sync POST ${commitRes.status}`;
          }
        }
      }
    } catch (err) {
      nt8SyncError = err instanceof Error ? err.message : String(err);
    }
  }

  const res = await fetchFn(`${journalUrl}/api/journal/${snapshot.tradeDate}`);
  if (!res.ok) {
    throw new Error(`Journal GET ${res.status}`);
  }
  const dayData = (await res.json()) as {
    trades?: JournalTradeRow[];
    note?: string;
  };
  const seenKeys = new Set<string>();
  const trades: JournalTradeRow[] = [];
  for (const t of dayData.trades ?? []) {
    if (t.key && seenKeys.has(t.key)) continue;
    if (t.key) seenKeys.add(t.key);
    trades.push(t);
  }
  let activeNoteDate = snapshot.tradeDate;
  let activeNoteText = dayData.note ?? "";
  for (const extraDate of options?.extraTradeDates ?? []) {
    if (!extraDate || extraDate === snapshot.tradeDate) continue;
    try {
      const extraRes = await fetchFn(`${journalUrl}/api/journal/${encodeURIComponent(extraDate)}`);
      if (!extraRes.ok) continue;
      const extraData = (await extraRes.json()) as {
        trades?: JournalTradeRow[];
        note?: string;
      };
      const extraTrades = extraData.trades ?? [];
      if (trades.length === 0 && extraTrades.length > 0) {
        activeNoteDate = extraDate;
        activeNoteText = extraData.note ?? "";
      }
      for (const t of extraTrades) {
        if (t.key && seenKeys.has(t.key)) continue;
        if (t.key) seenKeys.add(t.key);
        trades.push(t);
      }
    } catch {
      // Ignore transient errors on secondary Globex date lookups
    }
  }
  const tagsApplied: Record<string, number> = {};
  let tradesMatched = 0;

  for (const inst of snapshot.instruments) {
    const roots = SYMBOL_ROOTS[inst.symbol] ?? [inst.symbol];
    const keys = trades
      .filter((t) => t.key && t.symbol && roots.some((r) => t.symbol!.toUpperCase().startsWith(r)))
      .map((t) => t.key!);
    if (keys.length === 0) continue;
    tradesMatched += keys.length;
    for (const tag of tagsForInstrument(inst, snapshot.routing.bestInstrument)) {
      if (await postBulkTag(journalUrl, fetchFn, keys, tag)) {
        tagsApplied[tag] = (tagsApplied[tag] ?? 0) + keys.length;
      }
    }
  }

  const timeTagBuckets = new Map<string, string[]>();
  for (const t of trades) {
    if (!t.key || !t.openedAt || !t.closedAt) continue;
    for (const tag of classifyTradeTimeTags(t.openedAt)) {
      const bucket = timeTagBuckets.get(tag) ?? [];
      if (!bucket.includes(t.key)) bucket.push(t.key);
      timeTagBuckets.set(tag, bucket);
    }
  }
  for (const [tag, keys] of timeTagBuckets) {
    if (await postBulkTag(journalUrl, fetchFn, keys, tag)) {
      tagsApplied[tag] = (tagsApplied[tag] ?? 0) + keys.length;
    }
  }

  // Best-effort Entry Location Auto-Tagging (pd_zone:* and keltner:*) for closed
  // trades within the last 6 days. Never fails sync if chartd is offline.
  const chartdUrl = options?.chartdUrl ?? process.env.CHARTD_URL ?? DEFAULT_CHARTD_URL;
  const nowMs = options?.nowMs ?? Date.now();
  const SIX_DAYS_MS = 6 * 86_400_000;
  const locationTagBuckets = new Map<string, string[]>();
  for (const t of trades) {
    if (!t.key || !t.symbol || !t.openedAt || !t.closedAt) continue;
    const existingTags = parseTradeTags(t.tagsJson);
    if (existingTags.some((tag) => tag.startsWith("pd_zone:"))) continue;
    const openedDt = DateTime.fromISO(t.openedAt);
    if (!openedDt.isValid) continue;
    const openedMs = openedDt.toMillis();
    if (Math.abs(nowMs - openedMs) > SIX_DAYS_MS) continue;
    try {
      const chartdSym = toChartdSymbol(t.symbol);
      const bars15s = await fetchChartdBars(
        chartdSym,
        "15s",
        240,
        chartdUrl,
        fetchFn,
        { toMs: openedMs + 15_000 },
      );
      if (bars15s.length === 0) continue;
      const entryPrice =
        t.avgEntry ?? t.entryPrice ?? bars15s[bars15s.length - 1]!.close;
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;
      const locTags = classifyEntryLocationTags(bars15s, entryPrice, t.direction).filter(
        (tag) => tag.startsWith("pd_zone:") || tag.startsWith("keltner:"),
      );
      for (const tag of locTags) {
        const bucket = locationTagBuckets.get(tag) ?? [];
        if (!bucket.includes(t.key)) bucket.push(t.key);
        locationTagBuckets.set(tag, bucket);
      }
    } catch {
      // Best-effort only: ignore chartd errors
    }
  }
  for (const [tag, keys] of locationTagBuckets) {
    if (await postBulkTag(journalUrl, fetchFn, keys, tag)) {
      tagsApplied[tag] = (tagsApplied[tag] ?? 0) + keys.length;
    }
  }

  let screenshotsCaptured = 0;
  let screenshotsSkipped = 0;
  const screenshotErrors: string[] = [];
  if (captureScreenshots) {
    let cachedToken: string | null | undefined;
    for (const t of trades) {
      if (!t.key || !t.symbol || !t.openedAt || !t.closedAt) continue;
      try {
        const attRes = await fetchFn(
          `${journalUrl}/api/attachments?type=trade&id=${encodeURIComponent(t.key)}`,
        );
        if (attRes.ok) {
          const attData = (await attRes.json()) as {
            attachments?: Array<{ name?: string }>;
          };
          if (attData.attachments?.some((a) => a.name?.startsWith("nt8-chart-"))) {
            screenshotsSkipped += 1;
            continue;
          }
        }
        if (cachedToken === undefined) {
          cachedToken = resolveNt8BridgeToken(options?.nt8BridgeToken);
        }
        if (!cachedToken) {
          screenshotErrors.push("NT8 bridge token not configured");
          break;
        }
        const chartBody: Record<string, unknown> = {
          symbol: normalizeNt8ChartSymbol(t.symbol),
          entryTime: t.openedAt,
          exitTime: t.closedAt,
          restoreView: true,
          width: 1280,
          height: 720,
        };
        if (t.stopLoss !== null && t.stopLoss !== undefined) {
          chartBody.stopPrice = t.stopLoss;
        }
        if (t.profitTarget !== null && t.profitTarget !== undefined) {
          chartBody.targetPrice = t.profitTarget;
        }
        const chartRes = await fetchFn(`${nt8BridgeUrl}/api/chart/trade`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${cachedToken}`,
          },
          body: JSON.stringify(chartBody),
        });
        if (!chartRes.ok) {
          screenshotErrors.push(`${t.key}: NT8 bridge HTTP ${chartRes.status}`);
          continue;
        }
        const chartData = (await chartRes.json()) as {
          success?: boolean;
          base64?: string;
          error?: string;
          captureError?: string;
        };
        if (!chartData.success || !chartData.base64) {
          screenshotErrors.push(
            `${t.key}: ${chartData.captureError ?? chartData.error ?? "capture failed"}`,
          );
          continue;
        }
        const pngBytes = Buffer.from(chartData.base64, "base64");
        const safeSymbol = t.symbol.replace(/[^a-zA-Z0-9_-]+/g, "_");
        const safeKey = t.key.replace(/[^a-zA-Z0-9_-]+/g, "_");
        const form = new FormData();
        form.append("type", "trade");
        form.append("id", t.key);
        form.append(
          "file",
          new Blob([new Uint8Array(pngBytes)], { type: "image/png" }),
          `nt8-chart-${safeSymbol}-${safeKey}.png`,
        );
        const uploadRes = await fetchFn(`${journalUrl}/api/attachments`, {
          method: "POST",
          body: form,
        });
        if (uploadRes.ok) {
          screenshotsCaptured += 1;
        } else {
          screenshotErrors.push(`${t.key}: attachment upload HTTP ${uploadRes.status}`);
        }
      } catch (err) {
        screenshotErrors.push(
          `${t.key}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const mergedNote = mergeDayNote(activeNoteText, formatJournalSummary(snapshot));
  const noteRes = await fetchFn(`${journalUrl}/api/journal/${encodeURIComponent(activeNoteDate)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ note: mergedNote }),
  });

  return {
    tradeDate: activeNoteDate,
    tradesMatched,
    tagsApplied,
    noteUpdated: noteRes.ok,
    nt8SyncedAccounts,
    ...(ntxSyncedAccounts > 0 ? { ntxSyncedAccounts } : {}),
    ...(nt8SyncError ? { nt8SyncError } : {}),
    screenshotsCaptured,
    screenshotsSkipped,
    screenshotErrors,
  };
}

export async function recordTradeGate(
  input: TradeGateInput,
  journalUrl = DEFAULT_JOURNAL_URL,
  fetchFn: typeof fetch = fetch,
): Promise<TradeGateResult> {
  const encodedKey = encodeURIComponent(input.tradeKey);
  let rulesRecorded = 0;
  for (const { key, label } of TRADE_GATE_RULES) {
    const res = await fetchFn(`${journalUrl}/api/trades/${encodedKey}/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rule: label, followed: input.gates[key] }),
    });
    if (res.ok) rulesRecorded += 1;
  }

  const score = [
    input.gates.windowOk,
    input.gates.htfTargetNamed,
    input.gates.cleanStop,
  ].filter(Boolean).length;

  const candidateTags = [`gate:${score}of3`];
  const model = input.modelTag?.trim();
  if (model) {
    candidateTags.push(model.startsWith("model:") ? model : `model:${model}`);
  }
  const honesty = input.honestyTag?.trim();
  if (honesty) {
    candidateTags.push(honesty.startsWith("honesty:") ? honesty : `honesty:${honesty}`);
  }

  const tagsApplied: string[] = [];
  for (const tag of candidateTags) {
    if (await postBulkTag(journalUrl, fetchFn, [input.tradeKey], tag)) {
      tagsApplied.push(tag);
    }
  }

  return {
    tradeKey: input.tradeKey,
    score,
    tagsApplied,
    rulesRecorded,
  };
}

export async function fetchRecentJournalTrades(
  date?: string,
  journalUrl = DEFAULT_JOURNAL_URL,
  fetchFn: typeof fetch = fetch,
  now: DateTime = DateTime.now(),
): Promise<{ date: string; trades: RecentJournalTrade[] }> {
  const datesToQuery = date?.trim()
    ? [date.trim()]
    : resolveActiveJournalDates(now);
  const seenKeys = new Set<string>();
  const trades: RecentJournalTrade[] = [];
  let firstSuccessDate: string | null = null;
  let lastError: Error | null = null;

  for (const d of datesToQuery) {
    const res = await fetchFn(`${journalUrl}/api/journal/${encodeURIComponent(d)}`);
    if (!res.ok) {
      lastError = new Error(`Journal GET ${res.status}`);
      continue;
    }
    if (!firstSuccessDate) firstSuccessDate = d;
    const data = (await res.json()) as { trades?: JournalTradeRow[] };
    for (const t of data.trades ?? []) {
      if (!t.key || !t.symbol || !t.closedAt || seenKeys.has(t.key)) continue;
      seenKeys.add(t.key);
      let tags: string[] = [];
      if (t.tagsJson) {
        try {
          const parsed = JSON.parse(t.tagsJson);
          if (Array.isArray(parsed)) {
            tags = parsed.filter((x): x is string => typeof x === "string");
          }
        } catch {
          tags = [];
        }
      }
      trades.push({
        key: t.key,
        symbol: t.symbol,
        direction: t.direction ?? null,
        netPnl: typeof t.netPnl === "number" ? t.netPnl : null,
        openedAt: t.openedAt ?? null,
        closedAt: t.closedAt,
        reviewedAt: t.reviewedAt ?? null,
        tags,
      });
    }
  }
  if (!firstSuccessDate && lastError) {
    throw lastError;
  }
  trades.sort((a, b) => b.closedAt.localeCompare(a.closedAt));
  return { date: firstSuccessDate ?? datesToQuery[0], trades };
}
