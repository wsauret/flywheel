import { describe, expect, test } from "bun:test"
import { registerTestChildRun } from "../../../helpers/live-child-run"
import { liveChildRun } from "../../../../src/orchestration/session/control/live-session-control.js"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { FrontendMutation } from "../../../../src/protocol/runtime/app-service-types.js"
import { createChatRunner } from "../../../../src/orchestration/chat/runner.js"
import { continueAfterReplacement } from "../../../../src/orchestration/app-service/executor/execution/replacement-continuation.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { buildSubagentPaused } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { readChatTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { CONTINUATION_MESSAGES, continuedSinceTurnEnd, crashedBeforeProgress, interruptedTurnEnd } from "../../../../src/orchestration/session/conversation/turn-end-record.js"
import { authorizePlannedSessionContinuation, awaitsPlannedContinuation, createContinuationLanes, interruptChildForReplacement, recordOwedPersonInterrupt, retirePlannedSessionContinuation } from "../../../../src/orchestration/session/control/planned-session-continuation.js"
import { readPlannedSessionContinuationAsync } from "../../../../src/orchestration/session/conversation/tree/planned-continuation-cell.js"
import { prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { entryRuntimeDefaults } from "../../../../src/orchestration/session-store/entry-defaults.js"
import type { SessionStore } from "../../../../src/orchestration/session-store/types.js"
import type { ChatSessionEntry } from "../../../helpers/session-entries.js"
import { createSessionViewLoader } from "../../../../src/orchestration/app-service/projections/session-view.js"
import { mockRunner, supervisorBaseDeps, resumeDispatch } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { HANDOFF, withProject, append, userTurn, recordTurnEnd, cutChat, CHILD, CHILD_CONVERSATION, CHILD_RUN, runningChild, childControls, NO_CHAT_ATTACH, successorContinues, slowToEndModel, admissionStreamingFrom, predecessorChat } from "./_replacement-person-interrupt-fixture"

describe("a person's interrupt of a session a successor owes its continuation", () => {
  test("the first request after automatic crash recovery commits its own Resume before the model responds", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId } = await cutChat(ctx, writer, true)
      const model = slowToEndModel()
      const admission = admissionStreamingFrom(model.client)
      const store = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor({
        ...supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: (deps) => createChatRunner({ ...deps, authAdmission: admission }) }),
        sessionViewLoader: createSessionViewLoader({ reader: store, projectionReader: store }),
      })
      try {
        expect(await continueAfterReplacement({
          reader: store, projectionReader: store, writer, manager: ctx.manager, lanes: ctx.continuationLanes, supervisor,
          keep: async () => {}, dispatch: resumeDispatch(async (mutation) => {
            const outcome = await supervisor.resumeChat(mutation.sessionId)
            return outcome.ok ? outcome : { ok: false, error: outcome.reason }
          }),
          resumePlannedWorkflow: async () => { throw new Error("not a workflow") }, handoffId: HANDOFF, settled: () => {},
        })).toEqual([sessionId])
        await model.requested
        const tree = await tryOpenConversationTree({ conversationId, sessionId, store, writer })
        if (!tree) throw new Error("missing conversation")
        try {
          const tail = await tree.getBranchTail(() => false)
          expect(continuedSinceTurnEnd(tail)).toBe(true)
          expect(crashedBeforeProgress(tail)).toBe(true)
        } finally {
          tree.dispose()
        }
      } finally {
        model.unwind()
        await supervisor.disposeAll()
      }
    })
  })

  test("in the predecessor, an interrupt that arrives while the cut is cutting the running turn wins: the person's turn end stands over the cut, and the successor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
      expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
      await model.requested

      const cut = supervisor.interruptForReplacement(HANDOFF)
      // The cut has written the row and aborted the turn, whose stream is
      // still ending: the person's Escape lands now.
      await model.aborted
      const interrupt = supervisor.interruptSession(sessionId, "person")
      model.unwind()

      expect(await cut).toEqual([sessionId])
      expect(await interrupt).toBe(true)
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), sessionId)).toBeNull()
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      await supervisor.disposeAll()
    })
  })

  test("in the predecessor, an interrupt that arrives while the stop cuts a turn admitted after the cut wins: the person's turn end stands over the cut, the stop closes the session, and the successor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
      expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
      await model.requested

      // The executor heard the handoff after the cut, so its stop cuts the
      // turn; the person's Escape lands while that turn's stream is ending.
      const stop = supervisor.disposeAll()
      await model.aborted
      const interrupt = supervisor.interruptSession(sessionId, "person")
      model.unwind()

      await stop
      expect(await interrupt).toBe(true)
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), sessionId)).toBeNull()
      expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
    })
  })

  test("in the predecessor, an interrupt that lands while the stop ends an owed chat's runner, its store entry still resident, is recorded through the conversation's writer, and the successor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      // The stop has ended the chat's runner, which answers so; the store
      // entry that holds it is not removed yet.
      const entry: ChatSessionEntry = {
        ...entryRuntimeDefaults(() => [], 0),
        kind: "chat",
        description: chat.sessionId,
        conversationId: chat.conversationId,
        runnerState: "idle",
        runner: mockRunner(chat.sessionId, { interruptPlannedCut: async () => "ended" }),
      }
      const store: SessionStore = { ...ctx.sessionStore, get: (sessionId) => sessionId === chat.sessionId ? entry : undefined, activeRunner: () => null }
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, store))

      expect(await supervisor.interruptSession(chat.sessionId, "person")).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      await supervisor.disposeAll()
    })
  })

  test("an interrupt whose turn in the session's lane does not come within the cut limit records the person's turn end through the conversation's writer, and its later turn does nothing", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      const lanes = createContinuationLanes({ interruptWaitLimitMs: 5 })
      // A step ahead of the interrupt never settles, as a cut whose turn
      // never unwinds.
      const stuck = Promise.withResolvers<void>()
      const ahead = lanes.run(chat.sessionId, () => stuck.promise)

      const interrupted = await lanes.interrupt({ by: "person",
        reader: asAsyncEventReadSurface(ctx.store),
        projectionReader: asAsyncEventReadSurface(ctx.store),
        writer,
        manager: ctx.manager,
        sessionId: chat.sessionId,
        runs: () => false,
        interrupt: () => false,
      })

      expect(interrupted).toBe(true)
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
      const personRecords = () => ctx.store.read({ aggregateId: `conversation:${chat.conversationId}`, types: ["chat.entries.appended"] })
        .flatMap((batch) => Array.isArray(batch.payload.entries) ? batch.payload.entries : [])
        .filter((stored: { readonly id?: unknown }) => typeof stored.id === "string" && stored.id.startsWith("itb-paused-person-"))
      expect(personRecords()).toHaveLength(1)
      stuck.resolve()
      await ahead
      // The interrupt's own turn comes now and records nothing more.
      await lanes.run(chat.sessionId, async () => {})
      expect(personRecords()).toHaveLength(1)
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
    })
  })

  test("in the predecessor, an interrupt past the cut limit while the cut's turn still unwinds is recorded by the chat's runner behind the cut's record, so the person's turn end is the last one", async () => {
    await withProject(async (ctx, writer) => {
      const bounded = { ...ctx, continuationLanes: createContinuationLanes({ interruptWaitLimitMs: 5 }) }
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(bounded, writer)
      expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
      await model.requested

      // The cut aborted the turn, whose stream does not end within the limit.
      const cut = supervisor.interruptForReplacement(HANDOFF)
      await model.aborted
      expect(await supervisor.interruptSession(sessionId, "person")).toBe(true)
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), sessionId)).toBeNull()
      model.unwind()
      expect(await cut).toEqual([sessionId])

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(ctx.sessionStore.get(sessionId)?.outputBlocks()).toContainEqual(expect.objectContaining({ kind: "system", message: "Interrupted" }))
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      await supervisor.disposeAll()
    })
  })

  test("an interrupt past the cut limit while a turn that no cut ended runs, such as the one a slow resume opened, takes the ordinary interrupt, whose runner records the person's turn end", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      const lanes = createContinuationLanes({ interruptWaitLimitMs: 5 })
      const interrupts: string[] = []
      const entry: ChatSessionEntry = {
        ...entryRuntimeDefaults(() => [], 0),
        kind: "chat",
        description: chat.sessionId,
        conversationId: chat.conversationId,
        runnerState: "streaming",
        runner: mockRunner(chat.sessionId, { interruptPlannedCut: async () => "running", interrupt: () => { interrupts.push(chat.sessionId); return true } }),
      }
      const store: SessionStore = { ...ctx.sessionStore, get: (sessionId) => sessionId === chat.sessionId ? entry : undefined, activeRunner: (sessionId) => sessionId === chat.sessionId ? entry.runner : null }
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx, store), continuationLanes: lanes })
      // The successor has dispatched its resume, which holds the session's
      // lane past the limit.
      const dispatched = Promise.withResolvers<boolean>()
      const settle = Promise.withResolvers<void>()
      const resuming = lanes.resume(chat.sessionId, async (mayDispatch) => { dispatched.resolve(mayDispatch()); await settle.promise })
      expect(await dispatched.promise).toBe(true)

      expect(await supervisor.interruptSession(chat.sessionId, "person")).toBe(true)

      expect(interrupts).toEqual([chat.sessionId])
      // The runner that took the interrupt records it; no second writer does.
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "runtime", planned: true })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
      settle.resolve()
      await resuming
      await supervisor.disposeAll()
    })
  })

  test.each(["close", "person"] as const)("a cold chat takes the latest decision (%s) before its successor can resume it", async (by) => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer, by === "close")
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, chat.sessionId)).toBe(true)

      expect(await (by === "close" ? supervisor.closeChat(chat.sessionId) : supervisor.interruptSession(chat.sessionId, by))).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual(interruptedTurnEnd(by))
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, chat.sessionId)).toBe(false)
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
      await supervisor.disposeAll()
    })
  })

  test("in the successor while its executor recovers with no restart scheduled, the account's interrupt is recorded through the state Worker's writer over the cut, and the next executor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      // The state Worker's own reader and writer, as the account asks it.
      const owed = { reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), writer, manager: ctx.manager, sessionId: chat.sessionId }

      expect(await recordOwedPersonInterrupt(owed)).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      // The session is owed nothing now, so a second interrupt records nothing.
      expect(await recordOwedPersonInterrupt(owed)).toBe(false)
    })
  })

  test("an interrupt in a ready successor settles the named deferred claim before answering", async () => {
    await withProject(async (ctx, writer) => {
      const reader = asAsyncEventReadSurface(ctx.store)
      const chat = await cutChat(ctx, writer, true)
      await retirePlannedSessionContinuation({ reader, writer, sessionId: chat.sessionId })
      const settled: string[] = []
      const settleInterruptRecovery = async (ids: readonly string[]) => {
        settled.push(...ids)
        if (ids.includes(chat.sessionId)) {
          await authorizePlannedSessionContinuation({ reader, writer, continuation: { target: { kind: "chat", sessionId: chat.sessionId }, handoffId: HANDOFF } })
        }
      }
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx), settleInterruptRecovery })
      try {
        expect(await supervisor.interruptSession(chat.sessionId, "person")).toBe(true)
        expect(settled).toEqual([chat.sessionId])
        expect((await readChatTurnEnd(reader, chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
        expect(await readPlannedSessionContinuationAsync(reader, chat.sessionId)).toBeNull()
      } finally {
        await supervisor.disposeAll()
      }
    })
  })

  test("while no executor holds the project, the account's interrupt of a chat that waits for model capacity records the person's turn end and ends the wait, so no wake continues it", async () => {
    await withProject(async (ctx, writer) => {
      const conversationId = `conversation-${crypto.randomUUID()}`
      const sessionId = await ctx.manager.createChat({ conversationId })
      await append(ctx, writer, sessionId, conversationId, userTurn)
      await recordTurnEnd(ctx, writer, sessionId, conversationId, "runtime")
      await authorizePlannedSessionContinuation({ reader: asAsyncEventReadSurface(ctx.store), writer, continuation: { target: { sessionId, kind: "chat" }, continuesAt: Date.now() + 60_000 } })
      const owed = { reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), writer, manager: ctx.manager, sessionId }

      expect(await recordOwedPersonInterrupt(owed)).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), sessionId)).toBeNull()
    })
  })

  test("in the predecessor, a chat whose runner the cut left idle records the person's interrupt through that runner and shows it, and the successor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx), sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store) }) })
      expect(await supervisor.activateSession(chat.sessionId)).toBe(true)
      await supervisor.ensureChatRunner(chat.sessionId)

      expect(await supervisor.interruptSession(chat.sessionId, "person")).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(ctx.sessionStore.get(chat.sessionId)?.outputBlocks()).toContainEqual(expect.objectContaining({ kind: "system", message: "Interrupted" }))
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      await supervisor.disposeAll()
    })
  })

  test("an interrupt that arrives while the successor continues the session, before it dispatches the resume, wins: the successor resumes nothing and the person's turn end stands over the cut", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      // The successor reads the session's metadata before it decides to
      // resume it; the person's interrupt lands during that read.
      const reading = Promise.withResolvers<void>()
      const read = Promise.withResolvers<void>()
      const dispatched: FrontendMutation[] = []
      const continuation = continueAfterReplacement({
        reader: asAsyncEventReadSurface(ctx.store),
        projectionReader: asAsyncEventReadSurface(ctx.store),
        writer,
        manager: { read: async (sessionId) => { reading.resolve(); await read.promise; return await ctx.manager.read(sessionId) } },
        lanes: ctx.continuationLanes,
        supervisor: NO_CHAT_ATTACH,
        keep: async () => {},
        dispatch: resumeDispatch(async (mutation) => { dispatched.push(mutation); return { ok: true } }),
        handoffId: HANDOFF,
        resumePlannedWorkflow: async (sessionId) => ({ kind: "resumed", sessionId }),
        settled: () => {},
      })
      await reading.promise
      const interrupt = supervisor.interruptSession(chat.sessionId, "person")
      read.resolve()

      expect(await continuation).toEqual([])
      expect(dispatched).toEqual([])
      expect(await interrupt).toBe(true)
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, chat.sessionId)).toBe(false)
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
      await supervisor.disposeAll()
    })
  })

  test("an interrupt of a chat at rest takes the session's lane in the tick it arrives, so a resume that enters the lane during the interrupt's reads dispatches nothing", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      const lanes = ctx.continuationLanes
      const base = asAsyncEventReadSurface(ctx.store)
      // The interrupt's first state read waits until the successor's resume
      // has entered the session's lane.
      const reading = Promise.withResolvers<void>()
      const read = Promise.withResolvers<void>()
      let held = false
      const projectionReader = {
        ...base,
        readInFlight: async (sessionId: string, kind: string | readonly string[]) => {
          if (!held) {
            held = true
            reading.resolve()
            await read.promise
          }
          return await base.readInFlight(sessionId, kind)
        },
      }
      const interrupt = lanes.interrupt({ reader: base, projectionReader, writer, manager: ctx.manager, sessionId: chat.sessionId, by: "person", runs: () => false, interrupt: () => false })
      await reading.promise
      const resumeEntered = Promise.withResolvers<void>()
      const dispatched: FrontendMutation[] = []
      const continuation = continueAfterReplacement({
        reader: base,
        projectionReader: base,
        writer,
        manager: ctx.manager,
        lanes: { ...lanes, resume: (sessionId, step) => { const resuming = lanes.resume(sessionId, step); resumeEntered.resolve(); return resuming } },
        supervisor: NO_CHAT_ATTACH,
        keep: async () => {},
        dispatch: resumeDispatch(async (mutation) => { dispatched.push(mutation); return { ok: true } }),
        handoffId: HANDOFF,
        resumePlannedWorkflow: async (sessionId) => ({ kind: "resumed", sessionId }),
        settled: () => {},
      })
      await resumeEntered.promise
      read.resolve()

      expect(await interrupt).toBe(true)
      expect(await continuation).toEqual([])
      expect(dispatched).toEqual([])
      expect((await readChatTurnEnd(base, chat.conversationId))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBeNull()
    })
  })

  test("an interrupt that arrives while the successor resumes the session waits for that resume and records nothing over the cut", async () => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      const resuming = Promise.withResolvers<void>()
      const resumed = Promise.withResolvers<void>()
      const continuation = continueAfterReplacement({
        reader: asAsyncEventReadSurface(ctx.store),
        projectionReader: asAsyncEventReadSurface(ctx.store),
        writer,
        manager: ctx.manager,
        lanes: ctx.continuationLanes,
        supervisor: NO_CHAT_ATTACH,
        keep: async () => {},
        dispatch: resumeDispatch(async () => {
          resuming.resolve()
          await resumed.promise
          await append(ctx, writer, chat.sessionId, chat.conversationId, { kind: "user", origin: "system", content: CONTINUATION_MESSAGES.resumed })
          return { ok: true }
        }),
        handoffId: HANDOFF,
        resumePlannedWorkflow: async (sessionId) => ({ kind: "resumed", sessionId }),
        settled: () => {},
      })
      await resuming.promise
      // The interrupt arrives while the resume holds the session's lane. The
      // session stays owed until the resume ends, so an interrupt that did
      // not wait would record the person's turn end over the cut.
      const interrupt = supervisor.interruptSession(chat.sessionId, "person")

      resumed.resolve()
      expect(await continuation).toEqual([chat.sessionId])
      // The resume started a turn, which the ordinary interrupt cuts; this
      // runtime runs none, so there is nothing to cut.
      expect(await interrupt).toBe(false)
      const reader = asAsyncEventReadSurface(ctx.store)
      expect((await readChatTurnEnd(reader, chat.conversationId))?.end).not.toEqual({ reason: "paused", pausedBy: "person" })
      expect(await readPlannedSessionContinuationAsync(reader, chat.sessionId)).toBeNull()
      await supervisor.disposeAll()
    })
  })

  test("a person can interrupt a child after replacement releases its live control, and the successor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      await runningChild(ctx, writer)
      // The child runs until the cut's step authorizes it and pauses it, as its dispatch does.
      const release = registerTestChildRun(asAsyncEventReadSurface(ctx.store), {
        sessionId: CHILD, runId: CHILD_RUN, parentSessionId: "parent", parentConversationId: "parent-conversation", parentToolCallId: "dispatch-1", stop: () => {},
        async interrupt(by) {
          await recordTurnEnd(ctx, writer, CHILD, CHILD_CONVERSATION, by)
          await writer.append(prepareSessionFactAppend(CHILD, buildSubagentPaused({ childRunId: CHILD_RUN, pausedBy: interruptedTurnEnd(by).pausedBy === "runtime" ? "runtime" : "person" })))
          release()
        },
      })
      const control = liveChildRun(asAsyncEventReadSurface(ctx.store), CHILD)
      if (!control) throw new Error("the child does not run")
      await interruptChildForReplacement({ projectionReader: asAsyncEventReadSurface(ctx.store), writer, control, handoffId: HANDOFF })
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, CHILD)).toBe(true)

      expect(await childControls(ctx, writer).mutate({ type: "subagent.interrupt", sessionId: CHILD })).toEqual({ ok: true })

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), CHILD_CONVERSATION))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, CHILD)).toBe(false)
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), CHILD)).toBeNull()
    })
  })
})
