import { describe, expect, test } from "bun:test"
import { createInitExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/init-experiment.js"
import type { ExperimentFact } from "../../../../../../src/orchestration/modules/experiments/state/facts.js"
import { stoppableExperimentOperation, testExperimentOperation } from "../../../agent-runtime/tools/_fixtures.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"
import { projectFolders } from "../../../../../helpers/directories.js"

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
const context = dispatchedToolContext({ executionCwd: "/repo", userDataRoot: "/repo/.test-account", ...projectFolders("/repo"), artifactScopeId: "a", retrievalSessionId: "r" })

type InitDeps = Parameters<typeof createInitExperimentTool>[0]

function initTool(facts: ExperimentFact[], sampleCounts: number[], samples: number[] = [10, 12, 11], operation = testExperimentOperation(), measured: () => Promise<void> = async () => {}, overrides: Partial<InitDeps> = {}) {
  return createInitExperimentTool({
    snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, pendingWorktree: null, configuration: null, segments: [], runs: [] }),
    readCharter: async () => charter,
    validateWorktree: async () => "/repo",
    filesAreCommitted: async () => true,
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

  const tool = initTool(facts, sampleCounts)
  expect((await tool.execute({ ...args, baseline_runs: 0 }, context)).outcome).toBe("error")
  expect((await tool.execute({ ...args, baseline_runs: 4 }, context)).outcome).toBe("error")
  expect(facts).toEqual([])
  const result = await tool.execute({ ...args, baseline_runs: 1 }, context)

  expect(result.content).toContain("The noise floor was not measured")
  expect(sampleCounts).toEqual([1])
  expect(facts[1]?.payload).toEqual({ segment: 1, commit: "base000", samples: [10] })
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

describe("an experiment whose worktree an /experiment command created", () => {
  const worktree = { path: "/repo-experiment-speed", branch: "experiment-loop/speed", baseCommit: "base000" }
  const created = (pendingWorktree: typeof worktree | null = worktree) => async () => ({ mode: { active: false, workDir: null }, pendingWorktree, configuration: null, segments: [], runs: [] })

  const moved = dispatchedToolContext({ executionCwd: worktree.path, userDataRoot: "/repo/.test-account", ...projectFolders("/repo"), artifactScopeId: "a", retrievalSessionId: "r" })

  test("a failed baseline leaves mode off until a retry starts the designed worktree with its segment and baseline", async () => {
    const facts: ExperimentFact[] = []
    let fail = true
    const tool = initTool(facts, [], undefined, undefined, async () => { if (fail) throw new Error("measure.sh exited 1") }, { snapshot: created(), validateWorktree: async () => worktree.path })
    expect(await tool.execute(args, moved)).toEqual({ outcome: "error", content: "measure.sh exited 1" })
    expect(facts).toEqual([])
    fail = false
    expect((await tool.execute(args, moved)).outcome).toBe("ok")
    expect(facts.map((fact) => fact.type)).toEqual(["experiment.mode.changed", "experiment.initialized", "experiment.baseline.measured"])
    expect(facts[0]?.payload).toEqual({ active: true, workDir: worktree.path })
  })

  test("sends a chat outside that worktree there before it reads anything, and refuses uncommitted files and a consumed start", async () => {
    const facts: ExperimentFact[] = []
    const read: string[] = []
    const tool = initTool(facts, [], undefined, undefined, undefined, {
      snapshot: created(),
      readCharter: async (directory) => { read.push(directory); return charter },
      validateWorktree: async ({ executionCwd }) => executionCwd,
      filesAreCommitted: async () => false,
    })
    expect(await tool.execute(args, context)).toEqual({ outcome: "error", content: `The session's current directory is not the experiment worktree ${worktree.path}. Call change_directory with that path first.` })
    expect((await tool.execute(args, moved)).content).toContain("Commit the experiment charter")
    expect(read).toEqual([worktree.path])
    const consumed = initTool(facts, [], undefined, undefined, undefined, { snapshot: created(null), validateWorktree: async () => worktree.path })
    expect((await consumed.execute(args, context)).content).toBe("Experiment mode is not active.")
    expect(facts).toEqual([])
  })
})
