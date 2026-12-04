import { describe, expect, test } from "bun:test"
import { createInitExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/init-experiment.js"
import type { ExperimentFact } from "../../../../../../src/orchestration/modules/experiments/state/facts.js"
import { stoppableExperimentOperation, testExperimentOperation } from "../../../agent-runtime/tools/_fixtures.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"

const charter = `# Experiment
\`\`\`toml
name="speed"
metric_name="latency"
metric_unit="ms"
direction="lower"
measure_command="./.experiment/measure.sh"
checks_command="./.experiment/checks.sh"
work_dir="."
protected_paths=["tests/**", "tests/**"]
sealed_paths=[]
\`\`\`
## Objective
x
## Metrics
x
## Hard gates
x
## Anti-gaming rules
x
## Files in scope
x
## Protected paths
x
## Sealed paths
None.
## Commands
x
## Baseline
METRIC latency=10
## Search strategy
x`

const args = {
  name: "speed", metric_name: "latency", metric_unit: "ms", direction: "lower",
  measure_command: "./.experiment/measure.sh", checks_command: "./.experiment/checks.sh",
  work_dir: ".", protected_paths: ["tests/**", "tests/**"], sealed_paths: [],
}
const context = dispatchedToolContext({ executionCwd: "/repo", userDataRoot: "/repo/.test-account", projectRoot: "/repo", artifactScopeId: "a", retrievalSessionId: "r" })

type InitDeps = Parameters<typeof createInitExperimentTool>[0]

function initTool(facts: ExperimentFact[], sampleCounts: number[], samples: number[] = [10, 12, 11], operation = testExperimentOperation(), measured: () => Promise<void> = async () => {}, overrides: Partial<InitDeps> = {}) {
  return createInitExperimentTool({
    snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, pendingDesign: null, configuration: null, segments: [], runs: [] }),
    readCharter: async () => charter,
    validateWorktree: async () => "/repo",
    filesAreTracked: async () => true,
    measureBaseline: async (input) => {
      sampleCounts.push(input.samples)
      await measured()
      return { commit: "base000", samples: samples.slice(0, input.samples) }
    },
    record: async (recorded) => { facts.push(...recorded) },
    operation,
    ...overrides,
  })
}

test("validates, measures the unchanged code three times, and records segment one with its baseline and mandatory protections", async () => {
  const facts: ExperimentFact[] = []
  const sampleCounts: number[] = []

  const result = await initTool(facts, sampleCounts).execute(args, context)

  expect(result.outcome).toBe("ok")
  expect(result.content).toContain("Noise floor: 2ms")
  expect(sampleCounts).toEqual([3])
  expect(facts.map((fact) => fact.type)).toEqual(["experiment.initialized", "experiment.baseline.measured"])
  expect(facts[0]?.type === "experiment.initialized" && facts[0].payload.protectedPaths).toEqual(["tests/**", ".experiment/charter.md", ".experiment/measure.sh", ".experiment/checks.sh"])
  expect(facts[1]?.payload).toEqual({ segment: 1, commit: "base000", samples: [10, 12, 11] })
})

test("measures as many baseline samples as the agent chooses, and one sample leaves the noise floor unmeasured", async () => {
  const facts: ExperimentFact[] = []
  const sampleCounts: number[] = []

  const result = await initTool(facts, sampleCounts).execute({ ...args, baseline_runs: 1 }, context)

  expect(result.content).toContain("The noise floor was not measured")
  expect(sampleCounts).toEqual([1])
  expect(facts[1]?.payload).toEqual({ segment: 1, commit: "base000", samples: [10] })
  expect((await initTool([], []).execute({ ...args, baseline_runs: 0 }, context)).outcome).toBe("error")
  expect((await initTool([], []).execute({ ...args, baseline_runs: 4 }, context)).outcome).toBe("error")
})

test("holds the operation while it measures, and a stop during the baseline records nothing and leaves the owner idle", async () => {
  const facts: ExperimentFact[] = []
  const operation = stoppableExperimentOperation()
  const statuses: string[] = []
  const tool = initTool(facts, [], [10, 12, 11], operation, async () => {
    statuses.push(operation.snapshot().status)
    await operation.stop("/repo", false)
  })

  const result = await tool.execute(args, context)

  expect(statuses).toEqual(["running"])
  expect(result).toEqual({ outcome: "error", content: "The experiment stopped during the baseline measurement. Nothing was recorded." })
  expect(facts).toEqual([])
  expect(operation.snapshot().status).toBe("idle")
})

test("reads the charter in the chat's current directory, which a move changes", async () => {
  const read: string[] = []
  const moved = dispatchedToolContext({ executionCwd: "/repo-experiment-speed", userDataRoot: "/repo/.test-account", projectRoot: "/repo", artifactScopeId: "a", retrievalSessionId: "r" })
  const tool = initTool([], [], undefined, undefined, undefined, { readCharter: async (directory) => { read.push(directory); return charter } })
  await tool.execute(args, context)
  await tool.execute(args, moved)
  expect(read).toEqual(["/repo", "/repo-experiment-speed"])
})

describe("an experiment that /experiment design created", () => {
  const worktree = { path: "/repo-experiment-speed", branch: "experiment-loop/speed", baseCommit: "base000" }
  const designed = (pendingDesign: typeof worktree | null = worktree) => async () => ({ mode: { active: false, workDir: null }, pendingDesign, configuration: null, segments: [], runs: [] })

  test("starts experiment mode in its committed worktree in the commit of its segment and baseline, without /experiment start", async () => {
    const facts: ExperimentFact[] = []
    const tool = initTool(facts, [], undefined, undefined, undefined, { snapshot: designed(), validateWorktree: async () => worktree.path })
    expect((await tool.execute(args, context)).outcome).toBe("ok")
    expect(facts.map((fact) => fact.type)).toEqual(["experiment.mode.changed", "experiment.initialized", "experiment.baseline.measured"])
    expect(facts[0]?.payload).toEqual({ active: true, workDir: worktree.path })
  })

  test("a failing baseline leaves experiment mode off, so the agent can repair its scripts and start again", async () => {
    const facts: ExperimentFact[] = []
    let fail = true
    const tool = initTool(facts, [], undefined, undefined, async () => { if (fail) throw new Error("measure.sh exited 1") }, { snapshot: designed(), validateWorktree: async () => worktree.path })
    expect(await tool.execute(args, context)).toEqual({ outcome: "error", content: "measure.sh exited 1" })
    expect(facts).toEqual([])
    fail = false
    expect((await tool.execute(args, context)).outcome).toBe("ok")
    expect(facts[0]?.type).toBe("experiment.mode.changed")
  })

  test("refuses uncommitted charter files, another worktree, and a design that /experiment off consumed", async () => {
    const facts: ExperimentFact[] = []
    const uncommitted = initTool(facts, [], undefined, undefined, undefined, { snapshot: designed(), validateWorktree: async () => worktree.path, filesAreTracked: async () => false })
    expect((await uncommitted.execute(args, context)).content).toContain("Commit the experiment charter")
    const elsewhere = initTool(facts, [], undefined, undefined, undefined, { snapshot: designed(), validateWorktree: async () => "/repo" })
    expect((await elsewhere.execute(args, context)).content).toContain("Run /experiment start")
    const consumed = initTool(facts, [], undefined, undefined, undefined, { snapshot: designed(null), validateWorktree: async () => worktree.path })
    expect((await consumed.execute(args, context)).content).toBe("Experiment mode is not active.")
    expect(facts).toEqual([])
  })
})
