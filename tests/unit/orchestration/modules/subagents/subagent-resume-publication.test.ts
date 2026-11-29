import { describe, expect, test } from "bun:test"
import { liveChildRuns, liveChildRun } from "../../../../../src/orchestration/session/control/live-session-control.js"
import type { AgentOptions, AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { subagentChildHarnesses, createRoot, waitForSettled, childIds, runs, continuationService, continuationParentHost, heldRunner } from "./_subagent-child-fixtures.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { parseProjectionFact } from "../../../../../src/infra/substrate/projection/event-projection.js"
import { parseSubagentRunFact } from "../../../../../src/orchestration/modules/subagents/facts.js"
const createHarness = subagentChildHarnesses()

describe("explicit child Resume", () => {
  test.each(["same_run", "new_attempt"] as const)("withdraws %s preparation before publication when the parent host closes", async (attempt) => {
    const runner = heldRunner()
    const harness = createHarness(runner.createAgent)
    const root = await createRoot(harness.manager)
    const launch = await harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() }).execute(
      { persona: "general", prompt: "Inspect the saved assignment.", rationale: TEST_RATIONALE },
      makeContext({ projectRoot: harness.projectRoot, executionCwd: harness.projectRoot, conversationId: root.conversationId, availableTools: new Set(["read"]) }),
    )
    const child: string = JSON.parse(launch.content).session_id
    const control = liveChildRun(harness.reader, child)!
    if (attempt === "same_run") await control.child.interrupt("person")
    else {
      runner.results[0]!.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "budget_exhausted" } })
      await control.settled
      await harness.authority.settleReconciliation()
    }
    const before = await harness.reader.aggregateSeq(`session:${child}`)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const parentHost = continuationParentHost(harness, root.sessionId, root.conversationId, runner.createAgent)
    const host = continuationService(harness, runner.createAgent, {
      captureProviderConnection: async () => { entered.resolve(); await release.promise; return roleCapture(["gpt-6.1-sol"]) },
    }, async () => parentHost.runner)
    try {
      const resumed = host.service.resume(child)
      await entered.promise
      await parentHost.owner.close()
      release.resolve()
      expect((await resumed).outcome).toBe("error")
      expect(await harness.reader.aggregateSeq(`session:${child}`)).toBe(before)
      expect(runner.options).toHaveLength(1)
    } finally {
      release.resolve()
      await host.close()
      await harness.close()
    }
  })

  // A Resume's own budget replaces the default of the run that it starts: a
  // settled run's new run records it at its creation, and an interrupted
  // run's resumed fact records it, so the run's projection reads it back
  // (PI-AGENT-139).
  test.each([["partial", 3], ["failed", "none"], ["interrupted", 4]] as const)("resumes a %s run with the Resume's own budget %p", async (status, turnBudget) => {
    const calls: AgentOptions[] = []
    const results: Array<PromiseWithResolvers<AgentRunResult>> = []
    const harness = createHarness((options) => {
      calls.push(options)
      const done = Promise.withResolvers<AgentRunResult>()
      results.push(done)
      return { send() {}, abort() { done.resolve({ servedRequests: 0, durationMs: 7, terminal: { kind: "aborted" } }) }, done: done.promise }
    })
    try {
      const root = await createRoot(harness.manager)
      const context = makeContext({ projectRoot: harness.projectRoot, executionCwd: harness.projectRoot, conversationId: root.conversationId, toolUseId: "original-tool" })
      const tool = harness.tool(root.sessionId)
      await tool.execute({ persona: "delegator", description: "resume-child", rationale: TEST_RATIONALE, prompt: "continue this assignment" }, context)
      const child = (await childIds(harness.manager, root.sessionId))[0]!
      if (status === "interrupted") await liveChildRuns(harness.reader)[0]!.child.interrupt("person")
      else if (status === "partial") {
        calls[0]!.runtimeSurfaces?.handoff?.onContent({ summary: "earlier work" })
        results[0]!.resolve({ servedRequests: 0, durationMs: 7, terminal: { kind: "budget_exhausted" } })
      } else results[0]!.resolve({ servedRequests: 0, durationMs: 7, terminal: { kind: "api_error", message: "provider failed", recovery: { kind: "none" } } })
      await waitForSettled(harness, root.sessionId)
      expect((await tool.processResume(child, { ...context, toolUseId: "resume-tool" }, turnBudget)).outcome).toBe("ok")
      expect(runs(harness.store, child).at(-1)?.maxTurns).toBe(turnBudget)
      expect(calls[1]!.maxLLMCalls).toBe(turnBudget === "none" ? undefined : turnBudget)
      const latest = harness.store.read({ aggregateId: `session:${child}`, types: [status === "interrupted" ? "subagent.resumed" : "child_run.created"] })
        .map((fact) => parseProjectionFact(fact, parseSubagentRunFact)).at(-1)
      const recorded = latest?.type === "subagent.resumed" && latest.version === 2 ? [latest.version, latest.payload.maxTurns]
        : latest?.type === "child_run.created" && latest.version === 4 ? [latest.version, latest.payload.budget.maxTurns]
        : undefined
      expect(recorded).toEqual([status === "interrupted" ? 2 : 4, turnBudget])
      results.at(-1)!.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "completed" } })
      await waitForSettled(harness, root.sessionId)
    } finally {
      await harness.close()
    }
  })

})
