import { emptySegmentAnalysis, withMeasuredBaseline, withProxyReference } from "../../../../../../src/orchestration/modules/experiments/state/result-analysis.js"
import { expect, test } from "bun:test"
import { createLogExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/log-experiment.js"
import { keepExperimentChanges } from "../../../../../../src/orchestration/modules/experiments/git/git-operations.js"
import { createExperimentGitSettlement } from "../../../../../../src/orchestration/modules/experiments/git/git-settlement.js"
import { createExperimentOperation, type ExperimentOperation } from "../../../../../../src/orchestration/modules/experiments/operation-owner.js"
import type { OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import type { InFlightRecord } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import type { ExperimentSnapshot } from "../../../../../../src/orchestration/modules/experiments/state/projection.js"
import type { ExperimentRunRecordedFact } from "../../../../../../src/orchestration/modules/experiments/state/facts.js"
import { EXPERIMENT_OPERATION_KIND, experimentInterruptionMessage, makeContext, storedExperimentFact, testExperimentOperation } from "../../../agent-runtime/tools/_fixtures.js"

type PendingExperimentResult = Parameters<ExperimentOperation["measured"]>[0]

const configuration = {
  segment: 0,
  name: "latency",
  metricName: "latency",
  metricUnit: "ms",
  direction: "lower" as const,
  measureCommand: "measure",
  checksCommand: "checks",
  workDir: "/worktree",
  maxIterations: 1,
  protectedPaths: [],
  sealedPaths: [],
}
const snapshot: ExperimentSnapshot = {
  mode: { active: true, workDir: "/worktree" },
  worktrees: [],
  pendingDesign: null,
  configuration,
  segments: [configuration],
  runs: [],
  currentSegment: 0,
  secondaryMetrics: [],
  resumedTurns: 0,
  analysis: emptySegmentAnalysis(0, "lower"),
  protectedPaths: [],
  sealedPaths: [],
  guardRevision: 2,
}
const context = makeContext({ executionCwd: "/worktree", projectRoot: "/worktree" })

/** An operation that measured one result and holds it for settlement. */
async function pending(status: PendingExperimentResult["status"] = "passed", resultTree = "measured-tree") {
  const operation = testExperimentOperation()
  await operation.begin(async () => ({ command: "measure" }))
  await operation.measured({
    status,
    metrics: { latency: 8, memory: 2 },
    durationMs: 1234,
    measuredTree: "measured-tree",
    resultTree,
  })
  return operation
}

test("rejects keep when candidate content changed after measurement and preserves pending", async () => {
  const state = await pending()
  const tool = createLogExperimentTool({
    replay: async () => snapshot,
    operation: state,
    captureTree: async () => "edited-tree",
    settle: async () => { throw new Error("must not settle") },
  })

  expect(await tool.execute({ metric: 8, status: "keep", description: "stale result" }, context)).toEqual({
    outcome: "error",
    content: "Cannot keep experiment: candidate tree changed after measurement (measured-tree != edited-tree). Restore the captured tree before settling the pending result.",
  })
  expect(state.snapshot().status).toBe("pending")
})

test("refuses to settle while the chat's current directory is not the experiment worktree, and captures the tree in that worktree", async () => {
  const state = await pending()
  const captured: string[] = []
  const tool = createLogExperimentTool({
    replay: async () => snapshot,
    operation: state,
    captureTree: async (workDir) => { captured.push(workDir); return "measured-tree" },
    settle: async () => {},
  })

  expect(await tool.execute({ metric: 8, status: "discard", description: "elsewhere" }, makeContext({ executionCwd: "/repo", projectRoot: "/repo" }))).toEqual({
    outcome: "error",
    content: "The chat's current directory is not the experiment worktree /worktree. Call change_directory with that path first.",
  })
  expect(state.snapshot().status).toBe("pending")
  expect((await tool.execute({ metric: 8, status: "discard", description: "here" }, context)).outcome).toBe("ok")
  expect(captured).toEqual(["/worktree"])
})

test("rejects keep when measurement or checks changed candidate content", async () => {
  const state = await pending("passed", "checks-mutated-tree")
  const tool = createLogExperimentTool({
    replay: async () => snapshot,
    operation: state,
    captureTree: async () => "checks-mutated-tree",
    settle: async () => { throw new Error("must not settle") },
  })

  expect((await tool.execute({ metric: 8, status: "keep", description: "mutated" }, context)).outcome).toBe("error")
  expect(state.snapshot().status).toBe("pending")
})

test("requires a pending result and refuses keep after failed checks", async () => {
  const idleTool = createLogExperimentTool({ replay: async () => snapshot, operation: testExperimentOperation(), captureTree: async () => "measured-tree", settle: async () => {} })
  expect(await idleTool.execute({ commit: "ignored", metric: 8, status: "discard", description: "none" }, context))
    .toEqual({ outcome: "error", content: "No experiment result is pending." })

  const failed = await pending("checks_failed")
  const tool = createLogExperimentTool({ replay: async () => snapshot, operation: failed, captureTree: async () => "measured-tree", settle: async () => {} })
  const response = await tool.execute({ commit: "ignored", metric: 8, status: "keep", description: "unsafe" }, context)
  expect(response).toEqual({ outcome: "error", content: "Cannot keep an experiment whose checks failed." })
  expect(failed.snapshot().status).toBe("pending")
})

test("preserves measured metrics and ASI, derives analysis, and deactivates at the cap", async () => {
  const state = await pending()
  const settled: unknown[] = []
  const tool = createLogExperimentTool({
    replay: async () => snapshot,
    operation: state,
    captureTree: async () => "measured-tree",
    settle: async (_cwd, fact, deactivate, measuredTree) => {
      settled.push([fact, deactivate, measuredTree])
    },
  })

  const response = await tool.execute({
    commit: "ignored",
    metric: 8,
    metrics: { allocations: 3 },
    status: "keep",
    description: "faster",
    asi: { cause: "cache" },
  }, context)

  expect(response.outcome).toBe("ok")
  expect(settled).toEqual([[
    {
      type: "experiment.run.recorded",
      version: 1,
      actor: "flywheel",
      payload: {
        run: 1,
        segment: 0,
        commit: "pending",
        metric: 8,
        metrics: { memory: 2, allocations: 3 },
        status: "keep",
        description: "faster",
        asi: { cause: "cache" },
        confidence: null,
        durationMs: 1234,
      },
    },
    true,
    "measured-tree",
  ]])
  expect(state.snapshot()).toEqual({ status: "idle" })
})

const measuredSnapshot: ExperimentSnapshot = {
  ...snapshot,
  configuration: { ...configuration, maxIterations: null },
  analysis: withProxyReference(withMeasuredBaseline(emptySegmentAnalysis(0, "lower"), { commit: "abc1234", samples: [7, 9, 8] }), "abc1234", "p1", 5),
}

test("refuses to keep a result within the noise floor unless the change is a simplification, which the run fact records", async () => {
  const state = await pending()
  const settled: ExperimentRunRecordedFact[] = []
  const tool = createLogExperimentTool({
    replay: async () => measuredSnapshot,
    operation: state,
    captureTree: async () => "measured-tree",
    settle: async (_cwd, fact) => { settled.push(fact) },
  })

  const refused = await tool.execute({ metric: 8, status: "keep", description: "same speed" }, context)

  expect(refused.outcome).toBe("error")
  expect(refused.content).toContain("Cannot keep a result within the noise floor")
  expect(state.snapshot().status).toBe("pending")

  const kept = await tool.execute({ metric: 8, status: "keep", description: "simpler", simplification: true }, context)

  expect(kept.outcome).toBe("ok")
  expect(JSON.parse(String(kept.content))).toMatchObject({ baseline: 8, best: 8, label: "within_noise", noise_floor: 2 })
  expect(settled.map((fact) => fact.payload.simplification)).toEqual([true])
})

test("records the pending proxy value and tells the agent when the proxy inverted and is suspect", async () => {
  const state = testExperimentOperation()
  await state.begin(async () => ({ command: "measure" }))
  await state.measured({ status: "passed", metrics: { latency: 11 }, durationMs: 5, measuredTree: "measured-tree", resultTree: "measured-tree", proxy: { identity: "p1", value: 4 } })
  const settled: ExperimentRunRecordedFact[] = []
  const tool = createLogExperimentTool({
    replay: async () => measuredSnapshot,
    operation: state,
    captureTree: async () => "measured-tree",
    settle: async (_cwd, fact) => { settled.push(fact) },
  })

  const response = await tool.execute({ metric: 11, status: "discard", description: "slower" }, context)

  expect(settled[0]?.payload.proxy).toEqual({ identity: "p1", value: 4 })
  expect(JSON.parse(String(response.content))).toMatchObject({
    label: "regression",
    proxy: { identity: "p1", value: 4, inversion: true, inversions: 1, suspect: true },
  })
})

test("a restart after measurement refuses log without deleting or replaying the checkpoint", async () => {
  const checkpoint: InFlightRecord = { kind: EXPERIMENT_OPERATION_KIND, key: "run", payload: { state: "running" }, raw: "{}" }
  let settled = false
  const tool = createLogExperimentTool({
    replay: async () => snapshot,
    operation: createExperimentOperation({
      dropInFlight: async () => {},
      listInFlight: async () => [checkpoint],
      putInFlight: async () => { throw new Error("must not redispatch") },
      record: async () => { throw new Error("must not record") },
    }),
    captureTree: async () => { throw new Error("must not inspect") },
    settle: async () => { settled = true },
  })

  expect(await tool.execute({ metric: 8, status: "discard", description: "unknown" }, context))
    .toEqual({ outcome: "error", content: experimentInterruptionMessage })
  expect(settled).toBe(false)
  expect(checkpoint.kind).toBe(EXPERIMENT_OPERATION_KIND)
})

test("a pre-settlement tree mismatch keeps pending and refuses destructive discard", async () => {
  const operation = await pending()
  const settlements: string[] = []
  const tool = createLogExperimentTool({
    replay: async () => snapshot,
    operation,
    captureTree: async () => "edited-tree",
    settle: async (_cwd, fact) => { settlements.push(fact.payload.status) },
  })

  expect((await tool.execute({ metric: 8, status: "keep", description: "stale" }, context)).outcome).toBe("error")
  expect(await operation.blocker()).toBeUndefined()
  expect(await tool.execute({ metric: 8, status: "discard", description: "discard stale result" }, context)).toEqual({
    outcome: "error",
    content: "Cannot discard experiment: candidate tree changed after the result was captured (measured-tree != edited-tree). Restore the captured tree before settling the result.",
  })
  expect(settlements).toEqual([])
  expect(operation.snapshot().status).toBe("pending")
})

test("a keep-boundary candidate mismatch permits explicit discard without publishing a keep", async () => {
  const operation = await pending()
  const facts: ExperimentRunRecordedFact[] = []
  const commands: string[] = []
  const tree = "measured-tree"
  const changedTree = "b".repeat(40)
  const run: OwnedCommandRunner = async (command) => {
    const subcommand = command[3] ?? ""
    commands.push(subcommand)
    if (subcommand === "rev-parse") {
      return { exitCode: 0, stdout: "1234567\n", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }
    }
    if (subcommand === "write-tree") {
      return { exitCode: 0, stdout: `${changedTree}\n`, stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }
    }
    return { exitCode: 0, stdout: "", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }
  }
  const settlement = createExperimentGitSettlement({
    record: async (fact) => {
      if (fact.type === "experiment.run.recorded") facts.push(fact)
      return storedExperimentFact(fact)
    },
    keep: ({ cwd, description, result, measuredTree }) => keepExperimentChanges({
      cwd,
      scratchDir: "/scratch",
      description,
      result,
      measuredTree,
      run,
    }),
    revert: async (cwd) => {
      for (const args of [
        ["git", "-C", cwd, "reset"],
        ["git", "-C", cwd, "checkout"],
        ["git", "-C", cwd, "clean"],
      ]) await run(args)
    },
    head: async (cwd) => {
      const result = await run(["git", "-C", cwd, "rev-parse", "--short=7", "HEAD"])
      return result.stdout.trim()
    },
  })
  const tool = createLogExperimentTool({
    replay: async () => ({ ...snapshot, configuration: { ...configuration, maxIterations: null } }),
    operation,
    captureTree: async () => tree,
    settle: (cwd, fact, deactivate, measuredTree) => settlement.settle(cwd, fact, deactivate, measuredTree),
  })

  const keep = await tool.execute({ metric: 8, status: "keep", description: "stale at keep" }, context)
  expect(keep).toEqual({
    outcome: "error",
    content: `Experiment tree mismatch at keep staging boundary: measured ${tree}, found ${changedTree}.`,
  })
  expect(await operation.blocker()).toBeUndefined()
  expect(operation.snapshot().status).toBe("pending")

  expect((await tool.execute({ metric: 8, status: "discard", description: "discard stale result" }, context)).outcome).toBe("ok")
  expect(facts.map((fact) => fact.payload.status)).toEqual(["discard"])
  expect(commands).not.toContain("commit")
})
