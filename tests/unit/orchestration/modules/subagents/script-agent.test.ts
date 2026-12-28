import { describe, expect, it, spyOn } from "bun:test"
import { createChildSlotRegistry } from "../../../../../src/orchestration/agent-runtime/request/module-services/child-slot-registry.js"
import { createChildSlot } from "../../../../../src/orchestration/modules/subagents/execution/child-slot.js"
import { liveChildRun, notifyLiveSessionRemoved } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { endOwedTurn } from "../../../../../src/orchestration/session/control/owed-work.js"
import { reconcileChildSessionCompletions } from "../../../../../src/orchestration/session/control/children/child-session-reconciliation.js"
import { createSessionToolExecutionStore, repairInterruptedToolExecutions } from "../../../../../src/orchestration/session/persistence/tool-execution-store.js"
import { usageEntriesFromFacts } from "../../../../../src/orchestration/session/runtime-facts/durable-usage.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import type { HostMessage } from "../../../../../src/orchestration/modules/code-mode/invocation/invocation-protocol.js"
import type { ResolvedRoles } from "../../../../../src/orchestration/config/roles.js"
import { codeModeServices, InProcessInvocationWorker } from "../../../../helpers/code-mode-worker.js"
import { createUnstartedChild } from "./_subagent-child-fixtures.js"
import { handoff, scriptAgentHarnesses, until, type Answer } from "./_script-agent-fixtures.js"

const services = codeModeServices()
// One nested call at most: agent() does not count toward the limit.
const open = scriptAgentHarnesses(({ limits, ...options }) => services({ ...options, limits: { maxToolCalls: 1, ...limits } }))
type Fixture = Awaited<ReturnType<typeof open>>

const itemOf = (request: string): string => /ITEM-\d+/.exec(request)?.[0] ?? "none"
/** The real guest behind a channel that never delivers the reply of a call, so the host sent each reply and no script
 *  took it. */
class UndeliveredReplies extends InProcessInvocationWorker {
  replies = 0
  override postMessage(message: HostMessage, options?: Transferable[] | StructuredSerializeOptions): void {
    if (message.type === "call-result") this.replies += 1
    else super.postMessage(message, options)
  }
}
/** A model whose answer the test gives, which an abort of the request ends. */
function heldAnswer() {
  const given = Promise.withResolvers<Answer>()
  const asked = Promise.withResolvers<void>()
  return {
    asked: asked.promise,
    give: given.resolve,
    answer: (_request: string, signal: AbortSignal | undefined): Promise<Answer> => {
      asked.resolve()
      const aborted = Promise.withResolvers<Answer>()
      signal?.addEventListener("abort", () => aborted.reject(new DOMException("aborted", "AbortError")), { once: true })
      return Promise.race([given.promise, aborted.promise])
    },
  }
}

/** The lead that sends `request`, or undefined for another child. The leaf of a lead also carries the lead's name. */
const leadOf = (request: string): string | undefined => /^\[\{"kind":"user","content":"(LEAD-\d)"/.exec(request)?.[1]

describe("agent() in a script", () => {
  // The lead runs its own script in the real agent loop, which gives its call the held conversation (PI-AGENT-187).
  it("gives a child of a script, and the child that it starts from its own script, only the words each selects", async () => {
    const fixture = await open({
      answer: (request) => {
        if (request.includes("LEAF-1")) return handoff({ summary: "leaf done" })
        return request.includes("call-1") ? handoff({ summary: "lead done" }) : { tool: "code", input: { input: 'return await agent("Do " + ["LEAF", 1].join("-"), { persona: "worker", user_messages: [1] })' } }
      },
    })
    try {
      await fixture.conversation.commitUserTurn("An unrelated request.")
      await fixture.conversation.commitUserTurn("Fix login. Add no dependency.")
      const input = 'return await agent("LEAD-1", { user_messages: [2] })'
      await fixture.conversation.recordCanonicalMessage({ kind: "assistant", content: [{ type: "tool_use", id: "outer1", name: "code", input: { input } }] })
      await fixture.conversation.recordCanonicalMessage({ kind: "toolResult", toolUseId: "outer1", content: [{ type: "text", text: "The script continues in the background." }] })
      await fixture.conversation.flushSavePoint()
      await fixture.conversation.recordCompaction({ tokensBefore: 10, after: "continue", additions: [], measureTokensAfter: () => 1 })
      await fixture.conversation.commitUserTurn("A later request.")
      expect((await fixture.script(input)).outcome).toBe("ok")
      const openings = ["LEAD-1", "Do LEAF-1"].map((prompt) => fixture.requests.find((request) => request.startsWith(`[{"kind":"user","content":"${prompt}"`)))
      expect(openings.map((request) => request?.includes('"personWords":"Fix login. Add no dependency."'))).toEqual([true, true])
    } finally { await fixture.close() }
  })

  it("rejects invalid message numbers before slot acquisition and forwards nothing by default", async () => {
    const fixture = await open({ answer: () => handoff({ summary: "done" }) })
    try {
      await fixture.conversation.commitUserTurn("Do not forward this.")
      const input = 'return await Promise.all([["1"], [2]].map(user_messages => agent("look", { user_messages }).catch(error => error.message)))'
      await fixture.conversation.recordCanonicalMessage({ kind: "assistant", content: [{ type: "tool_use", id: "outer1", name: "code", input: { input } }] })
      await fixture.conversation.flushSavePoint()
      const result = await fixture.script(input)
      expect(JSON.parse(String(result.content))).toEqual([expect.stringContaining("1..1"), expect.stringContaining("1..1")])
      expect(fixture.acquisitions()).toBe(0)
      expect(await fixture.children()).toEqual([])
      expect((await fixture.script('return await agent("plain")')).outcome).toBe("ok")
      expect(fixture.requests[0]).not.toContain("personWords")
    } finally { await fixture.close() }
  })

  it("runs thirty children over three slots, publishes only what can run, and gives the script every result in order", async () => {
    const published: number[] = []
    const fixture = await open({
      slots: 3,
      answer: (request) => {
        const types = fixture.harness.store.read({ types: ["child_run.created", "subagent.completed"] }).map(({ type }) => type)
        published.push(types.filter((type) => type === "child_run.created").length - types.filter((type) => type === "subagent.completed").length)
        return handoff({ summary: `done ${itemOf(request)}` })
      },
    })
    try {
      const result = await fixture.script(`const all = await Promise.all(Array.from({ length: 30 }, (_, n) => agent("ITEM-" + n, { label: "item " + n })))
return all.map(({ summary }) => summary)`)
      expect(JSON.parse(String(result.content))).toEqual(Array.from({ length: 30 }, (_, n) => `done ITEM-${n}`))
      expect(Math.max(...published)).toBeLessThanOrEqual(3)
      expect(await fixture.notices()).toEqual([])
      expect(fixture.results().toSorted()).toEqual(Array.from({ length: 30 }, (_, n) => `outer1#${n + 1} ok`).toSorted())
      await until(async () => (await fixture.lifecycles()).every((state) => state === "inactive"))
      // The script read every result, so the chat waits for none of them.
      expect(fixture.backgroundTasks.awaitedTaskCount()).toBe(0)
      const [child] = await fixture.children()
      expect(await fixture.harness.manager.read(child ?? "")).toMatchObject({ launchedFrom: { parentSessionId: fixture.root.sessionId, toolUseId: "outer1#1" } })
    } finally { await fixture.close() }
  })

  it.each([
    ["a chat interrupt", undefined],
    ["its deadline", 3_600_000],
  ])("leaves the child of a script that %s ends running, names it, and reports it once by notice", async (_name, timeoutMs) => {
    const model = heldAnswer()
    const fixture = await open({ answer: model.answer })
    using timers = spyOn(globalThis, "setTimeout")
    try {
      const turn = new AbortController()
      const pending = fixture.script(`${timeoutMs === undefined ? "" : `// @options: {"timeout_ms": ${timeoutMs}}\n`}return await agent("look", { label: "slow look" })`, turn.signal)
      await model.asked
      if (timeoutMs === undefined) turn.abort()
      // The deadline arrives now: the test runs the callback of its timer.
      else for (const [onTime, delay] of timers.mock.calls) if (delay === timeoutMs) onTime()
      const result = await pending
      const [child = ""] = await fixture.children()
      expect(result.outcome).toBe(timeoutMs === undefined ? "interrupted" : "error")
      expect(result.content).toContain(`Still running after the program ended: subagent "slow look" (session ${child}).`)
      expect(result.content).not.toContain("Check their effects")
      expect(fixture.statuses(child)).toEqual(["created"])
      expect(await fixture.notices()).toEqual([])

      model.give(handoff({ summary: "found it" }))
      await until(async () => (await fixture.notices()).length > 0)
      expect(fixture.statuses(child)).toEqual(["completed"])
      const notices = await fixture.notices()
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain("found it")
      expect(fixture.results()).toEqual(["outer1#1 interrupted", "outer1#1 ok"])
    } finally { await fixture.close() }
  })

  it("reports the children whose results left the host and never reached the interrupted script, together and once", async () => {
    const worker = new UndeliveredReplies()
    const fixture = await open({ answer: (request) => handoff({ summary: `found ${itemOf(request)}` }), codeMode: { openWorker: () => worker } })
    const turn = new AbortController()
    try {
      const pending = fixture.script(`return await Promise.all([1, 2, 3].map((n) => agent("ITEM-" + n)))`, turn.signal)
      await until(() => worker.replies === 3)
      await fixture.harness.authority.settleReconciliation()
      using sweeps = spyOn(fixture.deps.subagentSessions, "reconcileParentCompletion")
      turn.abort()
      const result = await pending
      expect(result.outcome).toBe("interrupted")
      expect(result.content).not.toContain("found")
      expect(result.content).not.toContain("Check their effects")
      await until(async () => (await fixture.notices()).length > 0)
      const notices = await fixture.notices()
      expect(notices).toHaveLength(1)
      for (const n of [1, 2, 3]) expect(notices[0]?.split(`found ITEM-${n}`)).toHaveLength(2)
      expect(sweeps).toHaveBeenCalledTimes(1)
      expect(fixture.results().toSorted()).toEqual([1, 2, 3].flatMap((n) => [`outer1#${n} interrupted`, `outer1#${n} ok`]))
    } finally { await fixture.close() }
  })

  it("reports a child whose result was over the byte limit of the script", async () => {
    const fixture = await open({ answer: () => handoff({ summary: "found it" }), codeMode: { limits: { maxAggregateResultBytes: 3 } } })
    try {
      const result = await fixture.script(`return await agent("look").catch((error) => error.message)`)
      expect(result.content).toContain("exceeded the 3-byte aggregate limit")
      await until(async () => (await fixture.notices()).length > 0)
      const notices = await fixture.notices()
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain("found it")
      expect(fixture.results()).toEqual(["outer1#1 error"])
    } finally { await fixture.close() }
  })

  it("owes no result that the script took while the script goes on", async () => {
    const second = heldAnswer()
    const fixture = await open({ answer: (request, signal) => request.includes("SECOND") ? second.answer(request, signal) : handoff({ summary: "one" }) })
    try {
      const pending = fixture.script(`const first = await agent("FIRST"); return first.summary + (await agent("SECOND")).summary`)
      await second.asked
      await until(() => fixture.backgroundTasks.pendingDeliveryCount() === 0)
      expect(fixture.backgroundTasks.awaitedTaskCount()).toBe(1)
      second.give(handoff({ summary: "two" }))
      expect((await pending).content).toBe("onetwo")
      expect(await fixture.notices()).toEqual([])
    } finally { await fixture.close() }
  })

  it("names no child when the script is cut while the launch is still prepared", async () => {
    const asked = Promise.withResolvers<void>()
    const roles = Promise.withResolvers<ResolvedRoles>()
    const fixture = await open({ answer: () => handoff({ summary: "never" }), dispatch: { resolveRoles: () => { asked.resolve(); return roles.promise } } })
    const turn = new AbortController()
    try {
      const pending = fixture.script(`return await agent("look", { persona: "worker" })`, turn.signal)
      await asked.promise
      turn.abort()
      roles.resolve(new Map())
      const result = await pending
      expect(result.outcome).toBe("interrupted")
      expect(result.content).not.toContain("Still running")
      expect(result.content).not.toContain("still running")
      expect(await fixture.children()).toEqual([])
      expect(fixture.results()).toEqual(["outer1#1 interrupted"])
    } finally { await fixture.close() }
  })

  it("keeps the console lines for the agent without streaming the script's call log", async () => {
    const fixture = await open({ answer: () => handoff({ summary: "done" }) })
    try {
      const result = await fixture.script(`console.log("before"); await agent("look"); console.log("after")`)
      expect(result.content).toContain("before\nafter")
      expect(fixture.outputs).toEqual([])
    } finally { await fixture.close() }
  })

  it("takes the slots in call order, also when an earlier launch takes longer to prepare", async () => {
    const roles = Promise.withResolvers<ResolvedRoles>()
    let asks = 0
    const fixture = await open({
      slots: 1, answer: (request) => handoff({ summary: itemOf(request) }),
      dispatch: { resolveRoles: () => ++asks === 1 ? roles.promise : Promise.resolve(new Map()) },
    })
    try {
      const pending = fixture.script(`return (await Promise.all([agent("ITEM-1"), agent("ITEM-2"), agent("ITEM-3")])).map(({ summary }) => summary).join()`)
      await until(() => fixture.harness.store.read({ types: ["tool.input.completed"] }).length >= 3)
      // The later calls have time to pass the first one, which still waits.
      await Bun.sleep(30)
      expect(fixture.acquisitions()).toBe(0)
      roles.resolve(new Map())
      expect((await pending).content).toBe("ITEM-1,ITEM-2,ITEM-3")
      expect(fixture.requests.map(itemOf)).toEqual(["ITEM-1", "ITEM-2", "ITEM-3"])
    } finally { await fixture.close() }
  })

  it.each([
    ["the default agent type", `agent("x")`, "No subagent registered as 'general'. Available persona values: worker."],
    ["an unknown agent type", `agent("x", { persona: "nobody" })`, "No subagent registered as 'nobody'. Available persona values: worker."],
    ["publication", `agent("x", { persona: "ship" })`, "Publication works only as a direct subagent call"],
  ])("refuses %s that the caller may not start before it asks for a slot", async (name, call, reason) => {
    const fixture = await open({
      answer: () => handoff({ summary: "never" }),
      dispatch: { allowedSubagentTypes: new Set(name === "publication" ? ["worker", "ship"] : ["worker"]) },
    })
    try {
      const result = await fixture.script(`return await ${call}.catch((error) => error.message)`)
      expect(result.content).toContain(reason)
      expect(fixture.acquisitions()).toBe(0)
      expect(await fixture.children()).toEqual([])
    } finally { await fixture.close() }
  })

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

  it("gives a background script the result itself", async () => {
    const model = heldAnswer()
    const fixture = await open({ answer: model.answer })
    try {
      const receipt = await fixture.script(`// @options: {"background": true}\nreturn (await agent("look")).summary + "!"`)
      expect(receipt.content).toContain("runs in the background")
      await model.asked
      model.give(handoff({ summary: "found it" }))
      await until(() => fixture.ownNotices.length > 0)
      expect(fixture.ownNotices).toHaveLength(1)
      expect(fixture.ownNotices[0]).toContain("found it!")
      expect(await fixture.notices()).toEqual([])
      expect(fixture.results()).toEqual(["outer1#1 ok"])
      expect(fixture.backgroundTasks.awaitedTaskCount()).toBe(0)
    } finally { await fixture.close() }
  })

  it("rejects a call whose child did not finish and still reports that child once", async () => {
    const fixture = await open({ answer: (request) => request.includes("BUDGET") ? { text: "half" } : { tool: "read", input: { path: "none" } } })
    try {
      const result = await fixture.script(`const [stopped, unknown] = await Promise.allSettled([
  agent("BUDGET work", { max_llm_calls: 1, label: "cut" }),
  agent("work", { persona: "nobody" }),
])
return [stopped.reason.message, unknown.reason.message]`)
      const [stopped, unknown] = JSON.parse(String(result.content))
      const [child = ""] = await fixture.children()
      expect(fixture.statuses(child)).toEqual(["partial"])
      expect(stopped).toContain(`subagent "cut" (session ${child}) ended partial`)
      expect(stopped).toContain("half")
      expect(unknown).toContain("No subagent registered as 'nobody'")
      expect(await fixture.children()).toHaveLength(1)
      await until(async () => (await fixture.notices()).length > 0)
      expect(await fixture.notices()).toHaveLength(1)
      expect(fixture.results()).toEqual(["outer1#2 error", "outer1#1 error"])
    } finally { await fixture.close() }
  })

  it("asks the child again for an answer that the schema refuses, and gives the script the checked value", async () => {
    const answers = [handoff({ value: ["many"] }), handoff({ value: [3], summary: "extra" }), handoff({ value: [3] })]
    const fixture = await open({ answer: () => answers.shift() ?? { text: "" } })
    try {
      const result = await fixture.script(`return await agent("count bugs", { schema: { type: "array", items: { type: "integer" } } })`)
      expect(JSON.parse(String(result.content))).toEqual([3])
      expect(fixture.requests).toHaveLength(3)
      // The schema is in the child's task, and the refusal names the problem.
      expect(fixture.requests[0]).toContain("A script reads your result as data")
      expect(fixture.requests[1]).toMatch(/Handoff rejected.*- value\[0\]: /)
      expect(fixture.requests[2]).toMatch(/Handoff rejected.*- summary: /)
      expect(await fixture.notices()).toEqual([])
    } finally { await fixture.close() }
  })

  it("checks the answer of a resumed child by the schema of its launch", async () => {
    const held = heldAnswer()
    const answers = [handoff({ value: "many" }), handoff({ value: 3 })]
    const fixture = await open({ answer: (request, signal) => fixture.requests.length === 1 ? held.answer(request, signal) : answers.shift() ?? { text: "" } })
    try {
      const pending = fixture.script(`return await agent("count bugs", { schema: { type: "integer" } }).catch((error) => error.message)`)
      await held.asked
      const [child = ""] = await fixture.children()
      await liveChildRun(fixture.harness.reader, child)?.child.interrupt("person")
      expect((await pending).content).toContain("was interrupted before it finished")
      expect(await fixture.resume(child)).toMatchObject({ outcome: "ok" })
      await until(async () => (await fixture.notices()).length > 0)
      expect(fixture.requests).toHaveLength(3)
      expect(fixture.requests[2]).toMatch(/Handoff rejected.*- value: /)
      expect(await fixture.notices()).toHaveLength(1)
    } finally { await fixture.close() }
  })

  it("rejects an answer that never matched, and the work reaches the conversation", async () => {
    const fixture = await open({ answer: () => handoff({ count: "many" }) })
    try {
      const result = await fixture.script(`return await agent("count", { schema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] } }).catch((error) => error.message)`)
      expect(result.content).toContain("without an answer that matches the schema")
      await until(async () => (await fixture.notices()).length > 0)
      expect(await fixture.notices()).toHaveLength(1)
    } finally { await fixture.close() }
  })

  it.each([
    [`agent("x", { model: "opus" })`, "has no option model. Its options are persona, label, schema, user_messages, cwd, max_llm_calls, needs_this_computer."],
    [`agent("  ")`, "needs a prompt string"],
    [`agent("x", { schema: { $ref: "#/$defs/none" } })`, "schema is not a JSON Schema"],
    [`agent("x", { max_llm_calls: 0 })`, "max_llm_calls must be an integer of at least 1"],
    [`tools.subagent({ persona: "general", prompt: "x" })`, "In a script, call agent() instead."],
  ])("refuses %s without a child", async (call, reason) => {
    const fixture = await open({ answer: () => handoff({ summary: "never" }) })
    try {
      const result = await fixture.script(`return await ${call}.catch((error) => error.message)`)
      expect(result.content).toContain(reason)
      expect(await fixture.children()).toEqual([])
    } finally { await fixture.close() }
  })

  it("counts the model calls of a child's script in the child's completion, and none of its own child's", async () => {
    const usageProfile = {
      profileId: "profile-1", authorityIncarnation: "incarnation-1",
      acquireAuthority: async (profileId: string) => ({ profileId, authorityIncarnation: "incarnation-1", append: async () => ({ kind: "appended" as const }), release: async () => {} }),
    }
    const fixture = await open({
      dispatch: { usageProfile },
      codeMode: { limits: { maxToolCalls: 2 } },
      answer: (request) => {
        if (request.includes("<prompt>")) return { text: "yes" }
        if (request.includes("LEAD-TASK") && !request.includes("tool_use")) return { tool: "code", input: { input: `await Promise.all([llm("ONE"), llm("TWO")]); return (await agent("LEAF", { persona: "worker" })).summary` } }
        return handoff({ summary: "done" })
      },
    })
    try {
      expect((await fixture.script(`return (await agent("LEAD-TASK")).summary`)).content).toBe("done")
      const [lead = ""] = await fixture.children()
      const usage = usageEntriesFromFacts(fixture.harness.store.read({ aggregateId: `session:${lead}`, types: ["model.usage.measured"] }))
      // The child's two requests, and the two of its script.
      expect(usage).toHaveLength(4)
      const [completed] = fixture.harness.store.read({ aggregateId: `session:${lead}`, types: ["subagent.completed"] })
      const counted = usage.flatMap((entry) => entry.coverage === "unmeasured" ? [] : [entry])
      const total = (value: (entry: (typeof counted)[number]) => number): number => counted.reduce((sum, entry) => sum + value(entry), 0)
      expect(completed?.payload).toMatchObject({
        inputTokens: total(({ tokens }) => tokens.input), outputTokens: total(({ tokens }) => tokens.output),
        cacheReadInputTokens: total(({ tokens }) => tokens.cacheRead ?? 0), cacheCreationInputTokens: total(({ tokens }) => tokens.cacheWrite),
        reasoningTokens: total(({ tokens }) => tokens.reasoning), totalTokens: 48,
      })
      expect(completed?.payload.totalCostUsd).toBeCloseTo(total(({ price }) => price.kind === "priced" ? price.estimatedUsd : 0), 10)
      expect(completed?.payload.totalCostUsd).toBeGreaterThan(0)
    } finally { await fixture.close() }
  })

  it("labels a call with the redacted start of its prompt", async () => {
    const fixture = await open({ answer: () => handoff({ summary: "done" }) })
    // The first 80 bytes of the token match no credential pattern, because they hold no dot.
    const credential = `eyJ${"a".repeat(100)}.${"b".repeat(20)}.${"c".repeat(20)}`
    try {
      await fixture.script(`await agent(${JSON.stringify(`${credential} is the key`)}); return 1`)
      const [call] = fixture.harness.store.read({ aggregateId: `session:${fixture.root.sessionId}`, types: ["tool.input.completed"] })
      expect(call?.payload.input).toMatchObject({ description: "[redacted secret] is the key" })
    } finally { await fixture.close() }
  })

  it("lends the slot of a child whose script waits on its own children, once for the script", async () => {
    // One slot serves the whole tree, so the tree stops when a waiting child keeps it.
    const nested = `const parts = await Promise.all([1, 2, 3].map((n) => agent("LEAF ITEM-" + n, { persona: "worker" })))
return parts.map(({ summary }) => summary).join(" ")`
    const running: number[] = []
    let now = 0
    const fixture = await open({
      slots: 1,
      answer: async (request) => {
        running.push(++now)
        await Bun.sleep(1)
        now -= 1
        if (!request.includes("LEAD-TASK")) return handoff({ summary: itemOf(request) })
        return request.includes("ITEM-3") ? handoff({ summary: /ITEM-1 ITEM-2 ITEM-3/.exec(request)?.[0] ?? "lost" }) : { tool: "code", input: { input: nested } }
      },
    })
    try {
      const result = await fixture.script(`return (await agent("LEAD-TASK", { label: "lead" })).summary`)
      expect(result.content).toBe("ITEM-1 ITEM-2 ITEM-3")
      // No request ran without the slot, also the one of the child that took its slot again.
      expect(Math.max(...running)).toBe(1)
      // One for the child, one for each of its three, and one to take the slot again.
      expect(fixture.acquisitions()).toBe(5)
    } finally { await fixture.close() }
  })

  it("sends no request without a slot, also when a child that lent its slot has spent its budget", async () => {
    const running: number[] = []
    let now = 0
    // The first request stays open until a second one runs beside it, so the overlap never depends on the clock.
    const overlapped = Promise.withResolvers<void>()
    const asked = new Map<string, number>()
    const fixture = await open({
      slots: 2,
      answer: async (request) => {
        running.push(++now)
        if (now === 2) overlapped.resolve()
        await overlapped.promise
        await Bun.sleep(1)
        now -= 1
        const lead = leadOf(request)
        if (lead === undefined) return handoff({ summary: "leaf" })
        const nth = (asked.get(lead) ?? 0) + 1
        asked.set(lead, nth)
        if (nth === 1) return { tool: "code", input: { input: `return (await agent("LEAF", { persona: "worker" })).summary` } }
        // The budget is spent, so the loop refuses the read and asks again in the same cycle.
        return nth === 2 ? { tool: "read", input: { path: "none" } } : handoff({ summary: lead })
      },
    })
    try {
      const result = await fixture.script(`return (await Promise.allSettled([1, 2, 3, 4].map((n) => agent("LEAD-" + n, { max_llm_calls: 1 })))).length`)
      expect(result.content).toBe("4")
      expect(Math.min(...asked.values())).toBeGreaterThanOrEqual(3)
      expect(Math.max(...running)).toBe(2)
    } finally { await fixture.close() }
  })

  it("takes a slot again before the walk repeats a request whose response dropped after its script lent the slot", async () => {
    let now = 0
    const running: number[] = []
    const asked = new Map<string, number>()
    const fixture = await open({
      slots: 1,
      answer: async (request) => {
        running.push(++now)
        await Bun.sleep(1)
        now -= 1
        const lead = leadOf(request)
        if (lead === undefined) return handoff({ summary: "leaf" })
        const nth = (asked.get(lead) ?? 0) + 1
        asked.set(lead, nth)
        return nth === 1 ? { tool: "code", input: { input: `return (await agent("LEAF", { persona: "worker" })).summary` }, drops: true } : handoff({ summary: lead })
      },
    })
    try {
      const result = await fixture.script(`return (await Promise.all([1, 2, 3, 4].map((n) => agent("LEAD-" + n)))).map((lead) => lead.summary)`)
      expect(JSON.parse(String(result.content))).toEqual(["LEAD-1", "LEAD-2", "LEAD-3", "LEAD-4"])
      expect([...asked.values()]).toEqual([2, 2, 2, 2])
      expect(Math.max(...running)).toBe(1)
    } finally { await fixture.close() }
  })

  it("pauses the children of a subagent's script with the subagent", async () => {
    const model = heldAnswer()
    const fixture = await open({
      answer: (request, signal) => !request.includes("LEAD-TASK") ? model.answer(request, signal) : { tool: "code", input: { input: `return await agent("LEAF", { persona: "worker" })` } },
    })
    const { harness } = fixture
    try {
      const pending = fixture.script(`return await agent("LEAD-TASK", { label: "lead" }).catch((error) => error.message)`)
      await model.asked
      const [parent = ""] = await fixture.children()
      const [leaf = ""] = (await harness.manager.read(parent))?.childSessionIds ?? []
      expect(await liveChildRun(harness.reader, parent)?.child.interrupt("person")).toBe(true)
      expect((await pending).content).toContain("was interrupted before it finished")
      expect(fixture.statuses(parent)).toEqual(["paused"])
      await until(() => fixture.statuses(leaf)[0] === "paused")
    } finally { await fixture.close() }
  })
})
