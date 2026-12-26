/*
  `edgestats serve`: the local API + dashboard host. Localhost by default;
  there are no accounts and no cloud because there is no server side to any
  of this. The dashboard is a static build served from packages/web/dist
  when present; the API is the same core surface the MCP server exposes.
*/
import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import {
  DslSyntaxError,
  QueryError,
  SESSION_BARS_MAX_CONTEXT,
  createEdgeSnapshot,
  describeRegistry,
  deriveDailyForSymbol,
  detectLiveProfilerContext,
  ensureDailyTables,
  evaluateMarketCoaching,
  fetchLiveLocationSnapshot,
  fetchRecentJournalTrades,
  freshness,
  getEdgeSnapshot,
  getSessionBars,
  getSessions,
  listAdapters,
  listCoachModules,
  listEdgeSnapshots,
  readLiveState,
  recordTradeGate,
  resolveActiveJournalDates,
  runCandleProjection,
  runCandleScienceSuite,
  runMtfCandleProjection,
  syncEventsIntoStore,
  runPreset,
  runProfilerPriceModel,
  runProfilerSuite,
  runQuery,
  saveSessionPlanToJournal,
  setCoachModuleEnabled,
  startSchwabHubFeed,
  syncCoachingToJournal,
  type CandleProjectionRequest,
  type CandleScienceTf,
  type CsDimName,
  type HuntDirection,
  type MtfCandleProjectionRequest,
  type ProfilerSuiteRequest,
  type QueryRequest,
} from "@luxalgo/edge-stats";
import { z } from "zod";
import type { CliContext } from "../context";
import { packagedDataRoot } from "../context";

const queryBodySchema = z.object({
  dsl: z.string().optional(),
  ast: z.unknown().optional(),
  symbol: z.string(),
  sessionKey: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  groupBy: z.string().optional(),
  sessionsLimit: z.number().int().optional(),
  force: z.boolean().optional(),
});

const presetBodySchema = z.object({
  presetId: z.string(),
  symbol: z.string(),
  params: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  sessionKey: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  groupBy: z.string().optional(),
  sessionsLimit: z.number().int().optional(),
  force: z.boolean().optional(),
});

const sessionBarsQuerySchema = z.object({
  context: z.coerce.number().int().min(0).max(SESSION_BARS_MAX_CONTEXT).optional(),
});

const tradeGateBodySchema = z.object({
  tradeKey: z.string().min(1),
  gates: z.object({
    windowOk: z.boolean(),
    htfTargetNamed: z.boolean(),
    cleanStop: z.boolean(),
  }),
  modelTag: z.string().optional(),
  honestyTag: z.string().optional(),
});

const locationQuerySchema = z.object({
  symbol: z.string().min(1).default("/NQ"),
  hunt: z.enum(["long", "short", "flat"]).default("flat"),
  dol: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().finite().optional(),
  ),
});

const sessionPlanBodySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  session: z.string().min(1).default("session"),
  bias: z.string().min(1),
  htfTargetNote: z.string().default(""),
  dolPrice: z.number().finite().nullable().optional(),
  keyWalls: z.union([z.string(), z.array(z.string())]).nullable().optional(),
  accountGroup: z.string().min(1),
  maxStopBps: z.number().finite().nonnegative().nullable().optional(),
  checks: z.union([z.record(z.string(), z.boolean()), z.array(z.string())]).default({}),
});

export function buildApp(ctx: CliContext): Hono {
  const app = new Hono();
  app.use(
    "/api/*",
    cors({
      origin: (origin) =>
        origin?.startsWith("http://localhost") || origin?.startsWith("http://127.0.0.1")
          ? origin
          : undefined,
    }),
  );

  app.onError((err, c) => {
    if (err instanceof QueryError) {
      return c.json({ error: err.message, hint: err.hint ?? null }, 400);
    }
    if (err instanceof DslSyntaxError) {
      return c.json(
        { error: err.message, hint: err.hint ?? null, position: err.pos, length: err.len },
        400,
      );
    }
    if (err instanceof z.ZodError) {
      return c.json({ error: "invalid request body", issues: err.issues }, 400);
    }
    console.error(err);
    return c.json({ error: err instanceof Error ? err.message : "internal error" }, 500);
  });

  app.get("/api/health", async (c) =>
    c.json({ ok: true, fingerprint: await ctx.store.fingerprint() }),
  );
  app.get("/api/registry", (c) => {
    const kind = c.req.query("kind") as "field" | "predicate" | "outcome" | undefined;
    return c.json({ entries: describeRegistry(kind) });
  });
  app.get("/api/adapters", (c) =>
    c.json({
      adapters: listAdapters().map((a) => ({
        id: a.id,
        title: a.title,
        doc: a.doc,
        requiresEnv: a.requiresEnv,
      })),
    }),
  );
  app.get("/api/symbols", (c) => c.json({ symbols: ctx.config.symbols }));
  app.get("/api/presets", (c) => c.json({ presets: ctx.presets }));
  app.get("/api/freshness", async (c) => c.json(await freshness(ctx.store, ctx.config)));

  app.post("/api/query", async (c) => {
    const body = queryBodySchema.parse(await c.req.json());
    return c.json(await runQuery(ctx.store, ctx.config, body as QueryRequest));
  });
  app.post("/api/preset", async (c) => {
    const body = presetBodySchema.parse(await c.req.json());
    return c.json(await runPreset(ctx.store, ctx.config, ctx.presets, body));
  });
  app.post("/api/sessions", async (c) => {
    const body = z.object({ ids: z.array(z.string()).max(500) }).parse(await c.req.json());
    return c.json({ sessions: await getSessions(ctx.store, body.ids) });
  });

  // Session view: one session's bars at the store's base timeframe plus the
  // levels the engine derived for it. Reads only the session's own
  // (symbol, tf, year) partition, so history size never enters the cost.
  app.get("/api/sessions/:sessionId/bars", async (c) => {
    const { context } = sessionBarsQuerySchema.parse({ context: c.req.query("context") });
    return c.json(
      await getSessionBars(ctx.store, ctx.config, c.req.param("sessionId"), {
        contextBars: context,
      }),
    );
  });

  // Live Board state: the board writes the 'live_state' meta seam every
  // evaluation pass; absent or unparseable reads as { enabled: false }.
  app.get("/api/live/state", async (c) => c.json(await readLiveState(ctx.store)));

  // Daily Profiler & Candle Science native suites + live context
  const profilerFilterSchema = z.object({
    status: z.string().optional(),
    broken: z.enum(["yes", "no"]).optional(),
  });
  const profilerBodySchema = z.object({
    symbol: z.string(),
    targetSession: z.enum(["asia", "london", "ny1", "ny2", "daily"]).default("ny1"),
    filters: z
      .object({
        asia: profilerFilterSchema,
        london: profilerFilterSchema,
        ny1: profilerFilterSchema,
        ny2: profilerFilterSchema,
        prev_asia: profilerFilterSchema,
        prev_london: profilerFilterSchema,
        prev_ny1: profilerFilterSchema,
        prev_ny2: profilerFilterSchema,
      })
      .partial()
      .optional(),
    p12Scenario: z.string().optional(),
    alnPattern: z.string().optional(),
    brokenBroken: z.boolean().optional(),
    csC1Dir: z.enum(["bull", "bear"]).optional(),
    csC2Dir: z.enum(["bull", "bear"]).optional(),
    whereDsl: z.string().optional(),
    asOfMin: z.number().min(0).max(1440).optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    bucketMinutes: z.union([z.literal(5), z.literal(15), z.literal(30), z.literal(60)]).optional(),
    anchor: z.enum(["prev_close", "daily_open", "session_open"]).optional(),
    sessionScope: z.enum(["session_only", "session_to_eod", "full_day"]).optional(),
  });

  app.get("/api/events/day", async (c) => {
    const raw = (c.req.query("date") ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return c.json({ error: "Query param 'date' must be YYYY-MM-DD" }, 400);
    }
    const rows = await ctx.store.all(
      `SELECT DISTINCT event FROM events WHERE date = DATE '${raw}' ORDER BY event`,
    );
    return c.json({
      date: raw,
      events: rows.map((r) => String(r.event)).filter(Boolean),
    });
  });

  app.post("/api/profiler/suite", async (c) => {
    const body = profilerBodySchema.parse(await c.req.json());
    return c.json(await runProfilerSuite(ctx.store, ctx.config, body as ProfilerSuiteRequest));
  });

  app.post("/api/profiler/price-model", async (c) => {
    const body = profilerBodySchema.parse(await c.req.json());
    return c.json(
      await runProfilerPriceModel(
        ctx.store,
        ctx.config,
        body as ProfilerSuiteRequest & {
          anchor?: "prev_close" | "daily_open" | "session_open";
          sessionScope?: "session_only" | "session_to_eod" | "full_day";
        },
      ),
    );
  });

  const tfEnum = z.enum(["1d", "4h", "3h", "2h", "1h", "30m", "15m"]);

  const csBodySchema = z.object({
    symbol: z.string(),
    tf: tfEnum.optional(),
    dims: z.record(z.string(), z.boolean()).optional(),
    whereDsl: z.string().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
  });

  app.post("/api/candle-science/suite", async (c) => {
    const body = csBodySchema.parse(await c.req.json());
    return c.json(
      await runCandleScienceSuite(ctx.store, ctx.config, {
        ...body,
        dims: body.dims as Partial<Record<CsDimName, boolean>> | undefined,
      }),
    );
  });

  const projectionBodySchema = z.object({
    symbol: z.string(),
    tf: tfEnum.optional(),
    slot: z.string().optional(),
    dow: z.number().int().min(1).max(7).optional(),
    open: z.number().finite().optional(),
    prevHigh: z.number().finite().optional(),
    prevLow: z.number().finite().optional(),
    prevBull: z.boolean().optional(),
    liveHigh: z.number().finite().optional(),
    liveLow: z.number().finite().optional(),
    elapsedFrac: z.number().min(0).max(0.99).optional(),
    mode: z.enum(["standard", "overextension", "full"]).optional(),
    dims: z.record(z.string(), z.boolean()).optional(),
    c2SizeRegime: z.enum(["small", "normal", "large"]).optional(),
    macroFilter: z.enum(["off", "clean", "event_only"]).optional(),
    halfLifeSessions: z.number().min(0).max(5000).optional(),
    volScale: z.boolean().optional(),
    whereDsl: z.string().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    includeRadar: z.boolean().optional(),
    includeDrift: z.boolean().optional(),
    trackN: z.number().int().min(10).max(1000).optional(),
    minN: z.number().int().min(1).max(500).optional(),
  });

  app.post("/api/candle-projection", async (c) => {
    const body = projectionBodySchema.parse(await c.req.json());
    return c.json(
      await runCandleProjection(ctx.store, ctx.config, {
        ...body,
        dims: body.dims as Partial<Record<CsDimName, boolean>> | undefined,
      }),
    );
  });

  const mtfClientAnchorSchema = z.object({
    slotEt: z.string(),
    bucketStartMs: z.number().finite(),
    bucketEndMs: z.number().finite(),
    hasFullBucket: z.boolean(),
    open: z.number().finite(),
    high: z.number().finite(),
    low: z.number().finite(),
    close: z.number().finite(),
    prevHigh: z.number().finite().nullable().optional(),
    prevLow: z.number().finite().nullable().optional(),
    prevBull: z.boolean().nullable().optional(),
  });

  const mtfProjectionBodySchema = z.object({
    symbol: z.string(),
    tfs: z.array(tfEnum).min(1).max(7).optional(),
    halfLifeSessions: z.number().min(0).max(5000).optional(),
    volScale: z.boolean().optional(),
    macroFilter: z.enum(["off", "clean", "event_only"]).optional(),
    minN: z.number().int().min(1).max(500).optional(),
    asOfMs: z.number().finite().optional(),
    liveSpot: z.number().finite().optional(),
    clientAnchors: z.record(z.string(), mtfClientAnchorSchema).optional(),
  });

  app.post("/api/candle-projection/mtf", async (c) => {
    const body = mtfProjectionBodySchema.parse(await c.req.json());
    return c.json(
      await runMtfCandleProjection(ctx.store, ctx.config, {
        ...body,
        clientAnchors: body.clientAnchors as MtfCandleProjectionRequest["clientAnchors"],
      }),
    );
  });

  app.get("/api/candle-projection", async (c) => {
    const q = c.req.query();
    const num = (v?: string) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);
    const bool = (v?: string) => (v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : undefined);
    const req: CandleProjectionRequest = {
      symbol: q.symbol ?? ctx.config.symbols[0]?.symbol ?? "NQ1",
      tf: (q.tf as CandleScienceTf | undefined) ?? "15m",
      slot: q.slot || undefined,
      dow: num(q.dow),
      open: num(q.open),
      prevHigh: num(q.prevHigh),
      prevLow: num(q.prevLow),
      prevBull: bool(q.prevBull),
      liveHigh: num(q.liveHigh),
      liveLow: num(q.liveLow),
      elapsedFrac: num(q.elapsedFrac),
      mode: (q.mode as CandleProjectionRequest["mode"]) ?? "standard",
      c2SizeRegime: q.c2SizeRegime as CandleProjectionRequest["c2SizeRegime"],
      macroFilter: q.macroFilter as CandleProjectionRequest["macroFilter"],
      halfLifeSessions: num(q.halfLifeSessions),
      volScale: bool(q.volScale),
      whereDsl: q.whereDsl || undefined,
      since: q.since || undefined,
      until: q.until || undefined,
      includeRadar: bool(q.includeRadar),
      includeDrift: bool(q.includeDrift),
      trackN: num(q.trackN),
      minN: num(q.minN),
    };
    return c.json(await runCandleProjection(ctx.store, ctx.config, req));
  });

  app.post("/api/daily/derive", async (c) => {
    const body = z
      .object({
        symbols: z.array(z.string()).optional(),
        full: z.boolean().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    const targets = body.symbols?.length
      ? ctx.config.symbols.filter((s) => body.symbols!.includes(s.symbol))
      : ctx.config.symbols;
    const results = [];
    for (const sym of targets) {
      results.push(await deriveDailyForSymbol(ctx.store, sym, { full: body.full }));
    }
    return c.json({ ok: true, results });
  });

  // Journal-ready immutable Snapshot API (POST /api/snapshot, GET /api/snapshot/:id, GET /api/snapshots)
  app.post("/api/snapshot", async (c) => {
    const body = z
      .object({
        symbol: z.string(),
        kind: z.enum(["candle_science", "profiler", "combined"]).optional(),
        tf: z.enum(["1d", "4h", "1h", "15m"]).optional(),
        candleScience: csBodySchema.omit({ symbol: true }).optional(),
        profiler: profilerBodySchema.omit({ symbol: true }).optional(),
        note: z.string().optional(),
      })
      .parse(await c.req.json());
    const snap = await createEdgeSnapshot(ctx.store, ctx.config, {
      symbol: body.symbol,
      kind: body.kind,
      tf: body.tf,
      note: body.note,
      candleScience: body.candleScience
        ? {
            ...body.candleScience,
            dims: body.candleScience.dims as Partial<Record<CsDimName, boolean>> | undefined,
          }
        : undefined,
      profiler: body.profiler as Omit<ProfilerSuiteRequest, "symbol"> | undefined,
    });
    return c.json(snap);
  });

  app.get("/api/snapshot/:id", async (c) => {
    const snap = await getEdgeSnapshot(ctx.store, c.req.param("id"));
    if (!snap) return c.json({ error: "snapshot not found" }, 404);
    return c.json(snap);
  });

  app.get("/api/snapshots", async (c) => {
    const symbol = c.req.query("symbol");
    const tradeDate = c.req.query("tradeDate");
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    return c.json({ snapshots: await listEdgeSnapshots(ctx.store, { symbol, tradeDate, limit }) });
  });

  app.get("/api/live/context", async (c) => {
    await ensureDailyTables(ctx.store);
    const sym = c.req.query("symbol") ?? ctx.config.symbols[0]?.symbol ?? "NQ1";
    const safeSym = sym.replaceAll("'", "''");
    const latestDay = await detectLiveProfilerContext(ctx.store, ctx.config, sym);
    const latestCs = await ctx.store.one(`
      SELECT CAST(trade_date AS VARCHAR) AS tradeDate,
             c1_o, c1_h, c1_l, c1_c, c2_o, c2_h, c2_l, c2_c, c3_o,
             sig_mask AS sigMask, c1_dir AS c1Dir, c2_dir AS c2Dir
      FROM cs_candles
      WHERE symbol = '${safeSym}' AND tf = '1d'
      ORDER BY bar_ts DESC
      LIMIT 1
    `);
    return c.json({ symbol: sym, daily: latestDay, candleScience: latestCs ?? null });
  });

  // Phase 2 Market Coaching: cross-instrument setup scanner + EdgeStats conditioning.
  let liveCoachingCache: { expiresAt: number; value: Awaited<ReturnType<typeof evaluateMarketCoaching>> } | null = null;
  let liveCoachingInFlight: Promise<Awaited<ReturnType<typeof evaluateMarketCoaching>>> | null = null;
  const getLiveMarketCoaching = () => {
    const now = Date.now();
    if (liveCoachingCache && liveCoachingCache.expiresAt > now) {
      return Promise.resolve(liveCoachingCache.value);
    }
    if (liveCoachingInFlight) {
      return liveCoachingInFlight;
    }
    liveCoachingInFlight = evaluateMarketCoaching(ctx.store, ctx.config)
      .then((value) => {
        liveCoachingCache = { expiresAt: Date.now() + 2000, value };
        return value;
      })
      .finally(() => {
        liveCoachingInFlight = null;
      });
    return liveCoachingInFlight;
  };

  app.get("/api/coaching/live", async (c) =>
    c.json(await getLiveMarketCoaching()),
  );
  app.get("/api/coaching/replay", async (c) => {
    const tradeDate = c.req.query("date");
    return c.json(
      await evaluateMarketCoaching(ctx.store, ctx.config, tradeDate ? { tradeDate } : undefined),
    );
  });
  app.post("/api/coaching/journal-sync", async (c) => {
    const tradeDate = c.req.query("date");
    const captureScreenshots = c.req.query("shots") !== "0";
    const snap = await evaluateMarketCoaching(
      ctx.store,
      ctx.config,
      tradeDate ? { tradeDate } : undefined,
    );
    const extraTradeDates = tradeDate
      ? undefined
      : resolveActiveJournalDates().filter((d) => d !== snap.tradeDate);
    return c.json(
      await syncCoachingToJournal(snap, undefined, undefined, {
        syncNt8First: true,
        captureScreenshots,
        extraTradeDates,
      }),
    );
  });
  app.get("/api/coaching/recent-trades", async (c) => {
    const date = c.req.query("date");
    try {
      return c.json(await fetchRecentJournalTrades(date));
    } catch (err) {
      return c.json(
        {
          date: date ?? null,
          trades: [],
          error: err instanceof Error ? err.message : String(err),
        },
        502,
      );
    }
  });
  app.post("/api/coaching/trade-gate", async (c) => {
    const body = tradeGateBodySchema.parse(await c.req.json());
    return c.json(await recordTradeGate(body));
  });
  app.get("/api/coaching/location", async (c) => {
    const query = locationQuerySchema.parse({
      symbol: c.req.query("symbol"),
      hunt: c.req.query("hunt"),
      dol: c.req.query("dol"),
    });
    const snap = await fetchLiveLocationSnapshot({
      symbol: query.symbol,
      hunt: query.hunt as HuntDirection,
      dolPrice: query.dol ?? null,
    });
    return c.json(snap);
  });
  app.post("/api/coaching/session-plan", async (c) => {
    const body = sessionPlanBodySchema.parse(await c.req.json());
    const result = await saveSessionPlanToJournal(body);
    return c.json({ saved: result.saved, date: result.date });
  });
  app.get("/api/coaching/modules", (c) => c.json({ modules: listCoachModules() }));
  app.post("/api/coaching/modules", async (c) => {
    const body = z.object({ id: z.string(), enabled: z.boolean() }).parse(await c.req.json());
    return c.json({ modules: setCoachModuleEnabled(body.id, body.enabled) });
  });
  app.get("/api/coaching/stream", (c) => {
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let inFlight = false;
    const stop = () => {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    // Client went away: stop ticking. Without this the interval kept
    // evaluating every 2 s forever per dropped client (node CPU leak).
    c.req.raw.signal?.addEventListener("abort", stop, { once: true });
    const stream = new ReadableStream({
      async start(controller) {
        const push = async () => {
          if (closed || inFlight) return;
          inFlight = true;
          let snap: unknown;
          try {
            snap = await getLiveMarketCoaching();
          } catch {
            // keep stream alive on transient evaluation errors
            inFlight = false;
            return;
          }
          inFlight = false;
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(snap)}\n\n`));
          } catch {
            // stream closed or errored: the client is gone
            stop();
          }
        };
        await push();
        if (!closed) timer = setInterval(() => void push(), 2000);
      },
      cancel() {
        stop();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  // Static dashboard build, when present.
  const webDist = join(packagedDataRoot(), "packages", "web", "dist");
  if (existsSync(join(webDist, "index.html"))) {
    const indexHtml = readFileSync(join(webDist, "index.html"), "utf8");
    const MIME: Record<string, string> = {
      ".js": "text/javascript",
      ".css": "text/css",
      ".svg": "image/svg+xml",
      ".woff2": "font/woff2",
      ".txt": "text/plain; charset=utf-8",
    };
    const serveFromDist = (c: Context) => {
      const path = normalize(join(webDist, c.req.path));
      if (!path.startsWith(webDist) || !existsSync(path)) return c.notFound();
      const ext = path.slice(path.lastIndexOf("."));
      const body = readFileSync(path);
      return c.body(body, 200, {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "public, max-age=3600",
      });
    };
    app.get("/assets/*", serveFromDist);
    app.get("/fonts/*", serveFromDist);
    app.get("*", (c) => c.html(indexHtml));
  } else {
    app.get("/", (c) =>
      c.html(
        `<!doctype html><meta charset="utf-8"><title>Edge Stats</title>
         <body style="font-family: system-ui; background:#0b0e14; color:#e6e6e6; padding:4rem">
         <h1>Edge Stats</h1>
         <p>The API is up. The dashboard is not built yet. Run
         <code>pnpm --filter @luxalgo/edge-stats-web build</code> and restart, or use the CLI:</p>
         <pre>edgestats query "gapFill WHERE dayOfWeek = Tue" --symbol DEMO_STK</pre>
         <p>API: <a style="color:#7aa2ff" href="/api/health">/api/health</a> ·
         <a style="color:#7aa2ff" href="/api/registry">/api/registry</a> ·
         <a style="color:#7aa2ff" href="/api/presets">/api/presets</a></p></body>`,
      ),
    );
  }
  return app;
}

export function startServer(ctx: CliContext, port: number, host: string): void {
  startSchwabHubFeed();
  void syncEventsIntoStore(ctx.store).catch(() => {});
  const app = buildApp(ctx);
  serve({ fetch: app.fetch, port, hostname: host }, (info) => {
    console.log(`edge-stats serving on http://${host}:${info.port}`);
    console.log(`  dashboard  http://${host}:${info.port}/`);
    console.log(`  api        http://${host}:${info.port}/api/health`);
  });
}
