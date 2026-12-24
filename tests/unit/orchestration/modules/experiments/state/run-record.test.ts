import { describe, expect, test } from "bun:test"
import { startExperimentSegment, emptyExperimentState, recordExperimentBaseline, recordExperimentRun } from "../../../../../../src/orchestration/modules/experiments/state/state-reconstruction.js"
import type { ExperimentSnapshot } from "../../../../../../src/orchestration/modules/experiments/state/projection.js"
import { renderRunRecord } from "../../../../../../src/orchestration/modules/experiments/state/run-record.js"
import type { ExperimentRun } from "../../../../../../src/orchestration/modules/experiments/state/types.js"

type RunInput = Pick<ExperimentRun, "status" | "metric"> & Partial<Pick<ExperimentRun, "theme" | "description" | "segment">>

/** The snapshot that the fold gives for `runs` after a measured baseline of 100 with a noise floor of 4. */
function snapshot(runs: readonly RunInput[], overrides: Partial<ExperimentSnapshot> = {}): ExperimentSnapshot {
  const state = emptyExperimentState()
  startExperimentSegment(state, 1, "lower")
  recordExperimentBaseline(state, 1, { commit: "base000", samples: [98, 100, 102] })
  for (const [index, input] of runs.entries()) {
    recordExperimentRun(state, { run: index + 1, segment: 1, commit: `commit${index + 1}`, metrics: {}, description: `change ${index + 1}`, timestamp: index, confidence: null, durationMs: 5, ...input })
  }
  const configuration = {
    segment: 1, name: "speed", metricName: "latency", metricUnit: "ms", direction: "lower" as const, measureCommand: "measure", checksCommand: "checks",
    workDir: "/repo", maxIterations: null, protectedPaths: [], sealedPaths: [],
  }
  return {
    mode: { active: true, workDir: "/repo" }, worktrees: [], pendingWorktree: null, configuration, segments: [configuration],
    runs: state.results, currentSegment: 1, secondaryMetrics: [], resumedTurns: 0, analysis: state.segment, protectedPaths: [], sealedPaths: [], initializedSinceStart: true, guardRevision: 2,
    ...overrides,
  }
}

describe("experiment run record", () => {
  test("renders the themes and the runs of the current segment, with no value for a run that gave no result", () => {
    const record = renderRunRecord(snapshot([
      { status: "keep", metric: 50, theme: "earlier segment", segment: 0 },
      { status: "keep", metric: 90, theme: "cache", description: "cache parsed rows" },
      { status: "crash", metric: 0, theme: "arena", description: "arena allocator" },
      { status: "discard", metric: 88, theme: "cache", description: "wider\n  cache | two levels \\ end" },
      { status: "checks_failed", metric: 60, theme: "arena", description: "arena with pooling" },
      { status: "discard", metric: 97, description: "recorded before themes" },
    ]), undefined)

    expect(record).toBe(`# Experiment run record

Flywheel computed this record from the recorded runs of the current segment. A run with status crash or checks_failed gave no result, so it is inconclusive about its idea. One measured loss is one sample, not proof against its idea.

init_experiment already started this segment. If this fresh context repeats the instruction to call it, do not: another call would start a new segment without these runs.

- Metric: latency (ms), lower is better
- Baseline: 100
- Noise floor: 4
- Best kept result: 90

## Themes, newest first

| Theme | Runs | Measured | Kept | No result | Best measured | Last run |
| --- | --- | --- | --- | --- | --- | --- |
| (none) | 1 | 1 | 0 | 0 | 97 | 6 |
| arena | 2 | 0 | 0 | 2 | - | 5 |
| cache | 2 | 2 | 1 | 0 | 88 | 4 |

## Runs, newest first

| Run | Theme | Status | Value | Result | Description |
| --- | --- | --- | --- | --- | --- |
| 6 | (none) | discard | 97 | regression | recorded before themes |
| 5 | arena | checks_failed | - | inconclusive | arena with pooling |
| 4 | cache | discard | 88 | within noise | wider cache \\| two levels \\\\ end |
| 3 | arena | crash | - | inconclusive | arena allocator |
| 2 | cache | keep | 90 | gain | cache parsed rows |`)
  })

  test("keeps the newest 20 themes and the newest 24 runs, says how many it left out, and cuts a long description at a whole character", () => {
    const record = renderRunRecord(snapshot(Array.from({ length: 30 }, (_, index) => ({
      status: "discard" as const, metric: 110, theme: `theme-${index < 23 ? index : 22}`, description: "\u{1F600}".repeat(100),
    }))), undefined) ?? ""

    const [themes = "", runs = ""] = record.split("## Runs, newest first")
    expect(themes.match(/^\| theme-/gm)).toHaveLength(20)
    expect(themes).toContain("| theme-3 |")
    expect(themes).not.toContain("| theme-2 |")
    expect(themes).toContain("3 older themes are left out.")
    expect(runs.match(/^\| \d+ \|/gm)).toHaveLength(24)
    expect(runs).toContain("| 7 | theme-6 |")
    expect(runs).toContain("6 older runs are left out.")
    expect(runs).toContain(`| ${"\u{1F600}".repeat(30)}... |`)
    expect(record.isWellFormed()).toBe(true)
    expect(Buffer.byteLength(record)).toBeLessThan(8_192)
  })

  test("asks for init_experiment when experiment mode started again after the runs", () => {
    const record = renderRunRecord(snapshot([{ status: "keep", metric: 90, theme: "cache" }], { initializedSinceStart: false }), undefined)
    expect(record).toContain("Call init_experiment first: it starts a new segment.")
    expect(record).not.toContain("already started")
  })

  test("renders nothing without an active, initialized segment that has runs", () => {
    const runs = [{ status: "keep" as const, metric: 90, theme: "cache" }]
    expect(renderRunRecord(snapshot(runs), undefined)).toBeDefined()
    expect(renderRunRecord(snapshot(runs, { mode: { active: false, workDir: "/repo" } }), undefined)).toBeUndefined()
    expect(renderRunRecord(snapshot(runs, { configuration: null }), undefined)).toBeUndefined()
    expect(renderRunRecord(snapshot(runs.map((run) => ({ ...run, segment: 0 }))), undefined)).toBeUndefined()
  })

  test("names a measured result that no run holds yet, also before the first run, with the status that logs it", () => {
    const pending = { metrics: { latency: 91 }, durationMs: 5, measuredTree: "tree", resultTree: "tree" }
    const kept = snapshot([{ status: "keep", metric: 90, theme: "cache" }])
    expect(renderRunRecord(kept, { ...pending, status: "passed" })).toContain("## Unlogged result\n\nrun_experiment ran on the change that is now in the worktree, and no run below holds its result. It measured 91 (within noise), so log it with status keep or discard.")
    expect(renderRunRecord(kept, { ...pending, status: "checks_failed" })).toContain("The checks failed, so log it with status checks_failed.")
    const first = renderRunRecord(snapshot([]), { ...pending, metrics: {}, status: "measurement_failed" })
    expect(first).toContain("The measurement failed, so log it with status crash.")
    expect(first).not.toContain("## Runs")
    expect(renderRunRecord(kept, undefined)).not.toContain("Unlogged")
  })
})
