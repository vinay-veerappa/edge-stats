import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import {
  classifyTradeTimeTags,
  fetchRecentJournalTrades,
  mergeDayNote,
  normalizeNt8ChartSymbol,
  recordTradeGate,
  resolveActiveJournalDates,
  syncCoachingToJournal,
  tagsForInstrument,
} from "../src/coaching/journalSync";
import type { InstrumentCoachState, MarketCoachingSnapshot } from "../src/coaching/scanner";

const baseInst: InstrumentCoachState = {
  symbol: "YM1",
  tradeDate: "2026-11-13",
  asOfEt: "15:59",
  lastPrice: 52500,
  org: {
    priorClose: 52300,
    rthOpen: 52512,
    gapBps: 40.5,
    gapDir: "UP",
    orgInto30m: false,
    orgAway30m: true,
    gapFilled: false,
  },
  orb30: {
    ready: true,
    high: 52600,
    low: 52360,
    mid: 52480,
    rangeBps: 46,
    ext25Up: 52660,
    ext25Down: 52300,
    orb25ExtReject: "BULL_REJ",
    extremeLockedEarly: false,
    orbMidTouchedAfter1000: false,
  },
  fvg10am: {
    status: "HELD",
    direction: "BULL",
    formedAtEt: "10:15",
    zoneLow: 52400,
    zoneHigh: 52450,
    touched: true,
    maeBps: 3.4,
    stopFit10bps: true,
  },
  q3Astra: {
    activeQuarter: "OUTSIDE",
    cycleLabel: null,
    lunchGated: false,
    tmso: null,
    nearestDttAnchor: null,
    ifvgConfirmed: null,
  },
  noonGate: "NO_NOON_FADE",
  chopTimer: {
    active: true,
    amRangeBps: 140,
    minsSinceAmExtreme: 100,
    phase: "BREAKOUT_WATCH_95M_PLUS",
  },
};

describe("coaching/journalSync", () => {
  it("builds deterministic coach tags", () => {
    const tags = tagsForInstrument(baseInst, "YM1");
    expect(tags).toEqual([
      "coach:org_away_30m",
      "coach:orb25_ext_rej",
      "coach:10am_fvg_held",
      "coach:no_noon_fade",
      "coach:am_impulse_100bps",
      "coach:best_pick",
    ]);
  });

  it("preserves existing user notes while replacing only the Market Coach block", () => {
    const existing = "My own morning thoughts.\n\n<!-- MARKET_COACH_START -->\nOLD\n<!-- MARKET_COACH_END -->\n\nClosing thoughts.";
    const updated = mergeDayNote(existing, "<!-- MARKET_COACH_START -->\nNEW\n<!-- MARKET_COACH_END -->");
    expect(updated).toContain("My own morning thoughts.");
    expect(updated).toContain("Closing thoughts.");
    expect(updated).toContain("NEW");
    expect(updated).not.toContain("OLD");
  });

  it("classifies ET time windows accurately", () => {
    // 2026-11-13 is EST (UTC-5)
    expect(classifyTradeTimeTags("2026-11-13T09:45:00-05:00")).toEqual([
      "hour_et:09",
      "window:pre_10am",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T15:05:00.000Z")).toEqual([
      "hour_et:10",
      "window:am_orb",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T11:40:00-05:00")).toEqual([
      "hour_et:11",
      "window:am_bleed_1130",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T12:30:00-05:00")).toEqual([
      "hour_et:12",
      "window:ny_lunch",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T13:45:00-05:00")).toEqual([
      "hour_et:13",
      "window:pm_orb_form",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T14:20:00-05:00")).toEqual([
      "hour_et:14",
      "window:pm_orb",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T21:30:00-05:00")).toEqual([
      "hour_et:21",
      "window:asia_early",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T23:15:00-05:00")).toEqual([
      "hour_et:23",
      "window:asia_late_bleed",
    ]);
    expect(classifyTradeTimeTags("2026-11-14T00:30:00-05:00")).toEqual([
      "hour_et:00",
      "window:asia_late_bleed",
    ]);
    expect(classifyTradeTimeTags("2026-11-13T15:45:00-05:00")).toEqual([
      "hour_et:15",
      "window:other",
    ]);
  });

  it("syncs NT8 accounts, tags time windows, skips existing screenshots, and uploads new chart PNGs", async () => {
    const snapshot: MarketCoachingSnapshot = {
      tradeDate: "2026-11-13",
      evaluatedAtUtc: "2026-11-13T16:00:00.000Z",
      instruments: [baseInst],
      routing: {
        bestInstrument: "YM1",
        avoidInstruments: [],
        headline: "Focus YM1",
        reasons: ["Clean 10am FVG"],
      },
    };

    const calls: Array<{ url: string; method: string; body?: unknown; headers?: Record<string, string> }> = [];
    let uploadedForm: FormData | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      let parsedBody: unknown = init?.body;
      if (typeof init?.body === "string") {
        parsedBody = JSON.parse(init.body);
      } else if (init?.body instanceof FormData) {
        uploadedForm = init.body;
      }
      calls.push({ url, method, body: parsedBody, headers });

      if (url.endsWith("/api/nt8-sync") && method === "GET") {
        return new Response(JSON.stringify({ accounts: [{ name: "Sim101" }] }), { status: 200 });
      }
      if (url.endsWith("/api/nt8-sync") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/journal/2026-11-13") && method === "GET") {
        return new Response(
          JSON.stringify({
            note: "Existing note.",
            trades: [
              {
                key: "T-SKIP",
                symbol: "MYM 12-26",
                openedAt: "2026-11-13T10:05:00-05:00",
                closedAt: "2026-11-13T10:20:00-05:00",
                stopLoss: null,
                profitTarget: null,
              },
              {
                key: "T-CAPTURE",
                symbol: "MYM 12-26",
                openedAt: "2026-11-13T10:30:00-05:00",
                closedAt: "2026-11-13T10:45:00-05:00",
                stopLoss: 52400,
                profitTarget: 52600,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/attachments?type=trade&id=T-SKIP")) {
        return new Response(
          JSON.stringify({
            attachments: [{ id: "att-1", name: "nt8-chart-MYM_12-26-T-SKIP.png", mime: "image/png", size: 120 }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/attachments?type=trade&id=T-CAPTURE")) {
        return new Response(JSON.stringify({ attachments: [] }), { status: 200 });
      }
      if (url === "http://localhost:7890/api/chart/trade" && method === "POST") {
        return new Response(
          JSON.stringify({
            success: true,
            base64: Buffer.from("fake-png-bytes").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/attachments") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/trades/bulk") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/journal/2026-11-13") && method === "PUT") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const result = await syncCoachingToJournal(snapshot, "http://127.0.0.1:3300", mockFetch, {
      syncNt8First: true,
      captureScreenshots: true,
      nt8BridgeToken: "secret-bridge-token",
    });

    expect(result.nt8SyncedAccounts).toBe(1);
    expect(result.nt8SyncError).toBeUndefined();
    expect(result.tradesMatched).toBe(2);
    expect(result.tagsApplied["hour_et:10"]).toBe(2);
    expect(result.tagsApplied["window:am_orb"]).toBe(2);
    expect(result.tagsApplied["coach:best_pick"]).toBe(2);
    expect(result.screenshotsSkipped).toBe(1);
    expect(result.screenshotsCaptured).toBe(1);
    expect(result.screenshotErrors).toEqual([]);
    expect(result.noteUpdated).toBe(true);

    const nt8CommitCall = calls.find((c) => c.url.endsWith("/api/nt8-sync") && c.method === "POST");
    expect(nt8CommitCall?.body).toEqual({
      accounts: ["Sim101"],
      mode: "commit",
      source: "session",
      acknowledgeWarnings: true,
    });

    const chartCall = calls.find((c) => c.url === "http://localhost:7890/api/chart/trade");
    expect(chartCall?.headers?.Authorization).toBe("Bearer secret-bridge-token");
    expect(chartCall?.body).toEqual({
      symbol: "MYM 12-26",
      entryTime: "2026-11-13T10:30:00-05:00",
      exitTime: "2026-11-13T10:45:00-05:00",
      stopPrice: 52400,
      targetPrice: 52600,
      restoreView: true,
      width: 1280,
      height: 720,
    });

    expect(uploadedForm).not.toBeNull();
    expect(uploadedForm!.get("type")).toBe("trade");
    expect(uploadedForm!.get("id")).toBe("T-CAPTURE");
    const file = uploadedForm!.get("file") as File;
    expect(file.name).toBe("nt8-chart-MYM_12-26-T-CAPTURE.png");
    expect(file.type).toBe("image/png");
  });

  it("degrades cleanly when NT8 sync and chart bridge are offline", async () => {
    const snapshot: MarketCoachingSnapshot = {
      tradeDate: "2026-11-13",
      evaluatedAtUtc: "2026-11-13T16:00:00.000Z",
      instruments: [baseInst],
      routing: {
        bestInstrument: "YM1",
        avoidInstruments: [],
        headline: "Focus YM1",
        reasons: [],
      },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/nt8-sync")) {
        throw new Error("ECONNREFUSED nt8-sync");
      }
      if (url.endsWith("/api/journal/2026-11-13") && method === "GET") {
        return new Response(
          JSON.stringify({
            note: "",
            trades: [
              {
                key: "T-OFFLINE",
                symbol: "MYM 12-26",
                openedAt: "2026-11-13T14:05:00-05:00",
                closedAt: "2026-11-13T14:15:00-05:00",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/attachments?type=trade")) {
        return new Response(JSON.stringify({ attachments: [] }), { status: 200 });
      }
      if (url === "http://localhost:7890/api/chart/trade") {
        throw new Error("ECONNREFUSED chart bridge");
      }
      if (url.endsWith("/api/trades/bulk") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/journal/2026-11-13") && method === "PUT") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const result = await syncCoachingToJournal(snapshot, "http://127.0.0.1:3300", mockFetch, {
      syncNt8First: true,
      captureScreenshots: true,
      nt8BridgeToken: "secret-bridge-token",
    });

    expect(result.nt8SyncedAccounts).toBe(0);
    expect(result.nt8SyncError).toContain("ECONNREFUSED nt8-sync");
    expect(result.screenshotsCaptured).toBe(0);
    expect(result.screenshotErrors).toEqual(["T-OFFLINE: ECONNREFUSED chart bridge"]);
    expect(result.tagsApplied["window:pm_orb"]).toBe(1);
    expect(result.noteUpdated).toBe(true);
  });

  it("records the 3-step trade gate rules and applies score, model, and honesty tags", async () => {
    const rulePosts: Array<{ url: string; body: unknown }> = [];
    const tagPosts: Array<{ url: string; body: unknown }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.includes("/rules")) {
        rulePosts.push({ url, body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/trades/bulk")) {
        tagPosts.push({ url, body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await recordTradeGate(
      {
        tradeKey: "TRD/123",
        gates: {
          windowOk: true,
          htfTargetNamed: true,
          cleanStop: true,
        },
        modelTag: "am_orb_fvg",
        honestyTag: "clean",
      },
      "http://127.0.0.1:3300",
      mockFetch,
    );

    expect(res).toEqual({
      tradeKey: "TRD/123",
      score: 3,
      tagsApplied: ["gate:3of3", "model:am_orb_fvg", "honesty:clean"],
      rulesRecorded: 3,
    });
    expect(rulePosts).toEqual([
      {
        url: "http://127.0.0.1:3300/api/trades/TRD%2F123/rules",
        body: { rule: "1. Planned Window (Before Entry)", followed: true },
      },
      {
        url: "http://127.0.0.1:3300/api/trades/TRD%2F123/rules",
        body: { rule: "2. Zoomed Out & HTF Target Named (At Entry)", followed: true },
      },
      {
        url: "http://127.0.0.1:3300/api/trades/TRD%2F123/rules",
        body: { rule: "3. Clean Hard Stop / Declared Boundary (In Trade)", followed: true },
      },
    ]);
    expect(tagPosts).toEqual([
      {
        url: "http://127.0.0.1:3300/api/trades/bulk",
        body: { keys: ["TRD/123"], action: "tag", tag: "gate:3of3" },
      },
      {
        url: "http://127.0.0.1:3300/api/trades/bulk",
        body: { keys: ["TRD/123"], action: "tag", tag: "model:am_orb_fvg" },
      },
      {
        url: "http://127.0.0.1:3300/api/trades/bulk",
        body: { keys: ["TRD/123"], action: "tag", tag: "honesty:clean" },
      },
    ]);
  });

  it("fetches recent closed trades sorted newest first with parsed tags", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          trades: [
            {
              key: "T-OPEN",
              symbol: "MNQ 12-26",
              openedAt: "2026-11-13T15:00:00Z",
              closedAt: null,
              tagsJson: null,
            },
            {
              key: "T-1",
              symbol: "MNQ 12-26",
              direction: "LONG",
              netPnl: 120,
              openedAt: "2026-11-13T15:05:00Z",
              closedAt: "2026-11-13T15:10:00Z",
              reviewedAt: null,
              tagsJson: '["window:am_orb","gate:3of3"]',
            },
            {
              key: "T-2",
              symbol: "MES 12-26",
              direction: "SHORT",
              netPnl: -45,
              openedAt: "2026-11-13T19:05:00Z",
              closedAt: "2026-11-13T19:12:00Z",
              reviewedAt: "2026-11-13T19:15:00Z",
              tagsJson: '["window:pm_orb"]',
            },
          ],
        }),
        { status: 200 },
      );

    const out = await fetchRecentJournalTrades("2026-11-13", "http://127.0.0.1:3300", mockFetch);
    expect(out.date).toBe("2026-11-13");
    expect(out.trades.map((t) => t.key)).toEqual(["T-2", "T-1"]);
    expect(out.trades[0]?.tags).toEqual(["window:pm_orb"]);
    expect(out.trades[1]?.tags).toEqual(["window:am_orb", "gate:3of3"]);
  });

  it("resolves both Globex/UTC date and ET date during evening session and tags globex_open", async () => {
    // 2026-12-06 20:56 ET = 2026-12-07 01:56 UTC
    const eveningEt = DateTime.fromISO("2026-12-07T01:56:00.000Z");
    expect(resolveActiveJournalDates(eveningEt)).toEqual(["2026-12-07", "2026-12-06"]);
    expect(classifyTradeTimeTags("2026-12-07T01:52:49.091Z")).toEqual([
      "hour_et:20",
      "window:globex_open",
    ]);

    // Mid-day RTH: ET == UTC == Globex -> single date
    const rthEt = DateTime.fromISO("2026-12-07T15:30:00.000Z");
    expect(resolveActiveJournalDates(rthEt)).toEqual(["2026-12-07"]);

    const queriedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      queriedUrls.push(url);
      if (url.endsWith("/api/journal/2026-12-07")) {
        return new Response(
          JSON.stringify({
            trades: [
              {
                key: "T-GLOBEX",
                symbol: "MNQ",
                direction: "short",
                netPnl: 53,
                openedAt: "2026-12-07T01:52:49.091Z",
                closedAt: "2026-12-07T01:54:51.999Z",
                tagsJson: '["hour_et:20","window:globex_open"]',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ trades: [] }), { status: 200 });
    };

    const out = await fetchRecentJournalTrades(undefined, "http://127.0.0.1:3300", mockFetch, eveningEt);
    expect(queriedUrls).toEqual([
      "http://127.0.0.1:3300/api/journal/2026-12-07",
      "http://127.0.0.1:3300/api/journal/2026-12-06",
    ]);
    expect(out.date).toBe("2026-12-07");
    expect(out.trades.map((t) => t.key)).toEqual(["T-GLOBEX"]);
  });

  it("normalizes compact futures contract codes for NT8 chart capture while leaving spaced or root symbols intact", () => {
    expect(normalizeNt8ChartSymbol("MNQZ6")).toBe("MNQ");
    expect(normalizeNt8ChartSymbol("MESZ6")).toBe("MES");
    expect(normalizeNt8ChartSymbol("NQZ6")).toBe("NQ");
    expect(normalizeNt8ChartSymbol("ESZ6")).toBe("ES");
    expect(normalizeNt8ChartSymbol("MYMZ6")).toBe("MYM");
    expect(normalizeNt8ChartSymbol("MGCZ6")).toBe("MGC");
    expect(normalizeNt8ChartSymbol("MCLZ6")).toBe("MCL");
    expect(normalizeNt8ChartSymbol("M2KZ6")).toBe("M2K");
    expect(normalizeNt8ChartSymbol("NQH27")).toBe("NQ");
    expect(normalizeNt8ChartSymbol("MNQ 12-26")).toBe("MNQ 12-26");
    expect(normalizeNt8ChartSymbol("MNQ")).toBe("MNQ");
    expect(normalizeNt8ChartSymbol("MYM 12-26")).toBe("MYM 12-26");
  });

  it("routes active broker-synced accounts to /api/accounts/:id/actions and non-synced accounts to /api/nt8-sync", async () => {
    const snapshot: MarketCoachingSnapshot = {
      tradeDate: "2026-11-13",
      evaluatedAtUtc: "2026-11-13T16:00:00.000Z",
      instruments: [baseInst],
      routing: {
        bestInstrument: "YM1",
        avoidInstruments: [],
        headline: "Focus YM1",
        reasons: [],
      },
    };

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/api/accounts") && method === "GET") {
        return new Response(
          JSON.stringify({
            accounts: [
              {
                id: "SRBNs10RyZ2C",
                name: "VVEER604011727091",
                broker: "ntx",
                kind: "sync",
                archivedAt: null,
              },
              {
                id: "IDLE_ACC_ID",
                name: "APEX_IDLE",
                broker: "ntx",
                kind: "sync",
                archivedAt: null,
              },
              {
                id: "SIM_ACC_ID",
                name: "Sim101",
                broker: "ninjatrader",
                kind: "import",
                archivedAt: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/nt8-sync") && method === "GET") {
        return new Response(
          JSON.stringify({
            accounts: [
              { name: "VVEER604011727091", realizedPnL: 47.36 },
              { name: "APEX_IDLE", realizedPnL: 0 },
              { name: "Sim101", realizedPnL: -49.5 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/accounts/SRBNs10RyZ2C/actions") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/nt8-sync") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/journal/2026-11-13") && method === "GET") {
        return new Response(JSON.stringify({ note: "", trades: [] }), { status: 200 });
      }
      if (url.endsWith("/api/journal/2026-11-13") && method === "PUT") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const result = await syncCoachingToJournal(snapshot, "http://127.0.0.1:3300", mockFetch, {
      syncNt8First: true,
    });

    expect(result.ntxSyncedAccounts).toBe(1);
    expect(result.nt8SyncedAccounts).toBe(1);
    expect(result.nt8SyncError).toBeUndefined();

    const actionCalls = calls.filter((c) => c.url.includes("/actions") && c.method === "POST");
    expect(actionCalls).toEqual([
      {
        url: "http://127.0.0.1:3300/api/accounts/SRBNs10RyZ2C/actions",
        method: "POST",
        body: { action: "sync" },
      },
    ]);

    const nt8PostCalls = calls.filter((c) => c.url.endsWith("/api/nt8-sync") && c.method === "POST");
    expect(nt8PostCalls).toEqual([
      {
        url: "http://127.0.0.1:3300/api/nt8-sync",
        method: "POST",
        body: {
          accounts: ["Sim101"],
          mode: "commit",
          source: "session",
          acknowledgeWarnings: true,
        },
      },
    ]);
  });
});
