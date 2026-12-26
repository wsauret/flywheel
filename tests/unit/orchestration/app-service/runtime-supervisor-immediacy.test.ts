import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import type { ChatRunner } from "../../../../src/orchestration/chat/runner-types.js"
import type { SessionStore } from "../../../../src/orchestration/session-store/types.js"
import { EventReaderService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { NO_MODULE_RUNTIMES } from "../../../../src/infra/definitions/modules/module-runtime.js"
import { createBackgroundWorkRegistry } from "../../../../src/orchestration/session/control/background-work/background-work.js"
import { createForegroundBashHoldController } from "../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js"
import { registerLiveSessionControl } from "../../../../src/orchestration/session/control/live-session-control.js"
import { createDeferred, createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorBaseDeps, supervisorWithRunner, type SupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { fakeSessionStore, workflowEntry } from "./_frontend-projection-fixtures.js"
import { publishTestWorkflow, startTestWorkflowMember } from "../session/_session-manager-fixtures.js"

let ctx: SupervisorTestContext
beforeEach(() => { ctx = createSupervisorTestContext() })
afterEach(async () => { await disposeSupervisorTestContext(ctx) })

describe("RuntimeSupervisor preemptive immediacy and two-phase lifecycle", () => {
  test("bash detach needs a runner, then detach and interrupt bypass a single blocked compact", async () => {
    const blocked = createDeferred<boolean>()
    const compactStarted = createDeferred<void>()
    const released: string[] = []
    let held = true
    let interruptCalls = 0
    let compactCalls = 0
    const supervisor = supervisorWithRunner(ctx, async (deps) => mockRunner(deps.sessionId, {
      compact: () => { compactCalls += 1; compactStarted.resolve(); return blocked.promise },
      releaseForegroundBash: (toolUseId) => {
        released.push(toolUseId)
        if (!held) return false
        held = false
        return true
      },
      interrupt: () => { interruptCalls += 1; return true },
    }))
    expect(supervisor.releaseForegroundBash("unknown", "toolu_bash")).toBe(false)
    const sessionId = await supervisor.openSessionRuntime()
    expect(supervisor.releaseForegroundBash(sessionId, "toolu_bash")).toBe(false)
    await expect(supervisor.sendChat(sessionId, "first turn")).resolves.toEqual({ ok: true })
    await supervisor.ensureChatRunner(sessionId)
    ctx.sessionStore.updateChatEntry(sessionId, { runnerState: "streaming" })

    // The ordered compact command parks in the mailbox; interrupt is preemptive
    // and must resolve without waiting for the mailbox to drain.
    const pendingCompact = supervisor.compactChat(sessionId)
    await compactStarted.promise
    try {
      expect(supervisor.releaseForegroundBash(sessionId, "toolu_bash")).toBe(true)
      expect(supervisor.releaseForegroundBash(sessionId, "toolu_bash")).toBe(false)
      expect(released).toEqual(["toolu_bash", "toolu_bash"])
      expect(interruptCalls).toBe(0)
      const interrupted = supervisor.interruptSession(sessionId, "person")
      expect(interruptCalls).toBe(1)
      expect(await interrupted).toBe(true)
    } finally {
      blocked.resolve(true)
    }
    await expect(pendingCompact).resolves.toBe(true)
    expect(compactCalls).toBe(1)
  })

  test("bash detach releases queued input before logical-turn durability settles", async () => {
    const durability = createDeferred<void>()
    const injected: string[] = []
    const released: string[] = []
    const order: string[] = []
    const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, ctx.sessionStore, {
      createRunner: async (deps) => mockRunner(deps.sessionId, {
        awaitLogicalTurnDurability: () => durability.promise,
        send: async (input) => {
          order.push("inject")
          injected.push(typeof input === "string" ? input : input.text)
          return "accepted"
        },
        releaseForegroundBash: (toolUseId) => {
          released.push(toolUseId)
          return true
        },
      }),
      reconcileChildSessionCompletions: async () => {
        order.push("reconcile")
        return { reconciledCount: 0, workflowAggregateReads: 0 }
      },
    }))
    const sessionId = await supervisor.openSessionRuntime()
    await expect(supervisor.sendChat(sessionId, "first turn")).resolves.toEqual({ ok: true })
    await supervisor.ensureChatRunner(sessionId)
    order.length = 0

    const queuedSend = supervisor.sendChat(sessionId, "send after detach")
    await Bun.sleep(0)
    expect(supervisor.releaseForegroundBash(sessionId, "toolu_bash")).toBe(true)
    await Bun.sleep(0)

    expect(released).toEqual(["toolu_bash"])
    expect(injected).toEqual(["send after detach"])
    expect(order).toEqual(["inject", "reconcile"])
    durability.resolve()
    await expect(queuedSend).resolves.toEqual({ ok: true })
  })

  test("bash detach and a planned replacement's foreground move reach a live workflow member, which has no chat actor", async () => {
    const reader = ctx.runtime.runSync(EventReaderService)
    const sessionId = "workflow-session"
    ctx.sessionStore.openSessionRuntime({ sessionId, kind: "workflow-agent", workflowId: "workflow", conversationId: "agent-conversation" })
    const shown: (readonly string[] | undefined)[] = []
    const controller = createForegroundBashHoldController(ids => {
      ctx.sessionStore.updateEntry(sessionId, { activeForegroundBashToolCallIds: ids })
      shown.push(ctx.sessionStore.get(sessionId)?.activeForegroundBashToolCallIds)
    })
    const unregister = registerLiveSessionControl(reader, {
      sessionId, state: async () => "running", deliver: async (_input, decide) => decide("running"), notify: async () => false,
      member: {
        workflowId: "workflow", modules: async () => NO_MODULE_RUNTIMES, backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
        compact: async () => false, interrupt: async () => false, terminateBackgroundWork: () => false,
        releaseForegroundBash: id => controller.release(id), transferForegroundForReplacement: () => controller.transferForReplacement(),
      },
    })
    const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx), served: true, beginStop: () => true })
    let stop: Promise<void> | undefined
    try {
      const hold = controller.register("toolu_bash")
      expect(ctx.sessionStore.get(sessionId)?.activeForegroundBashToolCallIds).toEqual(["toolu_bash"])
      expect(supervisor.releaseForegroundBash(sessionId, "toolu_bash")).toBe(true)
      expect(ctx.sessionStore.get(sessionId)?.activeForegroundBashToolCallIds).toEqual([])
      await expect(hold.released).resolves.toBe("user_detach")
      expect(supervisor.releaseForegroundBash(sessionId, "toolu_bash")).toBe(false)
      hold.cleanup()

      const held = controller.register("toolu_replaced")
      stop = supervisor.disposeAll()
      await expect(held.released).resolves.toBe("replacement")
      // The stop closes the session as soon as its commands moved, so the move is read where it was shown.
      expect(shown).toEqual([["toolu_bash"], [], ["toolu_replaced"], []])
      held.cleanup()
      await stop
    } finally {
      unregister()
      controller.dispose()
      await (stop ?? supervisor.disposeAll())
    }
  })

  test("a compact reaches a workflow member that registers while the compact waits for auth admission", async () => {
    const reader = ctx.runtime.runSync(EventReaderService)
    const sessionId = "workflow-session"
    ctx.sessionStore.openSessionRuntime({ sessionId, kind: "workflow-agent", workflowId: "workflow", conversationId: "agent-conversation" })
    let compactCalls = 0
    let unregister = () => {}
    const base = supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: async (deps) => mockRunner(deps.sessionId) })
    const capabilities = await base.runnerCapabilities()
    const supervisor = createRuntimeSupervisor({
      ...base,
      runnerCapabilities: async () => ({
        ...capabilities,
        authAdmission: {
          ...capabilities.authAdmission,
          admit: async (id) => {
            // Workflow startup registers the member after the supervisor's lookup found none.
            unregister = registerLiveSessionControl(reader, {
              sessionId, state: async () => "running", deliver: async (_input, decide) => decide("running"), notify: async () => false,
              member: {
                workflowId: "workflow", modules: async () => NO_MODULE_RUNTIMES, backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
                compact: async () => { compactCalls += 1; return true }, interrupt: async () => false, terminateBackgroundWork: () => false,
                releaseForegroundBash: () => false, transferForegroundForReplacement: async () => {},
              },
            })
            return capabilities.authAdmission.admit(id)
          },
        },
      }),
    })
    try {
      await expect(supervisor.compactChat(sessionId)).resolves.toBe(true)
      expect(compactCalls).toBe(1)
    } finally {
      unregister()
      await supervisor.disposeAll()
    }
  })

  test("deleting during delayed startup cannot leave a listable half-active session", async () => {
    const deferred = createDeferred<ChatRunner>()
    const creating = createDeferred<void>()
    let attachCalls = 0
    const wrappedStore: SessionStore = {
      ...ctx.sessionStore,
      attachChatRunner: (id, runner) => { attachCalls += 1; return ctx.sessionStore.attachChatRunner(id, runner) },
    }
    const runner = mockRunner("late-delete")
    const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, wrappedStore, {
      createRunner: async () => {
        creating.resolve()
        return deferred.promise
      },
    }))
    const sessionId = await supervisor.openSessionRuntime()
    const startup = supervisor.ensureChatRunner(sessionId).catch((err) => err)
    await creating.promise

    const remove = supervisor.deleteSession(sessionId)
    deferred.resolve(runner)
    await expect(remove).resolves.toBe(true)
    await startup

    expect(attachCalls).toBe(0)
    expect(runner.disposeCalls()).toBe(1)
    expect(ctx.sessionStore.allIds()).not.toContain(sessionId)
    expect(await ctx.manager.read(sessionId)).toBeNull()
  })

  test("close prepares the active runner for durable shutdown with Close chat's cut before tearing it down", async () => {
    let abortCalls = 0
    const stops: string[] = []
    const supervisor = supervisorWithRunner(ctx, async (deps) => mockRunner(deps.sessionId, {
      abort: () => { abortCalls += 1 },
      prepareForShutdown: (by) => { stops.push(by) },
    }))
    const sessionId = await supervisor.openSessionRuntime()
    await expect(supervisor.sendChat(sessionId, "keep me")).resolves.toEqual({ ok: true })
    await supervisor.ensureChatRunner(sessionId)

    await expect(supervisor.closeChat(sessionId)).resolves.toBe(true)
    // Its record waits for the person even when the turn waited on background work.
    expect(stops).toEqual(["close"])
    expect(abortCalls).toBe(0)
    expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
  })

  test("closing a workflow member waits for the session store to finish removal", async () => {
    const workflowId = await publishTestWorkflow(ctx.manager, { id: "workflow-close", name: "Workflow", workflowDefinitionId: "workflow" })
    const sessionId = await startTestWorkflowMember(ctx.manager, ctx.store, workflowId)
    const entries = new Map([[sessionId, workflowEntry()]])
    const base = fakeSessionStore(entries)
    const release = Promise.withResolvers<void>()
    const removing = Promise.withResolvers<string>()
    const sessionStore: SessionStore = {
      ...base,
      remove: async (id) => {
        removing.resolve(id)
        await release.promise
        entries.delete(id)
        await ctx.manager.updateLifecycleState(id, "inactive")
      },
    }
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps(ctx, sessionStore, { createRunner: async (deps) => mockRunner(deps.sessionId) }),
    })

    let closed = false
    const closing = supervisor.closeChat(sessionId).then(result => { closed = true; return result })
    expect(await removing.promise).toBe(sessionId)
    expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("active")
    expect(closed).toBe(false)
    release.resolve()

    await expect(closing).resolves.toBe(true)
    expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
  })

  test("a stop shelves every turn and ends each runner before it writes that session's outcome", async () => {
    const order: string[] = []
    const disposals = new Map<string, PromiseWithResolvers<void>>()
    const finishDisposal = Promise.withResolvers<void>()
    const deps = supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: async ({ sessionId }) => mockRunner(sessionId, {
      interrupt: () => { order.push(`interrupt:${sessionId}`); return true },
      // The teardown verb, not interrupt: only Escape records user intent.
      prepareForShutdown: () => { order.push(`shelve:${sessionId}`) },
      dispose: async () => {
        disposals.get(sessionId)?.resolve()
        await finishDisposal.promise
        order.push(`disposed:${sessionId}`)
      },
    }) })
    const supervisor = createRuntimeSupervisor({
      ...deps, clientsHold: () => true, served: true,
      manager: {
        ...ctx.manager,
        async updateChatMetadata(id, metadata) {
          order.push(`metadata:${id}`)
          await ctx.manager.updateChatMetadata(id, metadata)
        },
        async updateLifecycleState(id, state) {
          order.push(`${state}:${id}`)
          await ctx.manager.updateLifecycleState(id, state)
        },
      },
    })
    const first = await supervisor.openSessionRuntime()
    await supervisor.ensureChatRunner(first)
    const second = await supervisor.openSessionRuntime()
    await supervisor.ensureChatRunner(second)
    order.length = 0
    for (const id of [first, second]) {
      disposals.set(id, Promise.withResolvers<void>())
      ctx.sessionStore.updateChatEntry(id, { providerConversationId: `provider-${id}` })
    }

    const stop = supervisor.disposeAll()
    try {
      await Promise.all([...disposals.values()].map(({ promise }) => promise))
      expect(order.toSorted()).toEqual([`shelve:${first}`, `shelve:${second}`].toSorted())
      for (const id of [first, second]) expect((await ctx.manager.read(id))?.lifecycleState).toBe("active")
    } finally {
      finishDisposal.resolve()
      await stop
    }

    for (const id of [first, second]) {
      expect(order.filter((step) => step.endsWith(`:${id}`))).toEqual([`shelve:${id}`, `disposed:${id}`, `metadata:${id}`, `inactive:${id}`])
      expect(await ctx.manager.read(id)).toMatchObject({ lifecycleState: "inactive", providerConversationId: `provider-${id}` })
    }
  })

  test("a failed session-store disposal does not skip the sessions' own settlement", async () => {
    const failing: SessionStore = {
      ...ctx.sessionStore,
      disposeAll: async () => { throw new Error("session disposal boom") },
    }
    const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, failing, { createRunner: async (deps) => mockRunner(deps.sessionId) }))
    const sessionId = await supervisor.openSessionRuntime()

    await expect(supervisor.disposeAll()).rejects.toThrow(AggregateError)

    // The blank shell is a tombstone disposition: its settlement ran even though
    // the store's own disposal ended unsafely.
    expect(await ctx.manager.read(sessionId)).toBeNull()
  })
})
