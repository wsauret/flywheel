import { describe, expect, test } from "bun:test";
import { experimentStopReason } from "../../../../../../src/orchestration/modules/experiments/state/stop-rule.js";
import type { ExperimentRun } from "../../../../../../src/orchestration/modules/experiments/state/types.js";

function run(status: ExperimentRun["status"], segment = 0): ExperimentRun {
  return { run: 1, commit: "", metric: status === "crash" ? 0 : 10, metrics: {}, status, description: "", timestamp: 0, segment, confidence: null, durationMs: null };
}

const stopReason = (runs: readonly ExperimentRun[], segment = 0, maxIterations: number | null = null) => experimentStopReason({ segment, maxIterations }, runs);

describe("experiment stop rule", () => {
  test("stops after more than 20 runs in a row without a keep, whatever ended them, and counts them by whether they gave a result", () => {
    const unkept = [
      ...Array.from({ length: 12 }, () => run("discard")),
      ...Array.from({ length: 5 }, () => run("crash")),
      ...Array.from({ length: 3 }, () => run("checks_failed")),
    ];
    expect(stopReason([run("keep"), ...unkept])).toBeNull();
    const stalled = [run("keep"), ...unkept, run("discard")];
    expect(stopReason(stalled)).toBe("Experiment loop stopped: 21 runs in a row without a kept change (13 measured, 8 with no result).");
    expect(stopReason([...stalled, run("keep"), run("crash")])).toBeNull();
    expect(stopReason([...stalled, run("crash", 1)], 1)).toBeNull();
  });

  test("stops at the charter's iteration cap, which counts only the runs of the current segment", () => {
    const runs = [run("keep"), run("keep"), run("keep", 1)];
    expect(stopReason(runs, 1, 2)).toBeNull();
    expect(stopReason([...runs, run("discard", 1)], 1, 2)).toBe("Maximum experiments reached (2). The experiment loop is done.");
  });
});
