import { describe, expect, test } from "bun:test";
import { isProxySuspect } from "../../../../../../src/orchestration/modules/experiments/state/result-analysis.js";
import { emptyExperimentState, recordExperimentBaseline, recordExperimentRun, recordProxyReference, startExperimentSegment } from "../../../../../../src/orchestration/modules/experiments/state/state-reconstruction.js";
import type { ExperimentMetricValues, ExperimentRun, ExperimentState } from "../../../../../../src/orchestration/modules/experiments/state/types.js";

type Step =
  | { readonly segment: number; readonly direction: "lower" | "higher" }
  | { readonly segment: number; readonly baseline: readonly number[] }
  | { readonly segment: number; readonly reference: string; readonly identity: string; readonly value: number }
  | ExperimentRun;

function run(segment: number, runNumber: number, metric: number, status: ExperimentRun["status"], metrics: ExperimentMetricValues = {}): ExperimentRun {
  return { segment, run: runNumber, commit: "abc", metric, metrics, status, description: "change", timestamp: runNumber, confidence: null, durationMs: null };
}

function proxied(entry: ExperimentRun, identity: string, value: number, commit = entry.commit): ExperimentRun {
  return { ...entry, commit, proxy: { identity, value } };
}

function labels(state: ExperimentState): (string | null | undefined)[] {
  return state.results.map((entry) => entry.assessment?.label);
}

function fold(steps: readonly Step[]): ExperimentState {
  const state = emptyExperimentState();
  for (const step of steps) {
    if ("direction" in step) startExperimentSegment(state, step.segment, step.direction);
    else if ("baseline" in step) recordExperimentBaseline(state, step.segment, { commit: "base000", samples: step.baseline });
    else if ("reference" in step) recordProxyReference(state, step.segment, step.reference, step.identity, step.value);
    else recordExperimentRun(state, step);
  }
  return state;
}

describe("the experiment state fold", () => {
  test("preserves segments, first-run baseline, kept best, inferred metrics, and confidence", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      run(0, 1, 10, "keep", { compile_ms: 4 }),
      run(0, 2, 12, "discard", { size_kb: 8 }),
      run(0, 3, 8, "keep", { compile_ms: 3 }),
    ]);

    expect(state.results.map(({ segment }) => segment)).toEqual([0, 0, 0]);
    expect(state.segment).toMatchObject({ baseline: 10, best: 8, confidence: 1, noiseFloor: null });
    expect(state.secondaryMetrics).toEqual([{ name: "compile_ms", unit: "ms" }, { name: "size_kb", unit: "kb" }]);
  });

  test("resets secondary metrics and analysis for each initialized segment", () => {
    const state = fold([
      { segment: 1, direction: "lower" },
      run(1, 1, 10, "keep", { compile_ms: 4 }),
      { segment: 2, direction: "higher" },
      run(2, 2, 7, "discard", { render_µs: 2 }),
      run(2, 3, 9, "keep", { memory_mb: 3 }),
    ]);

    expect(state.segment.segment).toBe(2);
    expect(state.results.map(({ run: runNumber, segment }) => [runNumber, segment])).toEqual([[1, 1], [2, 2], [3, 2]]);
    expect(state.segment).toMatchObject({ baseline: 7, best: 9, confidence: null });
    expect(state.secondaryMetrics).toEqual([{ name: "render_µs", unit: "µs" }, { name: "memory_mb", unit: "mb" }]);
  });

  test("a new run leaves the results and metrics read before it unchanged", () => {
    const state = fold([{ segment: 1, direction: "lower" }, run(1, 1, 10, "keep", { compile_ms: 4 })]);
    const results = state.results;
    const secondaryMetrics = state.secondaryMetrics;

    recordExperimentRun(state, run(1, 2, 8, "keep", { size_kb: 2 }));

    expect(results.map((entry) => entry.run)).toEqual([1]);
    expect(secondaryMetrics.map((metric) => metric.name)).toEqual(["compile_ms"]);
    expect(state.results.map((entry) => entry.run)).toEqual([1, 2]);
  });

  test("labels each run against the best kept result within the measured noise floor and scores confidence by that floor", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      { segment: 0, baseline: [10, 12, 11] },
      run(0, 1, 10.5, "discard"),
      run(0, 2, 8, "keep"),
      run(0, 3, 9.5, "discard"),
      run(0, 4, 10.5, "discard"),
      run(0, 5, 0, "crash"),
    ]);

    expect(state.segment).toMatchObject({ baseline: 11, noiseFloor: 2, confidence: 1.5 });
    expect(labels(state)).toEqual(["within_noise", "gain", "within_noise", "regression", null]);
  });

  test("compares raw values when one baseline sample leaves the noise floor unmeasured", () => {
    const state = fold([
      { segment: 0, direction: "higher" },
      { segment: 0, baseline: [10] },
      run(0, 1, 10, "discard"),
      run(0, 2, 10.1, "keep"),
      run(0, 3, 10, "discard"),
    ]);

    expect(state.segment.noiseFloor).toBeNull();
    expect(labels(state)).toEqual(["within_noise", "gain", "regression"]);
  });

  test("with one baseline sample, confidence is the MAD estimate against the measured baseline, not the first run", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      { segment: 0, baseline: [20] },
      run(0, 1, 10, "keep"),
      run(0, 2, 12, "discard"),
      run(0, 3, 8, "keep"),
    ]);

    // MAD of 10, 12, 8 is 2; the gain is 20 - 8 = 12 against the measured baseline.
    expect(state.segment).toMatchObject({ baseline: 20, best: 8, confidence: 6 });
  });

  test("a resumed legacy segment keeps unlabeled history yet compares new runs with its first-run reference", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      run(0, 1, 10, "keep"),
      proxied(run(0, 2, 12, "discard"), "p1", 5),
    ]);

    expect(labels(state)).toEqual([null, null]);
    expect(state.segment.reference).toEqual({ commit: "abc", metric: 10 });
    expect(state.segment.noiseFloor).toBeNull();
  });

  test("counts a proxy inversion only for a full regression beyond the noise floor, and a new proxy identity clears suspect", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      { segment: 0, baseline: [10, 11, 12] },
      { segment: 0, reference: "base000", identity: "p1", value: 50 },
      proxied(run(0, 1, 11.5, "discard"), "p1", 40),
      proxied(run(0, 2, 14, "discard"), "p1", 45),
    ]);

    expect(labels(state)).toEqual(["within_noise", "regression"]);
    expect(state.results.map((entry) => entry.assessment?.inversion)).toEqual([false, true]);
    expect(state.segment.proxy).toMatchObject({ inversions: 1, current: "p1" });
    expect(isProxySuspect(state.segment.proxy)).toBe(true);

    recordProxyReference(state, 0, "base000", "p2", 30);

    expect(state.segment.proxy).toMatchObject({ inversions: 1, current: "p2" });
    expect(isProxySuspect(state.segment.proxy)).toBe(false);
  });

  test("a run without a proxy ends the suspect state, and returning to an inverted proxy makes it suspect again", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      { segment: 0, baseline: [10, 11, 12] },
      { segment: 0, reference: "base000", identity: "p1", value: 50 },
      { segment: 0, reference: "base000", identity: "p2", value: 50 },
      proxied(run(0, 1, 14, "discard"), "p1", 40),
    ]);
    expect(isProxySuspect(state.segment.proxy)).toBe(true);

    recordExperimentRun(state, run(0, 2, 11, "discard"));
    expect(state.segment.proxy.current).toBeNull();
    expect(isProxySuspect(state.segment.proxy)).toBe(false);

    recordExperimentRun(state, proxied(run(0, 3, 14, "discard"), "p2", 40));
    recordExperimentRun(state, proxied(run(0, 4, 11, "discard"), "p2", 55));
    expect(state.segment.proxy).toMatchObject({ inversions: 2, current: "p2" });
    recordExperimentRun(state, proxied(run(0, 5, 11, "discard"), "p1", 55));
    expect(state.segment.proxy.current).toBe("p1");
    expect([...state.segment.proxy.inverted].sort()).toEqual(["p1", "p2"]);
    expect(isProxySuspect(state.segment.proxy)).toBe(true);
  });

  test("a kept run's proxy value becomes the reference of the next comparison", () => {
    const state = fold([
      { segment: 0, direction: "lower" },
      { segment: 0, baseline: [10, 10, 10] },
      { segment: 0, reference: "base000", identity: "p1", value: 50 },
      proxied(run(0, 1, 8, "keep"), "p1", 40, "keep001"),
      proxied(run(0, 2, 9, "discard"), "p1", 45),
      proxied(run(0, 3, 9, "discard"), "p1", 35),
    ]);

    expect(state.results.map((entry) => entry.assessment?.inversion)).toEqual([false, false, true]);
  });
});
