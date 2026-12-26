import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { registerTestChildRun } from "../../../helpers/live-child-run"
import { DebugLog } from "../../../../src/infra/diagnostics/debug-log.js"
import { EventReaderService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { createRuntimeSupervisor as createRuntimeSupervisorBase } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types.js"
import type { ChatRunnerDeps } from "../../../../src/orchestration/chat/runner.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createDeferred, createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorBaseDeps, type SupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { publishTestSubagent } from "../session/_session-manager-fixtures.js"

const createRuntimeSupervisor = createRuntimeSupervisorBase

let ctx: SupervisorTestContext

beforeEach(() => { ctx = createSupervisorTestContext() })
afterEach(async () => { await disposeSupervisorTestContext(ctx) })

function supervisor() {
  return createRuntimeSupervisor(supervisorBaseDeps(ctx))
}

function supervisorWithRunner(createRunner: (deps: ChatRunnerDeps) => Promise<ChatRunner>) {
  return createRuntimeSupervisor(supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner }))
}

describe("RuntimeSupervisor close tombstone", () => {
  test("releases state admission before awaited child settlement", async () => {
    const parent = await ctx.manager.createChat({
      id: "parent",
      conversationId: "parent-conversation",
      name: "Parent",
      initialState: "inactive",
    })
    const child = await publishTestSubagent(ctx.manager, ctx.baseDir, "child", parent, "parent-conversation")
    const interrupted = Promise.withResolvers<void>()
    const settlement = Promise.withResolvers<void>()
    const unregister = registerTestChildRun(ctx.runtime.runSync(EventReaderService), {
      sessionId: child,
      runId: "child-run",
      parentSessionId: parent,
      parentConversationId: "parent-conversation",
      parentToolCallId: "child-tool",
      settled: settlement.promise,
      stop: () => interrupted.resolve(),
      interrupt: async () => {},
    })
    try {
      const deleting = supervisor().deleteSession(parent)
      await interrupted.promise

      const sibling = await ctx.manager.createChat({ id: "sibling", name: "Sibling", initialState: "inactive" })
      expect(sibling).toBe("sibling")
      expect(await ctx.manager.read(parent)).not.toBeNull()

      settlement.resolve()
      await deleting
      expect(await ctx.manager.read(parent)).toBeNull()
      expect(await ctx.manager.read(child)).toBeNull()
    } finally {
      settlement.resolve()
      unregister()
    }
  })

  test("preserves a chat with visible user output before the tree flush is observable", async () => {
    const sup = supervisor()
    const sessionId = await sup.openSessionRuntime()
    ctx.sessionStore.appendPreRunnerOutput(sessionId, { kind: "userMessage", id: "user-visible", content: "visible but not tree-flushed", timestamp: 1, pending: false, injected: false })

    await sup.closeChat(sessionId)

    expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
  })

  test("a pre-readiness user turn prevents discard and survives close after supervisor recreation", async () => {
    const deferred = createDeferred<ChatRunner>()
    const creating = createDeferred<void>()
    const first = supervisorWithRunner(async () => { creating.resolve(); return deferred.promise })
    const sessionId = await first.openSessionRuntime()
    const entry = ctx.sessionStore.get(sessionId)
    if (entry?.kind !== "chat") throw new Error("expected chat shell")

    // Commit the user turn durably while the runner startup is still pending, so
    // no in-memory committed-id cache could persist past supervisor recreation.
    const sending = first.sendChat(sessionId, "remember me")
    try {
      await creating.promise
      expect(await durableUserCount(sessionId, entry.conversationId)).toBe(1)
      await expect(first.discardTransientChat(sessionId)).resolves.toEqual({ removed: false })

      const fresh = supervisorWithRunner(async (deps) => mockRunner(deps.sessionId))
      await fresh.activateSession(sessionId)
      await fresh.closeChat(sessionId)

      expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
      expect(ctx.sessionStore.has(sessionId)).toBe(false)
    } finally {
      deferred.resolve(mockRunner(sessionId))
      await sending.catch(() => {})
    }
  })

  test("renaming a transient chat marks its durable row user-named so it survives close", async () => {
    const sup = supervisorWithRunner(async (deps) => mockRunner(deps.sessionId))
    const sessionId = await sup.openSessionRuntime()
    await expect(sup.renameSession(sessionId, { title: "   " })).resolves.toBe(false)
    expect((await ctx.manager.read(sessionId))?.userNamed).toBeUndefined()

    await expect(sup.renameSession(sessionId, { title: "  My Research Chat  ", shortTitle: "My tab" })).resolves.toBe(true)
    await expect(sup.renameSession(sessionId, { title: "My Research Chat" })).resolves.toBe(true)

    const session = await ctx.manager.read(sessionId)
    expect(session?.label).toBe("My Research Chat")
    expect(session?.shortLabel).toBe("My tab")
    expect(session?.userNamed).toBe(true)
    const entry = ctx.sessionStore.get(sessionId)
    expect(entry?.kind === "chat" && entry.description).toBe("My Research Chat")

    // User naming is deliberate state: close deactivates instead of tombstoning.
    await sup.closeChat(sessionId)
    expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
  })

  test("a user rename gates generated titles: refused durably and never mirrored to the live entry", async () => {
    let captured: ChatRunnerDeps | undefined
    const sup = supervisorWithRunner(async (deps) => { captured = deps; return mockRunner(deps.sessionId) })
    const sessionId = await sup.openSessionRuntime()
    await sup.renameSession(sessionId, { title: "Chosen Name" })

    await sup.sendChat(sessionId, "first message")
    await sup.ensureChatRunner(sessionId)
    // The runner is created after the rename, so it skips generation outright.
    expect(captured?.suppressTitleGeneration).toBe(true)

    // A stray generated title (an in-flight LLM result) landing anyway is
    // refused by the durable gate and never reaches the live entry.
    const write = spyOn(ctx.manager, "updateLabel")
    try {
      captured?.onSessionName?.({ label: "Generated Title", shortLabel: "Gen" })
      expect(write).toHaveBeenCalledTimes(1)
      await expect(write.mock.results[0]!.value).resolves.toBe(false)
    } finally {
      write.mockRestore()
    }
    expect((await ctx.manager.read(sessionId))?.label).toBe("Chosen Name")
    const entry = ctx.sessionStore.get(sessionId)
    expect(entry?.kind === "chat" && entry.description).toBe("Chosen Name")
  })

  test("a generated title or chat metadata that the manager refuses is recorded at WARN and never rejects unhandled", async () => {
    let captured: ChatRunnerDeps | undefined
    const sup = supervisorWithRunner(async (deps) => { captured = deps; return mockRunner(deps.sessionId) })
    const sessionId = await sup.openSessionRuntime()
    await sup.sendChat(sessionId, "first message")
    await sup.ensureChatRunner(sessionId)
    spyOn(ctx.manager, "updateLabel").mockRejectedValue(new Error("label write refused"))
    spyOn(ctx.manager, "updateChatMetadata").mockRejectedValue(new Error("metadata write refused"))
    spyOn(DebugLog, "isOpen").mockReturnValue(true)
    const record = spyOn(DebugLog, "record").mockImplementation(() => {})
    try {
      captured?.onSessionName?.({ label: "Generated Title", shortLabel: "Gen" })
      captured?.onChatMetadata?.({ providerConversationId: "provider-1" })
      // bun test fails the running test on an unhandled rejection.
      await Bun.sleep(0)

      const records = record.mock.calls.map(([input]) => input).filter((input) => input.type === "log.warn" || input.type === "log.error")
      expect(records).toHaveLength(2)
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "log.warn", sessionId, payload: expect.objectContaining({ message: "record generated session name failed", error: "label write refused" }) }),
        expect.objectContaining({ type: "log.warn", sessionId, payload: expect.objectContaining({ message: "record chat metadata failed", error: "metadata write refused" }) }),
      ]))
    } finally {
      mock.restore()
    }
  })

  test("a blank chat that no runner ever served is discarded by its durable record, and one that the person named stays", async () => {
    const sup = supervisor()
    for (const id of ["blank", "named"]) await ctx.manager.createChat({ id, conversationId: `conv-${id}`, name: "New session" })
    await ctx.manager.updateLabel("named", { label: "Plan" }, "user")
    await expect(sup.discardTransientChat("blank")).resolves.toEqual({ removed: true })
    await expect(sup.discardTransientChat("named")).resolves.toEqual({ removed: false })
    await expect(sup.discardTransientChat("unknown")).resolves.toEqual({ removed: false })
    expect(await ctx.manager.read("blank")).toBeNull()
    expect(await ctx.manager.read("named")).not.toBeNull()
  })

  test("discarding a blank chat disposes its attached runner and removes the session", async () => {
    let blankRunner: ReturnType<typeof mockRunner> | undefined
    const sup = supervisorWithRunner(async (deps) => {
      blankRunner = mockRunner(deps.sessionId)
      return blankRunner
    })
    const blankId = await sup.openSessionRuntime()
    await sup.activateSession(blankId)
    const blank = ctx.sessionStore.get(blankId)
    expect(blank?.kind === "chat" && blank.runner !== null).toBe(true)
    await expect(sup.discardTransientChat(blankId)).resolves.toEqual({ removed: true })
    await expect(sup.renameSession(blankId, { title: "Name" })).resolves.toBe(false)
    expect(blankRunner?.disposeCalls()).toBe(1)
    expect(ctx.sessionStore.has(blankId)).toBe(false)
    expect(await ctx.manager.read(blankId)).toBeNull()
  })
})

async function durableUserCount(sessionId: string, conversationId: string): Promise<number> {
  const tree = await tryOpenConversationTree({ conversationId, sessionId, store: ctx.runtime.runSync(EventReaderService) })
  if (!tree) return 0
  try {
    return (await tree.getBranch()).filter((e) => e.kind === "message" && e.message.kind === "user").length
  } finally {
    tree.dispose()
  }
}
