import { describe, expect, it, spyOn } from "bun:test"
import { createChildSlotRegistry } from "../../../../../src/orchestration/agent-runtime/request/module-services/child-slot-registry.js"
import { createChildSlot } from "../../../../../src/orchestration/modules/subagents/execution/child-slot.js"
import { notifyLiveSessionRemoved } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { endOwedTurn } from "../../../../../src/orchestration/session/control/owed-work.js"
import { reconcileChildSessionCompletions } from "../../../../../src/orchestration/session/control/children/child-session-reconciliation.js"
import { createSessionToolExecutionStore, repairInterruptedToolExecutions } from "../../../../../src/orchestration/session/persistence/tool-execution-store.js"
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { parseProjectionFact } from "../../../../../src/infra/substrate/projection/event-projection.js"
import { parseSubagentRunFact } from "../../../../../src/orchestration/modules/subagents/facts.js"
import { buildSubagentCompleted, buildSubagentPrompted } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { createUnstartedChild, heldRunner } from "./_subagent-child-fixtures.js"
import { handoff, heldAnswer, scriptAgentHarnesses, until } from "./_script-agent-fixtures.js"

const open = scriptAgentHarnesses()
type Fixture = Awaited<ReturnType<typeof open>>

describe("agent() after script recovery", () => {
  it("delivers the result once after the process of a waiting script crashed", async () => {
    const model = heldAnswer()
    const fixture = await open({ answer: model.answer })
    const { harness, root } = fixture
    const { reader, writer } = harness
    const sweep = () => reconcileChildSessionCompletions({ parentSessionId: root.sessionId, reader, projectionReader: reader, writer })
    try {
      await fixture.launchOfDeadScript("look")
      model.give(handoff({ summary: "found it" }))
      await until(async () => (await fixture.lifecycles())[0] === "inactive")
      // An open call waits for its script or for the recovery, so neither sweep publishes for it.
      await sweep()
      expect(fixture.results()).toEqual([])
      expect(await fixture.notices()).toEqual([])

      // The recovery of the parent records each call that its dead process left open as interrupted, and sweeps.
      const facts = createSessionFactWriter({ sessionId: root.sessionId, writer })
      const tools = createSessionToolExecutionStore({ sessionId: root.sessionId, projectionReader: reader })
      await repairInterruptedToolExecutions(tools, facts)
      tools.dispose()
      facts.dispose()
      await sweep()
      await sweep()
      expect(fixture.results()).toEqual(["dead#1 interrupted", "dead#1 ok"])
      const notices = await fixture.notices()
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain("found it")
    } finally { await fixture.close() }
  })

  it.each(["before", "after"])("gives a script that continues after a restart the result of a child that ended %s it waited again, and the chat gets none", async (when) => {
    const model = heldAnswer()
    const fixture = await open({ answer: model.answer })
    const { harness, root } = fixture
    try {
      await fixture.launchOfDeadScript("look")
      const [child = ""] = await fixture.children()
      const ended = () => until(async () => (await fixture.lifecycles())[0] === "inactive")
      const finish = () => { model.give(handoff({ summary: "found it" })) }
      if (when === "before") {
        finish()
        await ended()
      }
      const waiting = fixture.waitAgain("dead#1", child)
      if (when === "after") {
        await model.asked
        finish()
      }
      expect(await waiting).toMatchObject({ outcome: "ok", scriptValue: { summary: "found it" } })
      await ended()
      await reconcileChildSessionCompletions({ parentSessionId: root.sessionId, reader: harness.reader, projectionReader: harness.reader, writer: harness.writer })
      expect(await fixture.notices()).toEqual([])
      expect(fixture.results()).toEqual(["dead#1 ok"])
      expect(await fixture.children()).toEqual([child])
    } finally { await fixture.close() }
  })

  it.each(["failed", "partial"])("reconnects to a successful retry after a %s attempt and reports only the unfinished attempt", async (status) => {
    const fixture = await open({ answer: () => handoff({ summary: "retried" }) })
    const { harness: { reader, writer }, root } = fixture
    try {
      const first = heldRunner()
      using _runner = spyOn(fixture.deps, "createRunner").mockImplementationOnce(first.createAgent)
      await fixture.launchOfDeadScript("look")
      await until(() => first.results.length > 0)
      first.results[0]!.resolve({ servedRequests: 0, durationMs: 1, terminal: status === "failed"
        ? { kind: "api_error", message: "provider failed", recovery: { kind: "none" } }
        : { kind: "budget_exhausted" } })
      const [child = ""] = await fixture.children()
      const ended = () => until(async () => (await fixture.lifecycles())[0] === "inactive")
      await ended()
      expect(fixture.statuses(child)).toEqual([status])
      expect(await fixture.resume(child)).toMatchObject({ outcome: "ok" })
      await ended()
      expect(fixture.statuses(child)).toEqual([status, "completed"])
      expect(await fixture.waitAgain("dead#1", child)).toMatchObject({ outcome: "ok", scriptValue: { summary: "retried" } })
      await reconcileChildSessionCompletions({ parentSessionId: root.sessionId, reader, projectionReader: reader, writer })
      expect(fixture.results()).toEqual(["dead#1 ok"])
      const notices = await fixture.notices()
      expect(notices).toEqual([expect.stringContaining(status)])
      expect(notices[0]).not.toContain("retried")
    } finally { await fixture.close() }
  })

  it.each(["waiting", "settled"])("only the launch result goes to a %s script when the child completes another assignment", async (when) => {
    const fixture = await open({ answer: () => handoff({ summary: "original" }) })
    const { harness: { manager, reader, writer, store }, root } = fixture
    try {
      await fixture.launchOfDeadScript("look")
      const [child = ""] = await fixture.children()
      await until(async () => (await fixture.lifecycles())[0] === "inactive")
      const take = () => fixture.waitAgain("dead#1", child)
      if (when === "settled") expect(await take()).toMatchObject({ scriptValue: { summary: "original" } })

      const aggregateId = `session:${child}`
      const launch = parseProjectionFact(store.read({ aggregateId, types: ["child_run.created"] })[0]!, parseSubagentRunFact)
      if (launch.type !== "child_run.created") throw new Error("missing script launch")
      const childRunId = "next"
      await manager.publishActivation(child, [
        prepareSessionFactAppend(child, { ...launch, payload: { ...launch.payload, childRunId } }),
        prepareSessionFactAppend(child, buildSubagentPrompted({ childRunId, prompt: "again", task: "again", toolNames: ["handoff"] })),
      ], await reader.aggregateSeq(aggregateId) + 1)
      const tree = await tryOpenConversationTree({ store: reader, writer, sessionId: child, conversationId: launch.payload.conversationId })
      if (!tree) throw new Error("missing child conversation")
      try {
        await tree.appendMessage({ kind: "user", content: "again" })
        await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "next-report", name: "handoff", input: { summary: "later" } }] })
        await tree.appendMessage({ kind: "toolResult", toolUseId: "next-report", content: [{ type: "text", text: "Accepted" }] })
      } finally { tree.dispose() }
      await writer.append(prepareSessionFactAppend(child, buildSubagentCompleted({
        childRunId, status: "completed", isError: false, content: JSON.stringify({ summary: "later" }), durationMs: 1,
      })))
      const sweep = () => reconcileChildSessionCompletions({ parentSessionId: root.sessionId, reader, projectionReader: reader, writer })
      await sweep()
      const notices = await fixture.notices()
      expect(notices).toEqual([expect.stringContaining("later")])
      expect(notices[0]).not.toContain("original")
      if (when === "waiting") expect(await take()).toMatchObject({ scriptValue: { summary: "original" } })
      await sweep()
      expect(fixture.results()).toEqual(["dead#1 ok"])
      expect(await fixture.notices()).toEqual(notices)
    } finally { await fixture.close() }
  })

  it("rejects a call after a restart whose child is not found, with an outcome that is not known", async () => {
    const fixture = await open({ answer: () => handoff({ summary: "unused" }) })
    try {
      const { outcome, content } = await fixture.waitAgain("dead#1", "no-such-child")
      expect([outcome, content]).toEqual(["error", "Tool 'agent' was cut by a restart of the runtime. Its effect may have completed. Check it before you call it again."])
      expect(await fixture.children()).toEqual([])
    } finally { await fixture.close() }
  })

  it.each([
    ["paused", async ({ harness }: Fixture, sessionId: string, conversationId: string) => {
      await endOwedTurn({ reader: harness.reader, writer: harness.writer, manager: harness.manager }, { by: "runtime", kind: "subagent", sessionId, conversationId })
    }],
    ["inactive", async ({ harness }: Fixture, sessionId: string) => {
      await harness.manager.updateLifecycleState(sessionId, "inactive")
      notifyLiveSessionRemoved(harness.reader, sessionId)
    }],
  ] as const)("lends the slot of its agent while it waits again after a restart, and rejects once the child is %s without a start", async (_state, end) => {
    const slots = createChildSlotRegistry(1)
    const own = createChildSlot(slots, () => true)
    const held = slots.acquire()
    if (held.status === "acquired") own.hold(held.reservation)
    const fixture = await open({ answer: () => handoff({ summary: "unused" }), dispatch: { childSlots: own.nested } })
    const { harness, root } = fixture
    try {
      const { childSessionId, childConversationId } = await createUnstartedChild(harness.manager, harness.projectRoot, root)
      const waiting = fixture.waitAgain("dispatch-tool", childSessionId)
      await until(() => own.lent)
      expect(slots.acquire().status).toBe("acquired")
      await end(fixture, childSessionId, childConversationId)
      const { outcome, content } = await waiting
      expect(outcome).toBe("interrupted")
      expect(content).toContain(`subagent "child" (session ${childSessionId}) was interrupted before it finished`)
      expect(fixture.requests).toEqual([])
    } finally { await fixture.close() }
  })
})
