import { describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { EventReaderService, EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createChatRunner } from "../../../../src/orchestration/chat/runner.js"
import { continueOwedWork } from "../../../../src/orchestration/app-service/executor/execution/owed-work-continuation.js"
import { handleChatMutation } from "../../../../src/orchestration/app-service/mutations/chat-mutations.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { buildSubagentPaused } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { readChatTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { continuedSinceTurnEnd, crashedBeforeProgress, interruptedTurnEnd, turnEndOfEntry } from "../../../../src/orchestration/session/conversation/turn-end-record.js"
import { awaitsContinuation } from "../../../../src/orchestration/session/control/owed-work.js"
import { CAPACITY_WAIT_IN_FLIGHT_KIND, putCapacityWait, readCapacityWait } from "../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createSessionViewLoader } from "../../../../src/orchestration/app-service/projections/session-view.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorBaseDeps, resumeDispatch } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { recoverProject } from "../../../helpers/project-recovery.js"
import { until } from "./_status-projection-fixtures.js"
import { withProject, append, userTurn, recordTurnEnd, cutChat, CHILD, CHILD_CONVERSATION, CHILD_RUN, runningChild, interruptChild, successorContinues, slowToEndModel, admissionStreamingFrom, predecessorChat } from "./_session-recovery-fixture.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()

/** Records a workflow launch that the person approved and that no call used yet. */
async function approveLaunch(writer: Parameters<typeof predecessorChat>[1], sessionId: string, conversationId: string): Promise<void> {
  const question = "Launch the Implement workflow?"
  const approve = { choiceId: "approve", label: "Start the Implement workflow" }
  const reject = { choiceId: "reject", label: "Implement directly" }
  await writer.appendBatch([
    prepareSessionFactAppend(sessionId, { type: "agent_input.requested", version: 3, actor: "agent", payload: {
      interactionId: "ask", conversationId, toolUseId: "ask",
      request: [{ question, choices: [{ kind: "option", ...approve }, { kind: "option", ...reject }], multiSelect: false }],
      decision: { kind: "workflow_launch", source: { kind: "path", path: "/scratch/implement.workflow.yaml", definitionSha256: "a".repeat(64) }, question, approve, reject },
    } }),
    prepareSessionFactAppend(sessionId, { type: "agent_input.answered", version: 3, actor: "user", payload: {
      interactionId: "ask", answers: { [question]: { kind: "choice", selections: [{ choiceId: "approve" }], text: approve.label } },
    } }),
  ])
}

const VOIDED = { interactionId: "ask", claimId: "voided:user-interrupt" }

/** The approvals that a new turn voided, once there is one or the polls are spent. */
async function voidedApprovals(ctx: Parameters<typeof predecessorChat>[0], sessionId: string, polls = 200) {
  const consumed = () => asAsyncEventReadSurface(ctx.store).readLatestByAggregateAndTypes(`session:${sessionId}`, ["agent_input.consumed"])
  for (let poll = 0; poll < polls && (await consumed()).length === 0; poll++) await Bun.sleep(1)
  return (await consumed()).map((fact) => fact.payload)
}

describe("a person's interrupt during session recovery", () => {
  test("an acknowledged live Interrupt survives a crash without resuming the cut turn", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
      try {
        expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
        await model.requested
        let acknowledged = 0
        const interrupt = () => handleChatMutation({ type: "chat.interrupt", sessionId }, { supervisor }).then((result) => {
          if (result.ok) acknowledged++
          return result
        })
        const first = interrupt()
        await model.aborted
        const second = interrupt()
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(acknowledged).toBe(0)
        model.unwind()
        expect(await first).toEqual({ ok: true, sessionId })
        expect(await second).toEqual({ ok: true, sessionId })

        const root = temporary("interrupt-at-ack-")
        const dbFile = resolveEventStoreDbFile(projectStateDir(root))
        mkdirSync(dirname(dbFile), { recursive: true })
        using source = new Database(resolveEventStoreDbFile(projectStateDir(ctx.baseDir)), { readonly: true })
        source.run("VACUUM INTO ?1", [dbFile])
        const snapshot = createSupervisorTestContext(root)
        try {
          const reader = asAsyncEventReadSurface(snapshot.store)
          const snapshotWriter = snapshot.runtime.runSync(EventStoreWriterService)
          expect(await recoverProject({ directories: testDirectories(root), reader, writer: snapshotWriter, dbFile }, true)).toEqual({ sessionIds: [sessionId], degraded: [] })
          expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual(interruptedTurnEnd("person"))
          expect(await successorContinues(snapshot, snapshotWriter)).toEqual({ resumed: [], dispatched: [] })
        } finally {
          await disposeSupervisorTestContext(snapshot)
        }
      } finally {
        model.unwind()
        await supervisor.disposeAll()
      }
    })
  })

  test("a chat reads idle at the cut, and an open or a Resume before the save keeps its display and continues it once", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
      const shown = () => (ctx.sessionStore.get(sessionId)?.outputBlocks() ?? []).flatMap((block) => block.kind === "system" ? [block.message] : block.kind === "text" ? [block.content] : [])
      try {
        expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
        await model.requested
        await until("the streamed text", () => shown().includes("1\n2\n3\n"))
        using windows = spyOn(ctx.store.writerLane, "openInterruptWindow")
        const interrupt = supervisor.interruptSession(sessionId, "person")
        await model.aborted
        expect(ctx.sessionStore.get(sessionId)?.runnerState).toBe("idle")
        expect(windows.mock.calls.map(([id]) => id)).toEqual([sessionId])

        expect(await supervisor.activateSession(sessionId, { shown: true })).toBe(true)
        expect(shown()).toEqual(["Done.", "1\n2\n3\n", "Interrupted"])

        const resumed = supervisor.resumeChat(sessionId)
        await Bun.sleep(1)
        model.unwind()
        expect(await interrupt).toBe(true)
        expect(await resumed).toEqual({ ok: true })
        const tree = await tryOpenConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(ctx.store), writer })
        if (!tree) throw new Error("missing conversation")
        try {
          expect((await tree.getBranch()).flatMap((entry) => turnEndOfEntry(entry) ?? [])).toContainEqual(interruptedTurnEnd("person"))
        } finally { tree.dispose() }
        expect(shown().filter((text) => text === "Resumed")).toHaveLength(1)
      } finally {
        model.unwind()
        await supervisor.disposeAll()
      }
    })
  })

  test("a message sent before the interrupt is saved continues the chat once and voids the approvals of the turn it leaves", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
      try {
        expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
        await model.requested
        await approveLaunch(writer, sessionId, conversationId)
        const interrupt = supervisor.interruptSession(sessionId, "person")
        await model.aborted
        expect(await supervisor.sendChat(sessionId, "Count to ten instead.")).toEqual({ ok: true })
        model.unwind()
        expect(await interrupt).toBe(true)

        const reader = asAsyncEventReadSurface(ctx.store)
        const conversation = async () => {
          const tree = await tryOpenConversationTree({ conversationId, sessionId, store: reader, writer })
          if (!tree) throw new Error("missing conversation")
          try { return JSON.stringify(await tree.getBranch()) } finally { tree.dispose() }
        }
        for (let polls = 0; polls < 200 && !(await conversation()).includes("Count to ten instead."); polls++) await Bun.sleep(1)
        expect((await conversation()).split("Count to ten instead.")).toHaveLength(2)
        expect(await voidedApprovals(ctx, sessionId)).toEqual([VOIDED])
      } finally {
        model.unwind()
        await supervisor.disposeAll()
      }
    })
  })

  test.each(["message", "command"] as const)("a %s after a reopened chat was compacted voids the approvals of the interrupted turn", async (by) => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor: before } = await predecessorChat(ctx, writer)
      try {
        expect(await before.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
        await model.requested
        await approveLaunch(writer, sessionId, conversationId)
        const interrupt = before.interruptSession(sessionId, "person")
        await model.aborted
        model.unwind()
        expect(await interrupt).toBe(true)
      } finally {
        model.unwind()
        await before.disposeAll()
      }

      const reopened = slowToEndModel()
      const admission = admissionStreamingFrom(reopened.client)
      const reader = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor({
        ...supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: (deps) => createChatRunner({ ...deps, authAdmission: admission }) }),
        sessionViewLoader: createSessionViewLoader({ reader, projectionReader: reader }),
      })
      try {
        expect(await supervisor.activateSession(sessionId, { shown: true })).toBe(true)
        await until("the runner", () => ctx.sessionStore.activeRunner(sessionId) !== null)
        expect(await supervisor.compactChat(sessionId)).toBe(true)
        expect(await voidedApprovals(ctx, sessionId, 1)).toEqual([])

        if (by === "message") expect(await supervisor.sendChat(sessionId, "Count to ten instead.")).toEqual({ ok: true })
        else expect(await supervisor.requestChatContext(sessionId, { text: "Run the campaign.", invocation: { label: "/papercuts" } }, "backlog")).toBe(true)

        expect(await voidedApprovals(ctx, sessionId)).toEqual([VOIDED])
      } finally {
        reopened.unwind()
        await supervisor.disposeAll()
      }
    })
  })

  test("a crash recovery commits Resume before its first request, and a queued Interrupt cuts the resumed turn", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId } = await cutChat(ctx, writer, true)
      const model = slowToEndModel()
      const admission = admissionStreamingFrom(model.client)
      const store = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor({
        ...supervisorBaseDeps(ctx, ctx.sessionStore, { createRunner: (deps) => createChatRunner({ ...deps, authAdmission: admission }) }),
        sessionViewLoader: createSessionViewLoader({ reader: store, projectionReader: store }),
      })
      const dispatching = Promise.withResolvers<void>()
      const startResume = Promise.withResolvers<void>()
      const resumeStarted = Promise.withResolvers<boolean>()
      const finishResume = Promise.withResolvers<void>()
      const continuation = continueOwedWork({
        reader: store, writer, manager: ctx.manager, lanes: ctx.lanes, supervisor, settle: async () => {},
        dispatch: resumeDispatch(async (mutation) => {
          dispatching.resolve()
          await startResume.promise
          const outcome = await supervisor.resumeChat(mutation.sessionId)
          resumeStarted.resolve(outcome.ok)
          await finishResume.promise
          return outcome.ok ? outcome : { ok: false, error: outcome.reason }
        }),
        workflows: { resumeWorkflow: async () => { throw new Error("not a workflow") } },
        stopped: () => false, settled: () => {}, endSavedScripts: async () => {},
      })
      try {
        await Promise.race([dispatching.promise, continuation.then(() => { throw new Error("the crash cut did not resume") })])
        const interrupt = supervisor.interruptSession(sessionId, "person")
        startResume.resolve()
        expect(await resumeStarted.promise).toBe(true)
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
        finishResume.resolve()
        expect(await continuation).toBe(0)
        await model.aborted
        model.unwind()
        expect(await interrupt).toBe(true)
        expect((await readChatTurnEnd(store, conversationId))?.end).toEqual(interruptedTurnEnd("person"))
      } finally {
        startResume.resolve()
        finishResume.resolve()
        model.unwind()
        await continuation
        await supervisor.disposeAll()
      }
    })
  })

  test.each([false, true])("a person's interrupt leaves exactly one turn end through service stop (before park: %s)", async (stopBeforePark) => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId, model, supervisor } = await predecessorChat(ctx, writer)
      let stopping: Promise<void> | undefined
      try {
        expect(await supervisor.sendChat(sessionId, "Count to one hundred.")).toEqual({ ok: true })
        await model.requested
        const interrupt = supervisor.interruptSession(sessionId, "person")
        await model.aborted
        if (stopBeforePark) stopping = supervisor.disposeAll()
        model.unwind()
        expect(await interrupt).toBe(true)
        if (!stopping) {
          stopping = supervisor.disposeAll()
        }
        await stopping

        const reader = asAsyncEventReadSurface(ctx.store)
        const tree = await tryOpenConversationTree({ conversationId, sessionId, store: reader, writer })
        if (!tree) throw new Error("missing conversation")
        try {
          const turnEnds = (await tree.getBranch()).flatMap((entry) => turnEndOfEntry(entry) ?? [])
          expect(turnEnds).toEqual([interruptedTurnEnd("person")])
        } finally { tree.dispose() }
        expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
        expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      } finally {
        model.unwind()
        await (stopping ?? supervisor.disposeAll())
      }
    })
  })

  test.each(["close", "person"] as const)("a cold chat takes the latest decision (%s) before its successor can resume it", async (by) => {
    await withProject(async (ctx, writer) => {
      const chat = await cutChat(ctx, writer, by === "close")
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      expect(await awaitsContinuation(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBe(true)

      expect(await (by === "close" ? supervisor.closeChat(chat.sessionId) : supervisor.interruptSession(chat.sessionId, by))).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), chat.conversationId))?.end).toEqual(interruptedTurnEnd(by))
      expect(await awaitsContinuation(asAsyncEventReadSurface(ctx.store), chat.sessionId)).toBe(false)
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      await supervisor.disposeAll()
    })
  })

  test("an attached chat's Interrupt reports a refused capacity retirement and can retry", async () => {
    await withProject(async (ctx, writer) => {
      const conversationId = "capacity-conversation"
      const sessionId = await ctx.manager.createChat({ conversationId })
      await append(ctx, writer, sessionId, conversationId, userTurn)
      await recordTurnEnd(ctx, writer, sessionId, conversationId, "runtime")
      // A due wait belongs to the executor's continuation, not to attach.
      const wait = { sessionId, continuesAt: Date.now() - 1 }
      await putCapacityWait(writer, wait)
      const reader = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx), sessionViewLoader: createSessionViewLoader({ reader, projectionReader: reader }) })
      const interrupt = () => handleChatMutation({ type: "chat.interrupt", sessionId }, { supervisor })
      using db = new Database(resolveEventStoreDbFile(projectStateDir(ctx.baseDir)))
      try {
        expect(await supervisor.activateSession(sessionId)).toBe(true)
        const runner = await supervisor.ensureChatRunner(sessionId)
        expect(ctx.sessionStore.get(sessionId)?.runner).toBe(runner)
        db.run(`CREATE TRIGGER fail_wait_retirement BEFORE DELETE ON in_flight
          WHEN OLD.kind = '${CAPACITY_WAIT_IN_FLIGHT_KIND}'
          BEGIN SELECT RAISE(ABORT, 'test rejected capacity wait retirement'); END`)

        expect(await interrupt()).toEqual({ ok: false, error: expect.stringContaining("test rejected capacity wait retirement") })
        expect(await readCapacityWait(reader, sessionId)).toEqual(wait)
        expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual(interruptedTurnEnd("runtime"))

        db.run("DROP TRIGGER fail_wait_retirement")
        expect(await interrupt()).toEqual({ ok: true, sessionId })
        expect(await readCapacityWait(reader, sessionId)).toBeUndefined()
        expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual(interruptedTurnEnd("person"))
        expect(await supervisor.interruptSession(sessionId, "person")).toBe(false)
      } finally {
        await supervisor.disposeAll()
      }
    })
  })

  test("an attached chat shows the person's interrupt over its exit cut", async () => {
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

  test("an owed chat can be interrupted after its runner ends but before it leaves the store", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId } = await cutChat(ctx, writer)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx, ctx.sessionStore, {
        createRunner: async (deps) => mockRunner(deps.sessionId, { interruptExitCut: async () => "ended" }),
      }))
      try {
        expect(await supervisor.activateSession(sessionId)).toBe(true)
        await supervisor.ensureChatRunner(sessionId)

        expect(await supervisor.interruptSession(sessionId, "person")).toBe(true)

        expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), conversationId))?.end).toEqual(interruptedTurnEnd("person"))
        expect((await ctx.manager.read(sessionId))?.lifecycleState).toBe("inactive")
        expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      } finally {
        await supervisor.disposeAll()
      }
    })
  })

  test("a saved resume reads the person's interrupt once it enters the same session lane", async () => {
    await withProject(async (ctx, writer) => {
      const { sessionId, conversationId } = await cutChat(ctx, writer)
      const reader = ctx.runtime.runSync(EventReaderService)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      const release = Promise.withResolvers<void>()
      const resumeQueued = Promise.withResolvers<void>()
      const blocked = ctx.lanes.run(sessionId, () => release.promise)
      try {
        const interrupt = supervisor.interruptSession(sessionId, "person")
        const dispatched: string[] = []
        const continuation = continueOwedWork({
          reader, writer, manager: ctx.manager, supervisor, settle: async () => {},
          lanes: { ...ctx.lanes, run: (id, step) => {
            const result = ctx.lanes.run(id, step)
            resumeQueued.resolve()
            return result
          } },
          dispatch: resumeDispatch(async (mutation) => { dispatched.push(mutation.sessionId); return { ok: true } }),
          workflows: { resumeWorkflow: async () => { throw new Error("not a workflow") } },
          stopped: () => false, settled: () => {}, endSavedScripts: async () => {},
        })
        await Promise.race([resumeQueued.promise, continuation.then(() => { throw new Error("the exit cut did not enter the session lane") })])
        release.resolve()

        expect(await interrupt).toBe(true)
        expect(await continuation).toBe(0)
        expect(dispatched).toEqual([])
        expect((await readChatTurnEnd(reader, conversationId))?.end).toEqual(interruptedTurnEnd("person"))
      } finally {
        release.resolve()
        await blocked
        await supervisor.disposeAll()
      }
    })
  })

  test("an owed child does not resume after the person interrupts it", async () => {
    await withProject(async (ctx, writer) => {
      await runningChild(ctx)
      await recordTurnEnd(ctx, writer, CHILD, CHILD_CONVERSATION, "exit")
      await writer.append(prepareSessionFactAppend(CHILD, buildSubagentPaused({ childRunId: CHILD_RUN, pausedBy: "runtime" })))
      const reader = asAsyncEventReadSurface(ctx.store)
      expect(await awaitsContinuation(reader, CHILD)).toBe(true)

      expect(await interruptChild(ctx, writer)).toEqual({ ok: true })

      expect((await readChatTurnEnd(reader, CHILD_CONVERSATION))?.end).toEqual(interruptedTurnEnd("person"))
      expect((await ctx.manager.read(CHILD))?.lifecycleState).toBe("inactive")
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
    })
  })
})
