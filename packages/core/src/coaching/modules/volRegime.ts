import type { CoachModule, ModuleSignal } from "./types";

export const volRegimeModule: CoachModule = {
  id: "vol-regime",
  name: "VIX Term Structure & VVIX Regime",
  description:
    "Checks VIX9D / VIX term structure (contango vs backwardation) and VVIX vol-of-vol regime / shock warnings.",
  defaultEnabled: true,
  evaluate(ctx): ModuleSignal[] {
    const signals: ModuleSignal[] = [];

    const vix = ctx.quotes["VIX"]?.last;
    const vix9d = ctx.quotes["VIX9D"]?.last;
    if (vix && vix9d && vix > 0) {
      const ratio = vix9d / vix;
      if (ratio >= 1.02) {
        signals.push({
          moduleId: "vol-regime",
          code: "VOL_BACKWARDATION",
          label: `VIX BACKWARDATION (${ratio.toFixed(2)}x) — EXPANSION`,
          detail: `VIX9D (${vix9d.toFixed(2)}) > VIX (${vix.toFixed(2)}). Expect wider swings; hold runners.`,
          tone: "warn",
        });
      } else if (ratio <= 0.94) {
        signals.push({
          moduleId: "vol-regime",
          code: "VOL_CONTANGO",
          label: `VIX CONTANGO (${ratio.toFixed(2)}x) — MEAN REVERT`,
          detail: `VIX9D (${vix9d.toFixed(2)}) < VIX (${vix.toFixed(2)}). Favor fading extremes.`,
          tone: "info",
        });
      }
    }

    const vvixQ = ctx.quotes["VVIX"];
    const vvix = vvixQ?.last;
    if (vvix && vvix > 0) {
      if (typeof vvixQ.netPct === "number" && vvixQ.netPct >= 10) {
        signals.push({
          moduleId: "vol-regime",
          code: "VVIX_SHOCK",
          label: `VVIX SHOCK (+${vvixQ.netPct.toFixed(1)}% to ${vvix.toFixed(1)})`,
          detail: `VVIX surging >= +10% intraday; historical next-session range expands ~37–45% with elevated whipsaw risk.`,
          tone: "warn",
        });
      } else if (vvix >= 115) {
        signals.push({
          moduleId: "vol-regime",
          code: "VVIX_EXTREME",
          label: `VVIX EXTREME (${vvix.toFixed(1)} ≥ 115) — EXPANSION`,
          detail: `Elevated vol-of-vol regime (VVIX ${vvix.toFixed(1)}). Wider ranges & directional overnight trends; respect stops.`,
          tone: "warn",
        });
      } else if (vvix < 85) {
        signals.push({
          moduleId: "vol-regime",
          code: "VVIX_CALM",
          label: `VVIX CALM (${vvix.toFixed(1)} < 85) — CHOP BIAS`,
          detail: `Low vol-of-vol (VVIX ${vvix.toFixed(1)}). Historically higher overnight Broken-Broken chop; avoid chasing.`,
          tone: "info",
        });
      }
    }

    return signals;
  },
};
