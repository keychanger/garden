// Aggregated status for a plot — the highest-priority worker state across
// all projects in the plot. Drives the icon/color beside each plot name in
// the top bar. Priority: failing(-working) > asking(-working) > working > done > idle.
//
// The `-working` variants keep the attention signal (red ✖ / yellow flag) and
// add the spinner when any worker in the plot is mid-turn or in the pipeline —
// including a failing worker itself, or a sibling fixing it. A failure or a
// question parks one worker, not the plot, so the strip keeps saying whether
// anything is still moving. Both are derived after the scan rather than ranked,
// because neither is a state any single worker has.
//
// `working` outranks `done` because operators routinely leave finished
// workers parked in `done` pending a manual verify pass, and the strip
// should surface live activity over that backlog. `merged` is folded into
// `working`: the transient post-merge beat is not an operator-actionable
// signal (see STATUS.md invariant 4). Only `done` — set when the worker
// declared itself finished via `.garden-done` — earns the green checkmark
// on the strip.
import type { PlotConfig } from "../config.js";
import { readRegistry, type WorkerRegistry } from "./registry.js";
import { resolveWorkerStatus } from "../commands/status.js";

export type PlotState = "failing-working" | "failing" | "asking-working" | "asking" | "done" | "working" | "idle";

type WorkerPlotState = "failing" | "asking" | "working" | "done" | "idle";

const PRIORITY: Record<WorkerPlotState, number> = {
  failing: 4,
  asking: 3,
  working: 2,
  done: 1,
  idle: 0,
};

export function resolvePlotStatus(plot: PlotConfig, registry?: WorkerRegistry): PlotState {
  const reg = registry ?? readRegistry();
  let best: WorkerPlotState = "idle";
  let anyWorking = false;
  for (const project of plot.projects) {
    const entries = reg.workers[project];
    if (!entries) continue;
    for (const entry of entries) {
      const ws = resolveWorkerStatus(entry);
      let state: WorkerPlotState;
      switch (ws) {
        case "failing":
          state = "failing";
          // agentStatus is read directly rather than through resolveWorkerStatus,
          // which gives prState priority and so hides the live agent state.
          if (entry.agentStatus === "working") anyWorking = true;
          break;
        case "asking": state = "asking"; break;
        case "done": state = "done"; break;
        case "working":
        case "loading":
        case "reviewing":
        case "merge-pending":
        case "resolving":
        case "ci-fixing":
        case "merged":
          state = "working"; anyWorking = true; break;
        default:
          state = "idle"; break;
      }
      if (PRIORITY[state] > PRIORITY[best]) best = state;
      if (best === "failing" && anyWorking) return "failing-working";
    }
  }
  if (anyWorking && best === "asking") return "asking-working";
  return best;
}
