import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { readChatTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { awaitsContinuation, interruptOwedWork } from "../../../../src/orchestration/session/control/owed-work.js"
import { resolveWorkflowInterrupt } from "../../../../src/orchestration/session/control/messaging/workflow-addressing.js"
import { interruptedTurnEnd } from "../../../../src/orchestration/session/conversation/turn-end-record.js"
import { workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { mockWorkflowRunner, supervisorBaseDeps } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { withProject, WORKFLOW, STEP_CONVERSATION, SIBLING_CONVERSATION, cutWorkflow, successorContinues } from "./_session-recovery-fixture.js"

describe("workflow interruption during recovery", () => {
  test.each(["person", "agent"] as const)("a whole workflow interrupt by %s between attempts records a durable cut", async (by) => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer, "between")
      const reader = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      try {
        expect(await supervisor.interruptSession(WORKFLOW, by)).toBe(true)
        expect(await workflowRunReader(reader).readCut(WORKFLOW)).toMatchObject({ by })
        expect(await awaitsContinuation(reader, WORKFLOW)).toBe(false)
        expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      } finally {
        await supervisor.disposeAll()
      }
    })
  })

  test("a paused project's workflow interrupt cuts exactly the selected attempt and leaves its sibling owed", async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer, "parallel")
      const reader = asAsyncEventReadSurface(ctx.store)
      const resolved = await resolveWorkflowInterrupt(reader, WORKFLOW, ["implement"])
      expect(resolved).toEqual({ ok: true, attemptIds: ["step-1"] })
      if (!resolved.ok) throw new Error(resolved.refusal)

      expect(await interruptOwedWork({ reader, writer, manager: ctx.manager, id: WORKFLOW, by: "person", attemptIds: resolved.attemptIds })).toBe(true)
      expect((await readChatTurnEnd(reader, STEP_CONVERSATION))?.end).toEqual(interruptedTurnEnd("person"))
      expect((await readChatTurnEnd(reader, SIBLING_CONVERSATION))?.end).toEqual(interruptedTurnEnd("exit"))
      expect(await workflowRunReader(reader).readCut(WORKFLOW)).toBeNull()
      expect(await awaitsContinuation(reader, WORKFLOW)).toBe(true)
    })
  })

  test("a person interrupts the whole owed workflow and its cut step before automatic recovery", async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer)
      const reader = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      try {
        expect(await awaitsContinuation(reader, WORKFLOW)).toBe(true)

        expect(await supervisor.interruptSession(WORKFLOW, "person")).toBe(true)

        expect((await readChatTurnEnd(reader, STEP_CONVERSATION))?.end).toEqual(interruptedTurnEnd("person"))
        expect(await workflowRunReader(reader).readCut(WORKFLOW)).toMatchObject({ by: "person" })
        expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
        expect(await supervisor.interruptSession(WORKFLOW, "person")).toBe(false)
      } finally {
        await supervisor.disposeAll()
      }
    })
  })

  test("a targeted interrupt of a live workflow goes to its host without waiting for the session lane", async () => {
    await withProject(async (ctx) => {
      const address = { addressedTo: [{ _tag: "agent", nodeId: "step-1", definitionId: "implement" }], label: "implement" } as const
      const asked: unknown[] = []
      const runner = mockWorkflowRunner(WORKFLOW, { interrupt: async (by, reached) => { asked.push({ by, address: reached }); return true } })
      const release = Promise.withResolvers<void>()
      const blocked = ctx.lanes.run(WORKFLOW, () => release.promise)
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx),
        workflowHosts: { ...ctx.workflowHosts, isRunning: (id) => id === WORKFLOW, get: (id) => id === WORKFLOW ? runner : undefined } })
      try {
        expect(await supervisor.interruptSession(WORKFLOW, "person", address)).toBe(true)
        expect(asked).toEqual([{ by: "person", address }])
      } finally {
        release.resolve()
        await blocked
        await supervisor.disposeAll()
      }
    })
  })
})
