/*
  @luxalgo/edge-stats — the open-source trading-statistics engine.

  Every report is one query: P(outcome | conditions), computed over the
  user's own bars in a local DuckDB store, with N, Wilson confidence
  intervals, minimum-sample guards, and stability splits on every result.
*/
export { ENGINE_VERSION } from "./version";

// config
export * from "./config";

// calendar
export * from "./calendar";

// store
export { Store } from "./store/store";
export type { BarRow, ExternalBarSource, IngestResult, StoreOptions } from "./store/store";

// registry
export * from "./registry";

// query: DSL ⇄ AST → SQL → honest envelope
export * from "./query/ast";
export { lex, DslSyntaxError } from "./query/lexer";
export { parseDsl, parseConditionDsl, renderDslError } from "./query/parser";
export { astToDsl, callToDsl, literalToDsl } from "./query/normalize";
export { compileQuery, compileConditionExpr, suggest } from "./query/compile";
export type { CompiledQuery } from "./query/compile";
export { runQuery, getSessions, parseRequestAst, compileCtxFor, DISCLAIMER } from "./query/execute";
export type {
  QueryRequest,
  QueryResult,
  SessionRef,
  GroupResult,
  RecencyView,
  SessionDetail,
} from "./query/execute";

export {
  getSessionBars,
  SESSION_BARS_DEFAULT_CONTEXT,
  SESSION_BARS_MAX_CONTEXT,
} from "./query/session-bars";
export type {
  SessionBar,
  SessionBarsOptions,
  SessionBarsResult,
  SessionContext,
  SessionLevels,
  SessionOpeningRange,
  SessionTimes,
} from "./query/session-bars";

export { exportQuery, exportTable } from "./query/export";
export type { ExportFormat, ExportSummary } from "./query/export";

export {
  runProfilerSuite,
  runProfilerPriceModel,
  detectLiveProfilerContext,
  offsetMinToEtLabel,
} from "./query/profilerSuite";
export type {
  ProfilerTargetSession,
  ProfilerSessionFilter,
  ProfilerSuiteRequest,
  ProfilerSuiteResult,
  ProfilerOutcomeRow,
  ProfilerLevelTouchRow,
  ProfilerTimeBucket,
  ProfilerRangeBin,
  ProfilerSessionTimeBucket,
  ProfilerLiveContext,
  ProfilerSessionShare,
  PriceModelPoint,
  ProfilerPriceModelResult,
} from "./query/profilerSuite";

export { runCandleScienceSuite, CANDLE_SCIENCE_TF_MS } from "./query/candleScienceSuite";
export type {
  CandleScienceTf,
  CandleScienceSuiteRequest,
  CandleScienceSuiteResult,
  CsOutcomeStat,
  CsExcursionRow,
  CsScenarioCandle,
  CsProjectionLevels,
  CsLatestContext,
} from "./query/candleScienceSuite";

export {
  runCandleProjection,
  computeGeometryBaseline,
  openPosBucketLabel,
  normalCdf,
  ALL_PROJECTION_TFS,
} from "./query/candleProjection";
export type {
  ProjectionMode,
  C2SizeRegime,
  MacroFilterMode,
  CandleProjectionRequest,
  CandleProjectionResult,
  SurvivalBand,
  MeanSurvivalMarker,
  WickZoneSide,
  LiveConditionalTarget,
  LiveSurvivalState,
  PrevSweepBranch,
  RangeProbabilityLayer,
  DriftScorecard,
  MtfRadarRow,
} from "./query/candleProjection";

export { runMtfCandleProjection } from "./query/mtfCandleProjection";
export type {
  MtfCandleProjectionRequest,
  MtfCandleProjectionResult,
  MtfCandleColumn,
  MtfProjectedOhlc,
} from "./query/mtfCandleProjection";

export {
  createEdgeSnapshot,
  getEdgeSnapshot,
  listEdgeSnapshots,
  ensureSnapshotsTable,
  renderSnapshotMarkdown,
} from "./query/snapshots";
export type {
  CreateSnapshotRequest,
  EdgeSnapshotV1,
  SnapshotSummaryItem,
} from "./query/snapshots";

// stats
export * from "./stats/stats";

// features
export { deriveFeatures } from "./features/derive";
export type { DeriveOptions, DeriveSummary } from "./features/derive";
export { deriveDailyForSymbol } from "./features/deriveDaily";
export type { DeriveDailyOptions, DeriveDailySummary } from "./features/deriveDaily";
export { ensureDailyTables, dailyContextColumns, CS_CANDLES_COLUMNS, DAILY_PATHS_5M_COLUMNS } from "./features/dailySchema";
export {
  LEVEL_KEYS,
  CS_DIM_NAMES,
  CS_DIM_BIT,
  CS_DIM_ALIASES,
  CS_PRESET_DIMS,
  runDailyProfilerBatch,
  runCandleScienceBatch,
  classifyCandleScienceLive,
} from "./features/spineAdapter";
export type { LevelKey, CsDimName, SpineDailyContextRow, SpineCsCandleRow, SpineCsLiveSignature } from "./features/spineAdapter";
export { featureColumns, featuresDdl, BASE_COLUMNS, orColumns } from "./features/schema";
export { exportStatsLut } from "./features/exportLut";
export type { ExportLutOptions, ExportLutSummary, StatsLutRow } from "./features/exportLut";
export {
  ensureDerivedGapsTable,
  ensureDailyGexRegimeTable,
  ingestDerivedGaps,
  ingestDailyGexRegime,
} from "./features/ingestExternal";
export type { IngestExternalOptions } from "./features/ingestExternal";

// adapters
export * from "./adapters";

// presets
export * from "./presets/presets";

// events
export * from "./events";

// trade tags (fills -> day tags; pure, broker-free)
export * from "./trades";

// sync
export { syncSymbols, freshness } from "./sync";
export type { SyncOptions, SyncSummary, SymbolSyncSummary, FreshnessReport } from "./sync";

// live board contracts
export * from "./live/types";

// live board: evaluation engine, sinks, replay (types above stay the contract)
export {
  LIVE_STATE_META_KEY,
  evaluatePass,
  getLiveConfig,
  readLiveState,
  runLiveLoop,
} from "./live/board";
export type {
  EvaluatePassOptions,
  EvaluatePassResult,
  LiveLoopOptions,
  LiveState,
} from "./live/board";
export { emitAlert, formatAlertText } from "./live/sinks";
export type { SinkEnv } from "./live/sinks";
export { listAlerts, replayAlert } from "./live/replay";
export type { AlertRecord, AlertSnapshot, ListAlertsOptions } from "./live/replay";

// market coaching (Phase 2 setup & cross-instrument router)
export {
  buildCrossInstrumentPlan,
  evaluateInstrumentSession,
} from "./coaching/scanner";
export type {
  ChopTimerState,
  CoachingBar,
  CrossInstrumentRoute,
  Fvg10amState,
  InstrumentCoachState,
  MarketCoachingSnapshot,
  Orb30State,
  OrgState,
  Q3AstraState,
} from "./coaching/scanner";
export { evaluateMarketCoaching, latestRthTradeDate } from "./coaching/service";
export type { ModularCoachingSnapshot } from "./coaching/service";
export {
  evaluateCoachModules,
  listCoachModules,
  setCoachModuleEnabled,
} from "./coaching/modules/registry";
export type { ModuleStatus } from "./coaching/modules/registry";
export { evaluateTradeDecision } from "./coaching/modules/decisionEngine";
export type { DecisionVote, TradeAction, TradeDecision } from "./coaching/modules/decisionEngine";
export { getFastTapeSnapshot, startSchwabHubFeed } from "./coaching/modules/schwabHubFeed";
export type {
  BasketAssetRow,
  CoachModule,
  CoachModuleContext,
  FastQuote,
  ModuleSignal,
  OrderflowState,
  PermissionState,
  ReferenceLevels,
  SignalTone,
} from "./coaching/modules/types";
export {
  classifyTradeTimeTags,
  fetchRecentJournalTrades,
  formatJournalSummary,
  mergeDayNote,
  recordTradeGate,
  resolveActiveJournalDates,
  syncCoachingToJournal,
  tagsForInstrument,
} from "./coaching/journalSync";
export type {
  JournalSyncOptions,
  JournalSyncResult,
  JournalTradeRow,
  RecentJournalTrade,
  SessionPlanInput,
  SessionPlanSaveResult,
  TradeGateInput,
  TradeGateResult,
} from "./coaching/journalSync";
export {
  formatSessionPlanSummary,
  mergeSessionPlanNote,
  saveSessionPlanToJournal,
} from "./coaching/journalSync";
export {
  calcBps,
  classifyEntryLocationTags,
  classifyKeltnerState,
  clearLocationSnapshotCache,
  computeDealingRangePd,
  computeHourlyQuarter,
  computeWaveKeltner,
  detectOpenFvgs,
  evaluateLocationSnapshot,
  extractHtfLevels,
  fetchChartdBars,
  fetchLiveLocationSnapshot,
  normalizeCandleTimeMs,
  resampleOhlcBars,
} from "./coaching/locationEngine";
export type {
  CandleBar,
  FetchLiveLocationOptions,
  FvgZone,
  HourlyQuarter,
  HtfLevel,
  HuntDirection,
  LocationEvalInputs,
  LocationSnapshot,
  LocationVerdict,
  TfPdState,
  WaveKeltnerState,
} from "./coaching/locationEngine";
