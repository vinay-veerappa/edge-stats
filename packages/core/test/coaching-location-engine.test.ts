import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import {
  classifyEntryLocationTags,
  clearLocationSnapshotCache,
  computeDealingRangePd,
  computeHourlyQuarter,
  computeWaveKeltner,
  detectOpenFvgs,
  evaluateLocationSnapshot,
  extractHtfLevels,
  fetchChartdBars,
  fetchLiveLocationSnapshot,
  formatSessionPlanSummary,
  mergeDayNote,
  mergeSessionPlanNote,
  saveSessionPlanToJournal,
  syncCoachingToJournal,
  type CandleBar,
  type MarketCoachingSnapshot,
} from "../src/index";

function makeBar(timeMs: number, open: number, high: number, low: number, close: number): CandleBar {
  return { time: timeMs, open, high, low, close };
}

function makeSeries(
  startMs: number,
  stepMs: number,
  ohlc: Array<[number, number, number, number]>,
): CandleBar[] {
  return ohlc.map(([o, h, l, c], idx) => makeBar(startMs + idx * stepMs, o, h, l, c));
}

function etMs(isoLocal: string): number {
  return DateTime.fromISO(isoLocal, { zone: "America/New_York" }).toMillis();
}

describe("coaching/locationEngine", () => {
  it("computes dealing range P/D pct, zone, clamping, and MTF alignment", () => {
    const t0 = etMs("2026-12-07T09:30:00");
    // Low 20000, High 20100 -> EQ 20050
    const premBars = makeSeries(t0, 15_000, [
      [20010, 20030, 20000, 20020],
      [20020, 20100, 20020, 20082],
    ]);
    const pdPrem = computeDealingRangePd(premBars, 10, "15s");
    expect(pdPrem).not.toBeNull();
    expect(pdPrem!.high).toBe(20100);
    expect(pdPrem!.low).toBe(20000);
    expect(pdPrem!.eq).toBe(20050);
    expect(pdPrem!.pct).toBe(82);
    expect(pdPrem!.zone).toBe("PREMIUM");

    const discBars = makeSeries(t0, 15_000, [
      [20090, 20100, 20080, 20085],
      [20085, 20090, 20000, 20022],
    ]);
    const pdDisc = computeDealingRangePd(discBars, 10, "15s");
    expect(pdDisc!.pct).toBe(22);
    expect(pdDisc!.zone).toBe("DISCOUNT");

    const eqBars = makeSeries(t0, 15_000, [
      [20000, 20100, 20000, 20050],
    ]);
    expect(computeDealingRangePd(eqBars, 10, "15s")!.zone).toBe("EQ");

    // MTF alignment check across 15s/1m/5m/15m
    const snap = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "flat",
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: {
        "15s": premBars,
        "1m": premBars,
        "5m": premBars,
        "15m": premBars,
      },
    });
    expect(snap.allPremium).toBe(true);
    expect(snap.allDiscount).toBe(false);
    expect(snap.verdict).toBe("DANGER");
  });

  it("detects unmitigated vs mitigated bullish/bearish FVGs, tapped state, and HTF FVGs", () => {
    const t0 = etMs("2026-12-07T09:30:00");
    // Construct:
    // Bar 0: H=20010, L=20000
    // Bar 1: impulse up 20010 -> 20050
    // Bar 2: L=20025 (> 20010 -> Bullish FVG [20010, 20025])
    // Bar 3: H=20060, L=20045
    // Bar 4: impulse up 20045 -> 20100
    // Bar 5: L=20075 (> 20060 -> Bullish FVG [20060, 20075])
    // Bar 6 (last bar): taps [20060, 20075] down to 20068 without mitigating 20060, closes 20080
    const bars = makeSeries(t0, 60_000, [
      [20002, 20010, 20000, 20008],
      [20008, 20050, 20008, 20048],
      [20048, 20055, 20025, 20052],
      [20052, 20060, 20045, 20058],
      [20058, 20100, 20055, 20095],
      [20095, 20105, 20075, 20098],
      [20098, 20100, 20068, 20080],
    ]);

    const openFvgs = detectOpenFvgs(bars, "1m");
    expect(openFvgs).toHaveLength(2);
    // Nearest to 20080 is [20060, 20075] (distBps negative, tapped=true)
    expect(openFvgs[0]!.side).toBe("bullish");
    expect(openFvgs[0]!.bottom).toBe(20060);
    expect(openFvgs[0]!.top).toBe(20075);
    expect(openFvgs[0]!.tapped).toBe(true);
    expect(openFvgs[0]!.distBps).toBeLessThan(0);

    // Now mitigate the upper FVG [20060, 20075] by dipping to 20055
    const mitigatedBars = [
      ...bars,
      makeBar(t0 + 7 * 60_000, 20080, 20082, 20055, 20070),
    ];
    const remaining = detectOpenFvgs(mitigatedBars, "1m");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.bottom).toBe(20010);
    expect(remaining[0]!.top).toBe(20025);

    // Bearish FVG detection + mitigation
    const bearBars = makeSeries(t0, 60_000, [
      [20100, 20105, 20095, 20098],
      [20098, 20098, 20060, 20065],
      [20065, 20080, 20055, 20060], // Bearish FVG [20080, 20095]
      [20060, 20085, 20055, 20070], // Taps into [20080, 20095] without hitting 20095
    ]);
    const bearFvgs = detectOpenFvgs(bearBars, "4h");
    expect(bearFvgs).toHaveLength(1);
    expect(bearFvgs[0]!.side).toBe("bearish");
    expect(bearFvgs[0]!.bottom).toBe(20080);
    expect(bearFvgs[0]!.top).toBe(20095);
    expect(bearFvgs[0]!.tapped).toBe(true);
    expect(bearFvgs[0]!.distBps).toBeGreaterThan(0);

    // Verify 4h and 1d FVGs populate htfFvgs in evaluateLocationSnapshot
    const snap = evaluateLocationSnapshot({
      symbol: "/NQ",
      price: 20070,
      hunt: "flat",
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: {
        "4h": bearBars,
        "1d": bearBars,
      },
    });
    expect(snap.htfFvgs.map((f) => f.timeframe)).toEqual(["4h", "1d"]);
  });

  it("computes 34-EMA Wave, Keltner outer bands (±2.5 ATR), and Clock Angle", () => {
    const t0 = etMs("2026-12-07T09:30:00");
    // 40 flat bars oscillating tightly around 20000 +/- 4 -> clockAngle "3 FLAT"
    const flatBars: CandleBar[] = [];
    for (let i = 0; i < 40; i++) {
      const c = 20000 + (i % 2 === 0 ? 1 : -1);
      flatBars.push(makeBar(t0 + i * 15_000, c, c + 4, c - 4, c));
    }
    const flatWk = computeWaveKeltner(flatBars);
    expect(flatWk).not.toBeNull();
    expect(flatWk!.clockAngle).toBe("3 FLAT");
    expect(flatWk!.keltnerState).toBe("inside");

    // Spike final bar far above +2.5 ATR -> outer_upper
    const spikeUpper = [
      ...flatBars,
      makeBar(t0 + 40 * 15_000, 20000, 20040, 20000, 20038),
    ];
    const upperWk = computeWaveKeltner(spikeUpper);
    expect(upperWk!.keltnerAtr).toBeGreaterThanOrEqual(2.5);
    expect(upperWk!.keltnerState).toBe("outer_upper");

    // Steady bullish trend -> 12-2 BULL
    const bullTrend: CandleBar[] = [];
    for (let i = 0; i < 40; i++) {
      const base = 20000 + i * 6;
      bullTrend.push(makeBar(t0 + i * 15_000, base, base + 5, base - 3, base + 4));
    }
    expect(computeWaveKeltner(bullTrend)!.clockAngle).toBe("12-2 BULL");

    // Steady bearish trend + lower outer spike -> 4-6 BEAR & outer_lower
    const bearTrend: CandleBar[] = [];
    for (let i = 0; i < 40; i++) {
      const base = 20500 - i * 6;
      bearTrend.push(makeBar(t0 + i * 15_000, base, base + 3, base - 5, base - 4));
    }
    expect(computeWaveKeltner(bearTrend)!.clockAngle).toBe("4-6 BEAR");

    const spikeLower = [
      ...flatBars,
      makeBar(t0 + 40 * 15_000, 20000, 20000, 19960, 19962),
    ];
    const lowerWk = computeWaveKeltner(spikeLower);
    expect(lowerWk!.keltnerAtr).toBeLessThanOrEqual(-2.5);
    expect(lowerWk!.keltnerState).toBe("outer_lower");
  });

  it("classifies ET hourly quarters Q1..Q4 accurately", () => {
    expect(computeHourlyQuarter("2026-12-07T10:00:00-05:00")).toBe("Q1");
    expect(computeHourlyQuarter("2026-12-07T10:14:59-05:00")).toBe("Q1");
    expect(computeHourlyQuarter("2026-12-07T10:15:00-05:00")).toBe("Q2");
    expect(computeHourlyQuarter("2026-12-07T10:29:59-05:00")).toBe("Q2");
    expect(computeHourlyQuarter("2026-12-07T10:30:00-05:00")).toBe("Q3");
    expect(computeHourlyQuarter("2026-12-07T10:44:59-05:00")).toBe("Q3");
    expect(computeHourlyQuarter("2026-12-07T10:45:00-05:00")).toBe("Q4");
    expect(computeHourlyQuarter("2026-12-07T10:59:59-05:00")).toBe("Q4");
    // UTC -> ET check (15:20 UTC = 10:20 EST -> Q2)
    expect(computeHourlyQuarter("2026-12-07T15:20:00Z")).toBe("Q2");
  });

  it("extracts weekly, daily, session, ORB, and MNQ/ES round-number levels with WALL/TARGET roles", () => {
    const dailyBars: CandleBar[] = [
      // Prior week (2026-11-30..2026-12-04)
      makeBar(etMs("2026-12-02T09:30:00"), 20800, 20950, 20750, 20900),
      makeBar(etMs("2026-12-04T09:30:00"), 20900, 20920, 20810, 20880),
      // Current week: Monday 2026-12-07 (prior day) and Tuesday 2026-12-08 (today)
      makeBar(etMs("2026-12-07T09:30:00"), 20890, 21020, 20840, 20980),
      makeBar(etMs("2026-12-08T09:30:00"), 20990, 21060, 20950, 21010),
    ];

    const bars1m: CandleBar[] = [
      makeBar(etMs("2026-12-08T00:00:00"), 20985, 20995, 20980, 20990),
      makeBar(etMs("2026-12-08T09:30:00"), 20990, 21030, 20980, 21010),
      makeBar(etMs("2026-12-08T09:59:00"), 21010, 21040, 20970, 21005),
      makeBar(etMs("2026-12-08T13:30:00"), 21005, 21035, 20995, 21025),
      makeBar(etMs("2026-12-08T13:59:00"), 21025, 21045, 21000, 21015),
    ];

    const levels = extractHtfLevels(
      { "1d": dailyBars, "1m": bars1m },
      21015,
      "/NQ",
    );
    const labels = levels.map((l) => l.label);
    expect(labels).toContain("PW Close");
    expect(labels).toContain("PWH");
    expect(labels).toContain("PWL");
    expect(labels).toContain("W-Open");
    expect(labels).toContain("PDH");
    expect(labels).toContain("PDL");
    expect(labels).toContain("PDC");
    expect(labels).toContain("Midnight Open");
    expect(labels).toContain("09:30 RTH Open");
    expect(labels).toContain("AM ORB H");
    expect(labels).toContain("AM ORB M");
    expect(labels).toContain("AM ORB L");
    expect(labels).toContain("PM ORB H");
    expect(labels).toContain("PM ORB M");
    expect(labels).toContain("PM ORB L");
    // MNQ round numbers around 21015 -> 21000, 21020, 21050, 20980
    expect(labels).toContain("Round 21000");
    expect(labels).toContain("Round 21020");
    expect(labels).toContain("Round 21050");

    // Round 21020 is +5 pts / 21015 = +2.4 bps -> WALL
    const round21020 = levels.find((l) => l.label === "Round 21020")!;
    expect(round21020.role).toBe("WALL");
    // Round 21050 is +35 pts / 21015 = +16.7 bps -> TARGET
    const round21050 = levels.find((l) => l.label === "Round 21050")!;
    expect(round21050.role).toBe("TARGET");
    // Sorted by abs(distBps)
    for (let i = 1; i < levels.length; i++) {
      expect(Math.abs(levels[i]!.distBps)).toBeGreaterThanOrEqual(
        Math.abs(levels[i - 1]!.distBps),
      );
    }

    // ES round numbers around 6012 -> 6000, 6025
    const esLevels = extractHtfLevels({}, 6012, "/ES");
    expect(esLevels.map((l) => l.label)).toContain("Round 6000");
    expect(esLevels.map((l) => l.label)).toContain("Round 6025");
  });

  it("produces DANGER/WAIT/READY verdicts and voice cues for long/short/flat hunts", () => {
    const t0 = etMs("2026-12-07T10:05:00"); // Q1
    // 1) Long hunt in Premium (>=65%) with open Discount FVG below -> DANGER + voiceCue
    const premWithDiscountFvg = makeSeries(t0, 15_000, [
      [20000, 20010, 20000, 20008],
      [20008, 20050, 20008, 20048],
      [20048, 20090, 20030, 20085], // bullish FVG [20010, 20030], range 20000..20090, close=20085 -> 94.4%
    ]);
    const dangerLong = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "long",
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: { "15s": premWithDiscountFvg },
    });
    expect(dangerLong.verdict).toBe("DANGER");
    expect(dangerLong.discountFvgsBelow.length).toBeGreaterThan(0);
    expect(dangerLong.voiceCue?.key).toBe("danger:long_prem_dfvg");
    expect(dangerLong.stripText.length).toBeLessThanOrEqual(38);
    expect(dangerLong.stripText).toContain("NQ");
    expect(dangerLong.stripText).toContain("PREM");

    // 2) Long hunt tapping Discount FVG in Discount (<=48%) -> READY + voiceCue
    // Close at 20026: Round 20050 is +12.0 bps (> 10 bps overhead), Round 20020 is underfoot
    const tapDiscountBars = makeSeries(t0, 15_000, [
      [20000, 20010, 20000, 20008],
      [20008, 20060, 20008, 20055],
      [20055, 20100, 20040, 20095], // bullish FVG [20010, 20040], high 20100
      [20095, 20095, 20022, 20026], // taps [20010, 20040] without mitigating, pct = 26%
    ]);
    const readyLong = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "long",
      nowIso: "2026-12-07T10:05:00-05:00", // Q1
      barsByTf: { "15s": tapDiscountBars },
    });
    expect(readyLong.verdict).toBe("READY");
    expect(readyLong.voiceCue?.key).toBe("ready:long");

    // 3) Long hunt with dolRoomBps < 10 -> DANGER FOMO warning
    const lowRoomLong = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "long",
      dolPrice: 20040, // +14 pts from 20026 = +7.0 bps (< 10 bps)
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: { "15s": tapDiscountBars },
    });
    expect(lowRoomLong.verdict).toBe("DANGER");
    expect(lowRoomLong.dolRoomBps).toBeLessThan(10);
    expect(lowRoomLong.voiceCue?.key).toBe("danger:dol_fomo");

    // 4) Long hunt with overhead structural HTF wall (PDH) <= 10 bps -> WAIT (round numbers alone do NOT block)
    const wallBars = makeSeries(t0, 15_000, [
      [20000, 20050, 20000, 20045],
      [20045, 20045, 20005, 20012], // pct = 24% discount, no open discount FVGs
    ]);
    const wallDailyBars = [
      { time: Date.parse("2026-12-04T14:00:00Z"), open: 19950, high: 20022, low: 19900, close: 19980 },
      { time: Date.parse("2026-12-07T14:00:00Z"), open: 20000, high: 20050, low: 19995, close: 20012 },
    ];
    const waitWallLong = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "long",
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: { "15s": wallBars, "1d": wallDailyBars },
    });
    expect(waitWallLong.verdict).toBe("WAIT");
    expect(waitWallLong.nearestWall?.label).toBe("PWH");
    expect(waitWallLong.voiceCue?.key).toBe("wait:wall:PWH");

    // 5) Short hunt tapping Premium FVG in Premium (>= 52%) -> READY
    // Close at 20044 (range 20000..20060 -> 73.3%): Round 20020 is -12 bps (> 10 bps below)
    const tapPremiumBars = makeSeries(t0, 15_000, [
      [20058, 20060, 20052, 20054],
      [20054, 20054, 20015, 20018],
      [20018, 20035, 20000, 20005], // bearish FVG [20035, 20052], low 20000
      [20005, 20048, 20005, 20044], // taps [20035, 20052], pct = 73.3%
    ]);
    const readyShort = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "short",
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: { "15s": tapPremiumBars },
    });
    expect(readyShort.verdict).toBe("READY");
    expect(readyShort.voiceCue?.key).toBe("ready:short");

    // 6) Short hunt in Discount with open Premium FVG above -> DANGER
    const discWithPremFvg = makeSeries(t0, 15_000, [
      [20100, 20100, 20090, 20092],
      [20092, 20092, 20050, 20052],
      [20052, 20070, 20010, 20015], // bearish FVG [20070, 20090], pct = 5.6%
    ]);
    const dangerShort = evaluateLocationSnapshot({
      symbol: "/NQ",
      hunt: "short",
      nowIso: "2026-12-07T10:05:00-05:00",
      barsByTf: { "15s": discWithPremFvg },
    });
    expect(dangerShort.verdict).toBe("DANGER");
    expect(dangerShort.voiceCue?.key).toBe("danger:short_disc_pfvg");
  });

  it("normalizes chartd timestamps, fails gracefully on errors, and caches live snapshots", async () => {
    const tSec = 1765117800; // epoch seconds (< 1e12)
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("freq=15s")) {
        return new Response(
          JSON.stringify({
            candles: [
              { time: tSec, open: 20000, high: 20020, low: 19995, close: 20010 },
              { time: tSec + 15, open: 20010, high: 20030, low: 20005, close: 20025 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("freq=1m")) {
        return new Response(
          JSON.stringify({
            candles: [
              { time: tSec * 1000, open: 20000, high: 20020, low: 19995, close: 20010 },
              { time: (tSec + 60) * 1000, open: 20010, high: 20030, low: 20005, close: 20025 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("Server Error", { status: 500 });
    };

    const bars15s = await fetchChartdBars("/NQ", "15s", 240, "http://127.0.0.1:8001", mockFetch);
    expect(bars15s[0]!.time).toBe(tSec * 1000);
    const bars1m = await fetchChartdBars("/NQ", "1m", 120, "http://127.0.0.1:8001", mockFetch);
    expect(bars1m[0]!.time).toBe(tSec * 1000);
    // Graceful [] on 500 or network throw
    expect(await fetchChartdBars("/NQ", "1d", 30, "http://127.0.0.1:8001", mockFetch)).toEqual([]);
    expect(
      await fetchChartdBars("/NQ", "1d", 30, "http://127.0.0.1:8001", async () => {
        throw new Error("ECONNREFUSED");
      }),
    ).toEqual([]);

    // Cache test for fetchLiveLocationSnapshot
    clearLocationSnapshotCache();
    let calls = 0;
    const countingFetch: typeof fetch = async (input) => {
      calls += 1;
      return mockFetch(input);
    };
    const s1 = await fetchLiveLocationSnapshot({
      symbol: "/NQ",
      hunt: "flat",
      fetchFn: countingFetch,
    });
    const callsAfterFirst = calls;
    const s2 = await fetchLiveLocationSnapshot({
      symbol: "/NQ",
      hunt: "flat",
      fetchFn: countingFetch,
    });
    expect(calls).toBe(callsAfterFirst);
    expect(s2.asOfUtc).toBe(s1.asOfUtc);
  });

  it("classifies entry location tags for premium/discount + Keltner band", () => {
    const t0 = etMs("2026-12-07T09:30:00");
    const flatBars: CandleBar[] = [];
    for (let i = 0; i < 35; i++) {
      const c = 20000 + (i % 2 === 0 ? 1 : -1);
      flatBars.push(makeBar(t0 + i * 15_000, c, c + 4, c - 4, c));
    }
    const upperTags = classifyEntryLocationTags(flatBars, 20035, "LONG");
    expect(upperTags).toContain("pd_zone:premium");
    expect(upperTags).toContain("keltner:outer_upper");
    expect(upperTags.some((t) => t.startsWith("pd:premium_"))).toBe(true);

    const lowerTags = classifyEntryLocationTags(flatBars, 19965, "SHORT");
    expect(lowerTags).toContain("pd_zone:discount");
    expect(lowerTags).toContain("keltner:outer_lower");
    expect(lowerTags.some((t) => t.startsWith("pd:discount_"))).toBe(true);
  });

  it("preserves user notes and MARKET_COACH block when merging SESSION_PLAN block", async () => {
    const existing = [
      "Morning prep thoughts.",
      "<!-- MARKET_COACH_START -->\n### Market Coach Summary\n<!-- MARKET_COACH_END -->",
      "<!-- SESSION_PLAN_START -->\nOLD PLAN\n<!-- SESSION_PLAN_END -->",
      "End of day notes.",
    ].join("\n\n");

    const planBlock = formatSessionPlanSummary({
      date: "2026-12-07",
      session: "NY AM",
      bias: "LONG",
      htfTargetNote: "Target PDH 21120",
      dolPrice: 21120,
      keyWalls: ["PDH 21120", "Round 21100"],
      accountGroup: "Apex-50k",
      maxStopBps: 12,
      checks: { htfMarked: true, noChasing: true },
    });

    const merged = mergeSessionPlanNote(existing, planBlock);
    expect(merged).toContain("Morning prep thoughts.");
    expect(merged).toContain("### Market Coach Summary");
    expect(merged).toContain("Target PDH 21120");
    expect(merged).toContain("End of day notes.");
    expect(merged).not.toContain("OLD PLAN");

    // Re-merging Market Coach block preserves Session Plan block
    const reMerged = mergeDayNote(
      merged,
      "<!-- MARKET_COACH_START -->\nUPDATED COACH\n<!-- MARKET_COACH_END -->",
    );
    expect(reMerged).toContain("UPDATED COACH");
    expect(reMerged).toContain("Target PDH 21120");

    // End-to-end saveSessionPlanToJournal mock
    let putNote = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ note: existing }), { status: 200 });
      }
      putNote = JSON.parse(String(init?.body)).note;
      return new Response(JSON.stringify({ saved: true }), { status: 200 });
    };
    const res = await saveSessionPlanToJournal(
      {
        date: "2026-12-07",
        session: "NY AM",
        bias: "LONG",
        htfTargetNote: "Target PDH 21120",
        accountGroup: "Apex-50k",
        checks: ["htfMarked"],
      },
      "http://127.0.0.1:3300",
      mockFetch,
    );
    expect(res).toEqual({ saved: true, date: "2026-12-07" });
    expect(putNote).toContain("<!-- SESSION_PLAN_START -->");
    expect(putNote).toContain("### Market Coach Summary");
  });

  it("auto-tags closed trades with pd_zone and keltner on syncCoachingToJournal and skips already-tagged trades", async () => {
    const tradeDate = "2026-12-07";
    const openedIso = "2026-12-07T10:05:00-05:00";
    const openedSec = Math.floor(DateTime.fromISO(openedIso).toSeconds());
    const t0 = openedSec - 35 * 15;
    const candles15s = Array.from({ length: 36 }, (_, i) => {
      const c = 20000 + (i % 2 === 0 ? 1 : -1);
      return { time: t0 + i * 15, open: c, high: c + 4, low: c - 4, close: c };
    });

    const bulkTags: Array<{ keys: string[]; tag: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/history?symbol=%2FNQ")) {
        return new Response(JSON.stringify({ candles: candles15s }), { status: 200 });
      }
      if (url.endsWith(`/api/journal/${tradeDate}`) && method === "GET") {
        return new Response(
          JSON.stringify({
            note: "",
            trades: [
              {
                key: "T-TAG-ME",
                symbol: "MNQZ6",
                direction: "long",
                avgEntry: 20035,
                openedAt: openedIso,
                closedAt: "2026-12-07T10:12:00-05:00",
                tagsJson: "[]",
              },
              {
                key: "T-ALREADY-TAGGED",
                symbol: "MNQZ6",
                direction: "long",
                avgEntry: 20035,
                openedAt: openedIso,
                closedAt: "2026-12-07T10:15:00-05:00",
                tagsJson: '["pd_zone:discount"]',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/trades/bulk") && method === "POST") {
        const parsed = JSON.parse(String(init?.body)) as { keys: string[]; tag: string };
        bulkTags.push({ keys: parsed.keys, tag: parsed.tag });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith(`/api/journal/${tradeDate}`) && method === "PUT") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const snapshot: MarketCoachingSnapshot = {
      tradeDate,
      evaluatedAtUtc: "2026-12-07T15:30:00.000Z",
      instruments: [],
      routing: { bestInstrument: null, avoidInstruments: [], headline: "Wait", reasons: [] },
    };

    const result = await syncCoachingToJournal(snapshot, "http://127.0.0.1:3300", mockFetch, {
      nowMs: DateTime.fromISO("2026-12-07T11:00:00-05:00").toMillis(),
    });

    expect(result.tagsApplied["pd_zone:premium"]).toBe(1);
    expect(result.tagsApplied["keltner:outer_upper"]).toBe(1);
    const pdPost = bulkTags.find((b) => b.tag === "pd_zone:premium");
    expect(pdPost?.keys).toEqual(["T-TAG-ME"]);
  });

  it("caps open FVGs at 5 nearest per side and resamples 1m bars when chartd returns 1m for HTFs", async () => {
    const t0 = etMs("2026-12-07T08:00:00");
    // Create 7 distinct bullish FVGs stepping upward
    const ohlc: Array<[number, number, number, number]> = [];
    for (let k = 0; k < 7; k++) {
      const base = 20000 + k * 20;
      ohlc.push([base, base + 4, base - 1, base + 3]); // bar A: high = base + 4
      ohlc.push([base + 3, base + 14, base + 3, base + 13]); // bar B: impulse
      ohlc.push([base + 13, base + 18, base + 8, base + 16]); // bar C: low = base + 8 > base + 4 -> FVG
    }
    const fvgBars = makeSeries(t0, 60_000, ohlc);
    const open = detectOpenFvgs(fvgBars, "1m", 5);
    expect(open.filter((f) => f.side === "bullish")).toHaveLength(5);
    // Nearest to final close should be sorted ascending by abs(distBps)
    for (let i = 1; i < open.length; i++) {
      expect(Math.abs(open[i]!.distBps)).toBeGreaterThanOrEqual(
        Math.abs(open[i - 1]!.distBps),
      );
    }

    // Resampling check in fetchLiveLocationSnapshot when chartd returns 1m bars for 5m/15m/1h/4h
    const bars1m = Array.from({ length: 300 }, (_, i) => {
      const p = 20000 + i * 0.5;
      return { time: t0 + i * 60_000, open: p, high: p + 2, low: p - 2, close: p + 0.4 };
    });
    const mockChartd1mOnly: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("freq=15s")) {
        return new Response(
          JSON.stringify({
            candles: bars1m.slice(-40).map((b) => ({ ...b, time: Math.floor(b.time / 1000) })),
          }),
          { status: 200 },
        );
      }
      if (url.includes("freq=1d")) {
        return new Response(JSON.stringify({ candles: [] }), { status: 200 });
      }
      // Return 1m bars even for 5m/15m/1h/4h (mimicking real chartd)
      return new Response(JSON.stringify({ candles: bars1m }), { status: 200 });
    };

    clearLocationSnapshotCache();
    const snap = await fetchLiveLocationSnapshot({
      symbol: "/NQ",
      hunt: "long",
      fetchFn: mockChartd1mOnly,
      bypassCache: true,
    });
    // 300 1m bars = 60 x 5m bars, 20 x 15m bars (not 300 1m bars!)
    expect(snap.mtfPd["5m"]?.barCount).toBe(60);
    expect(snap.mtfPd["15m"]?.barCount).toBe(20);
  });

  it("never fails syncCoachingToJournal when chartd is offline", async () => {
    const tradeDate = "2026-12-07";
    const openedIso = "2026-12-07T10:05:00-05:00";
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("127.0.0.1:8001")) {
        throw new Error("ECONNREFUSED chartd");
      }
      if (url.endsWith(`/api/journal/${tradeDate}`) && method === "GET") {
        return new Response(
          JSON.stringify({
            note: "",
            trades: [
              {
                key: "T-NO-CHARTD",
                symbol: "MNQZ6",
                direction: "long",
                openedAt: openedIso,
                closedAt: "2026-12-07T10:12:00-05:00",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/trades/bulk") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith(`/api/journal/${tradeDate}`) && method === "PUT") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const snapshot: MarketCoachingSnapshot = {
      tradeDate,
      evaluatedAtUtc: "2026-12-07T15:30:00.000Z",
      instruments: [],
      routing: { bestInstrument: null, avoidInstruments: [], headline: "Wait", reasons: [] },
    };

    const result = await syncCoachingToJournal(snapshot, "http://127.0.0.1:3300", mockFetch, {
      nowMs: DateTime.fromISO("2026-12-07T11:00:00-05:00").toMillis(),
    });
    expect(result.noteUpdated).toBe(true);
    expect(result.tagsApplied["window:am_orb"]).toBe(1);
    expect(result.tagsApplied["pd_zone:premium"]).toBeUndefined();
  });
});
