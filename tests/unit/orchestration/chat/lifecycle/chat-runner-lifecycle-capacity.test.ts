import { describe, expect, it, spyOn } from "bun:test"

import type { TurnParkState } from "../../../../../src/infra/substrate/events/agent-loop-events"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log"
import { asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import type { AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types"
import { composeModuleRuntimes } from "../../../../../src/infra/definitions/modules/module-runtime"
import { registerCapacityWaits, type UnservedWait } from "../../../../../src/orchestration/session/control/capacity-wait"
import { putCapacityWait, readCapacityWaits } from "../../../../../src/orchestration/session/control/capacity-wait-cell"
import { exhaustedProvidersCopy, type CapacityHold } from "../../../../../src/infra/providers/llm/errors/provider-error-copy"
import { createChatInvocationCompletion } from "../../../../../src/orchestration/chat/runner-completion"
import { temporaryDirectories } from "../../../../helpers/directories"
import { flushMicrotasks, makeLifecycle, useStore } from "./_chat-runner-lifecycle-fixtures"

const makeDirectory = temporaryDirectories()
const CAUSE_OF_HOLD = { usage_limit: "quota", rate_limit: "rate_limit", recheck: "connection" } as const

/** A run that no route served until `atMs`, which `hold` held it to. */
const spent = (atMs: number, hold: CapacityHold = { kind: "usage_limit", stated: true }): AgentRunResult => {
  const candidates = [{ provider: "ChatGPT", cause: CAUSE_OF_HOLD[hold.kind], detail: "spent", reset: { atMs, hold } }]
  return { servedRequests: 0, durationMs: 1, terminal: { kind: "api_error", message: "No access provider can run the model", copy: exhaustedProvidersCopy(candidates), recovery: { kind: "at", atMs, hold } } }
}

/** A lifecycle on a real store whose capacity ledger is registered, as the
 *  executor composes a chat; `unattended` makes it the root chat of an
 *  unattended one-shot Agent Client Protocol run. */
function capacityLifecycle(prefix: string, options: { readonly unattended?: true } = {}) {
  let store!: ReturnType<typeof useStore>
  let ledger!: ReturnType<typeof registerCapacityWaits>
  const made = makeLifecycle(undefined, (prepared) => {
    store = useStore(prepared, makeDirectory(prefix))
    ledger = registerCapacityWaits(prepared.infra.eventStore, { reader: prepared.infra.eventStore, writer: asAsyncEventWriter(store) })
    if (options.unattended) prepared.rootChatCompletion = createChatInvocationCompletion(undefined, true)
  })
  const turnEnds: string[] = []
  made.deps.treeWriter.commitTurnEnd = async (by) => { turnEnds.push(String(by)); return { kind: "user", content: "interrupted", origin: "system" } }
  const rows = () => readCapacityWaits(made.deps.infra.eventStore)
  const owe = (continuesAt: number, unserved?: UnservedWait) => putCapacityWait(asAsyncEventWriter(store), { sessionId: made.deps.sessionId, continuesAt, ...(unserved === undefined ? {} : { unserved }) })
  const dispose = async () => {
    made.state.end()
    made.resolvers.at(-1)?.({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } })
    await made.lifecycle.settle()
    await made.lifecycle.terminateBackgroundWorks()
    await made.deps.treeWriter.dispose()
    ledger.dispose()
    store.close()
  }
  return { ...made, turnEnds, rows, owe, dispose }
}

describe("chat runner lifecycle capacity wait", () => {
  it("waits for model capacity until the stated time and continues the same turn on its own, with no stop for the person; an interrupt ends the wait with the person's turn end", async () => {
    const { lifecycle, resolvers, deps, eventBus } = makeLifecycle()
    // A chat that waits for capacity continues by itself, so it records no stop (ARCH-SESSIONS-051).
    const turnFacts: string[] = []
    const record = deps.infra.sessionEventWriter.record
    deps.infra.sessionEventWriter.record = (fact, ...rest) => {
      if (fact.type === "chat.turn.stopped" || fact.type === "chat.turn.started") turnFacts.push(fact.type)
      return record(fact, ...rest)
    }
    const turnEnds: string[] = []
    deps.treeWriter.commitTurnEnd = async (by) => { turnEnds.push(String(by)); return { kind: "user", content: "interrupted", origin: "system" } }
    let waitsShown = 0
    const { promise: secondWaitShown, resolve: showSecondWait } = Promise.withResolvers<void>()
    eventBus.subscribeToType("agent.notice.changed", ({ data: { operation } }) => {
      if (operation.type !== "upsert" || operation.notice.title !== "Waiting for model capacity") return
      waitsShown += 1
      if (waitsShown === 2) showSecondWait()
    }, { deliveryClass: "ui", delivery: "direct" })
    lifecycle.enqueueInput("first message")
    await flushMicrotasks()
    const continuesAt = Date.now() + 10
    resolvers[0]?.(spent(continuesAt))
    while (resolvers.length < 2) await flushMicrotasks()
    expect(Date.now()).toBeGreaterThanOrEqual(continuesAt)
    expect(lifecycle.turnState).toBe("active")

    // A wait far ahead, so that the interrupt lands inside it however slowly
    // the runner reaches the interrupt.
    resolvers[1]?.(spent(Date.now() + 60_000))
    await secondWaitShown
    expect(turnFacts).toEqual(["chat.turn.started"])
    expect(lifecycle.interruptGeneration()).toBe(true)
    while (lifecycle.turnState !== "idle") await flushMicrotasks()
    expect(resolvers.length).toBe(2)
    expect(turnEnds).toEqual(["person"])
    expect(turnFacts).toEqual(["chat.turn.started"])
  })

  it("resumes on attach a turn whose row owes a capacity wait ahead, which waits under the host: hold answers and the runtime's stop ends it with no request; nothing owed starts nothing", async () => {
    const chat = capacityLifecycle("flywheel-owed-capacity-")
    const notices: string[] = []
    chat.eventBus.subscribeToType("agent.notice.changed", (event) => {
      const { operation } = event.data
      if (operation.type === "upsert") notices.push(operation.notice.title)
    }, { deliveryClass: "ui", delivery: "direct" })
    try {
      expect(await chat.lifecycle.awaitOwedCapacity()).toBe(false)
      expect(chat.lifecycle.turnState).toBe("idle")

      const continuesAt = Date.now() + 60_000
      await chat.owe(continuesAt)
      expect(await chat.lifecycle.awaitOwedCapacity()).toBe(true)
      while (chat.resolvers.length < 1) await flushMicrotasks()
      // The runner reads the Resume and assembles its runtime before its
      // first request, which the account's availability refuses until the
      // row's time.
      const runner = chat.runnerOptions[0]?.lifecycle
      expect(runner?.inputSource?.drainPending()?.kind).toBe("resume")
      const modules = composeModuleRuntimes([])
      await runner?.onRuntimeAssembled?.({ modules })
      chat.resolvers[0]?.(spent(continuesAt))
      while (!notices.includes("Waiting for model capacity")) await flushMicrotasks()
      expect(chat.lifecycle.turnState).toBe("active")
      expect(await chat.lifecycle.hold()).toBe(modules)

      expect(chat.lifecycle.abortRunningTurn()).toBe(true)
      await chat.lifecycle.settle()
      expect(chat.lifecycle.turnState).toBe("idle")
      expect(chat.resolvers.length).toBe(1)
      expect(chat.turnEnds).toEqual([])
    } finally {
      await chat.dispose()
    }
  })

  // No shared state refuses a request that a rate limit or an outage held, so the recorded time must hold it.
  it.each([
    ["an outage holds its first request until the recorded time", "unavailable", false, true],
    ["a rate limit holds its first request until the recorded time", "rate_limited", false, true],
    ["a person's message sends its request at once", "unavailable", true, false],
    ["a spent limit is left to the request's walk, which reads whether it still stands", "spent", false, false],
  ] as const)("resumes on attach a turn that waited: %s", async (_name, reason, message, refuses) => {
    const chat = capacityLifecycle("flywheel-owed-trouble-")
    try {
      const continuesAt = Date.now() + 60_000
      const unserved = { model: "gpt-5.5", reason, ...(reason === "spent" ? {} : { answer: "OpenAI: HTTP 503, busy." }) }
      await chat.owe(continuesAt, unserved)
      expect(await chat.lifecycle.awaitOwedCapacity()).toBe(true)
      while (chat.resolvers.length < 1) await flushMicrotasks()
      if (message) chat.lifecycle.enqueueInput("try now")
      const assembled = () => Promise.resolve(chat.runnerOptions[0]?.lifecycle.onRuntimeAssembled?.({ modules: composeModuleRuntimes([]) })).then(() => undefined, (error: unknown) => error)
      const refusal = await assembled()
      if (refuses) expect(refusal).toMatchObject({ _tag: "AllCandidatesExhausted", recovery: { kind: "at", atMs: continuesAt }, unserved })
      else expect(refusal).toBeUndefined()
      // The recorded wait holds one request only: the one after it, such as after a recheck, is sent.
      expect(await assembled()).toBeUndefined()
    } finally {
      await chat.dispose()
    }
  })

  it("withdraws a capacity row once the turn that continued from it parks, and leaves a row it never continued from owed", async () => {
    const chat = capacityLifecycle("flywheel-chat-capacity-")
    const records: Array<{ readonly type: string; readonly payload?: unknown }> = []
    const recordSpy = spyOn(DebugLog, "record").mockImplementation((entry) => { records.push(entry) })
    const park = (state: TurnParkState) => chat.runnerOptions.at(-1)?.lifecycle.onTurnParked?.({
      handoffWritten: false, turnCount: 1, activeBackgroundCount: 0, parkedOnBackgroundWork: false, waitRequested: false, userResumeRequired: false, park: state,
    })
    try {
      // A row an earlier executor left, which no run of this one continued,
      // stays owed when a turn of the session parks.
      await chat.owe(Date.now() + 60_000)
      chat.lifecycle.enqueueInput("first message")
      while (chat.resolvers.length < 1) await flushMicrotasks()
      await park("idle")
      expect(await chat.rows()).toHaveLength(1)

      chat.resolvers[0]?.(spent(Date.now() + 10))
      while (chat.resolvers.length < 2) await flushMicrotasks()
      // The arm lands beside the wait, which does not wait for it. The run
      // that continues keeps the wait owed until its turn ends.
      while ((await chat.rows()).some(({ continuesAt }) => continuesAt > Date.now())) await flushMicrotasks()
      expect(await chat.rows()).toHaveLength(1)

      await park("idle")
      expect(await chat.rows()).toEqual([])
      expect(records.filter(({ type }) => type === "agent.capacity_wait").map(({ payload }) => payload)).toContainEqual({ event: "withdrawn", sessionId: chat.deps.sessionId, reason: "continued" })
    } finally {
      recordSpy.mockRestore()
      await chat.dispose()
    }
  })

  for (const stated of [true, false]) {
  it(`ends an unattended one-shot chat's turn at once when every route's usage limit or credit is spent ${stated ? "until a stated reset, names that time" : "with no stated reset, says that no reset time is known"}, and arms no wait (PI-AGENT-128)`, async () => {
    const chat = capacityLifecycle("flywheel-unattended-capacity-", { unattended: true })
    const notices: string[] = []
    chat.eventBus.subscribeToType("agent.notice.changed", ({ data: { operation } }) => {
      if (operation.type === "upsert") notices.push(operation.notice.title)
    }, { deliveryClass: "ui", delivery: "direct" })
    try {
      chat.lifecycle.enqueueInput("first message")
      while (chat.resolvers.length < 1) await flushMicrotasks()
      const resetsAt = Date.now() + 3_600_000
      chat.resolvers[0]?.(spent(resetsAt, { kind: "usage_limit", stated }))
      while (chat.lifecycle.turnState !== "idle") await flushMicrotasks()
      expect(chat.resolvers.length).toBe(1)
      expect(notices).not.toContain("Waiting for model capacity")
      expect(await chat.rows()).toEqual([])
      expect(chat.failures.join("\n")).toContain(new Date(resetsAt).toLocaleString())
      if (stated) expect(chat.failures.join("\n")).not.toContain("No reset time is known.")
      else expect(chat.failures.join("\n")).toContain("No reset time is known.")
    } finally {
      await chat.dispose()
    }
  })
  }

  for (const [hold, routes] of [[{ kind: "rate_limit" }, "is rate limited until a time that its provider stated"], [{ kind: "recheck" }, "lost its connection"]] as const) {
    it(`waits and continues in an unattended one-shot chat whose every route ${routes}, which clears by itself (PI-AGENT-118)`, async () => {
      const chat = capacityLifecycle(`flywheel-unattended-${hold.kind}-`, { unattended: true })
      try {
        chat.lifecycle.enqueueInput("first message")
        while (chat.resolvers.length < 1) await flushMicrotasks()
        const clearsAt = Date.now() + 10
        chat.resolvers[0]?.(spent(clearsAt, hold))
        while (chat.resolvers.length < 2) await flushMicrotasks()
        expect(Date.now()).toBeGreaterThanOrEqual(clearsAt)
        expect(chat.lifecycle.turnState).toBe("active")
      } finally {
        await chat.dispose()
      }
    })
  }
})
