import { describe, expect, test } from "bun:test";
import { advanceSegment, emptySegmentAnalysis } from "../../../../../../src/orchestration/modules/experiments/state/result-analysis.js";
import type { ExperimentRun } from "../../../../../../src/orchestration/modules/experiments/state/types.js";

function run(metric: number, status: ExperimentRun["status"]): ExperimentRun {
  return { run: 1, commit: "abc", metric, metrics: {}, status, description: "", timestamp: 1, segment: 0, confidence: null, durationMs: null };
}

/** The confidence of a segment without a measured baseline after `runs`. */
function confidence(runs: readonly ExperimentRun[]): number | null {
  return runs.reduce((analysis, entry) => advanceSegment(analysis, entry).analysis, emptySegmentAnalysis(0, "lower")).confidence;
}

describe("experiment result analysis", () => {
  test("computes confidence from the segment's MAD and best kept improvement when the noise floor is unknown", () => {
    expect(confidence([run(10, "keep"), run(12, "discard"), run(8, "keep")])).toBe(1);
    expect(confidence([run(10, "keep"), run(12, "discard")])).toBeNull();
    expect(confidence([run(10, "keep"), run(10, "discard"), run(10, "keep")])).toBeNull();
  });

  test("ignores non-positive measurements when estimating confidence", () => {
    expect(confidence([run(10, "keep"), run(0, "crash"), run(8, "keep")])).toBeNull();
  });
});
