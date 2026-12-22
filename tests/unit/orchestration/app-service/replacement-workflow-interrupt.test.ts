import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { readChatTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence.js"
import { awaitsPlannedContinuation, createContinuationLanes, recordOwedPersonInterrupt } from "../../../../src/orchestration/session/control/planned-session-continuation.js"
import { readPlannedSessionContinuationAsync } from "../../../../src/orchestration/session/conversation/tree/planned-continuation-cell.js"
import { resolveWorkflowInterrupt } from "../../../../src/orchestration/session/control/messaging/workflow-addressing.js"
import { workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { mockWorkflowRunner, supervisorBaseDeps } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { withProject, WORKFLOW, STEP_CONVERSATION, SIBLING_CONVERSATION, cutWorkflow, successorContinues } from "./_replacement-person-interrupt-fixture"

describe("a person's interrupt of a session a successor owes its continuation", () => {
  test.each([true, false])("a whole workflow interrupt between attempts records a durable cut (paused: %s)", async (paused) => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer, "between")
      const reader = asAsyncEventReadSurface(ctx.store)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      try {
        expect(await (paused
          ? recordOwedPersonInterrupt({ reader, projectionReader: reader, writer, manager: ctx.manager, sessionId: WORKFLOW })
          : supervisor.interruptSession(WORKFLOW, "agent"))).toBe(true)
        expect(await workflowRunReader(reader).readCut(WORKFLOW)).toMatchObject({ by: paused ? "person" : "agent" })
        expect(await readPlannedSessionContinuationAsync(reader, WORKFLOW)).toBeNull()
      } finally {
        await supervisor.disposeAll()
      }
    })
  })

  test("a paused workflow interrupt cuts exactly the selected attempt and leaves its sibling owed", async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer, "parallel")
      const reader = asAsyncEventReadSurface(ctx.store)
      const resolved = await resolveWorkflowInterrupt(reader, WORKFLOW, "person", ["implement"])
      expect(resolved).toEqual({ ok: true, selection: { workflowId: WORKFLOW, by: "person", attemptIds: ["step-1"] } })
      if (!resolved.ok) throw new Error(resolved.refusal)

      expect(await recordOwedPersonInterrupt({ reader, projectionReader: reader, writer, manager: ctx.manager, sessionId: WORKFLOW, workflowInterrupt: resolved.selection })).toBe(true)
      expect((await readChatTurnEnd(reader, STEP_CONVERSATION))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect((await readChatTurnEnd(reader, SIBLING_CONVERSATION))?.end).toEqual({ reason: "paused", pausedBy: "runtime", planned: true })
      expect(await workflowRunReader(reader).readCut(WORKFLOW)).toBeNull()
      expect(await readPlannedSessionContinuationAsync(reader, WORKFLOW)).not.toBeNull()
    })
  })

  test("in the successor before its duty resumes it, a workflow whose step the cut interrupted is left interrupted by the person, and the successor resumes nothing", async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer)
      const supervisor = createRuntimeSupervisor(supervisorBaseDeps(ctx))
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, WORKFLOW)).toBe(true)

      expect(await supervisor.interruptSession(WORKFLOW, "person")).toBe(true)

      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), STEP_CONVERSATION))?.end).toEqual({ reason: "paused", pausedBy: "person" })
      expect(await awaitsPlannedContinuation({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store), manager: ctx.manager }, WORKFLOW)).toBe(false)
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), WORKFLOW)).toBeNull()
      await supervisor.disposeAll()
    })
  })

  test("in the predecessor, a workflow whose step the cut left parked gives the person's interrupt to its runner, whose step holds the step's conversation, and writes no record of its own", async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer)
      const asked: string[] = []
      // The runner answers that its parked step recorded the person's turn
      // end; this stand-in records nothing, so any record is the supervisor's.
      const runner = mockWorkflowRunner(WORKFLOW, { interruptPlannedCut: async () => { asked.push(WORKFLOW); return "recorded" } })
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx, ctx.sessionStore),
        workflowHosts: { ...ctx.workflowHosts, get: (id) => id === WORKFLOW ? runner : undefined } })

      expect(await supervisor.interruptSession(WORKFLOW, "person")).toBe(true)

      expect(asked).toEqual([WORKFLOW])
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), STEP_CONVERSATION))?.end).toEqual({ reason: "paused", pausedBy: "runtime", planned: true })
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), WORKFLOW)).toBeNull()
      expect(await successorContinues(ctx, writer)).toEqual({ resumed: [], dispatched: [] })
      await supervisor.disposeAll()
    })
  })

  for (const pastLane of [false, true]) test(`a targeted workflow interrupt reaches its planned-cut owner ${pastLane ? "past" : "in"} the lane and keeps successor authority`, async () => {
    await withProject(async (ctx, writer) => {
      await cutWorkflow(ctx, writer)
      const address = { addressedTo: [{ _tag: "agent", nodeId: "step-1", definitionId: "implement" }], label: "implement" } as const
      const asked: unknown[] = []
      const runner = mockWorkflowRunner(WORKFLOW, { interruptPlannedCut: async (by, reached) => { asked.push({ by, address: reached }); return "recorded" } })
      const lanes = createContinuationLanes({ interruptWaitLimitMs: 1 })
      const gate = Promise.withResolvers<void>()
      const blocker = pastLane ? lanes.run(WORKFLOW, () => gate.promise) : undefined
      const supervisor = createRuntimeSupervisor({ ...supervisorBaseDeps(ctx, ctx.sessionStore), continuationLanes: lanes,
        workflowHosts: { ...ctx.workflowHosts, get: (id) => id === WORKFLOW ? runner : undefined } })
      expect(await supervisor.interruptSession(WORKFLOW, "person", address)).toBe(true)
      expect(asked).toEqual([{ by: "person", address }])
      expect(await readPlannedSessionContinuationAsync(asAsyncEventReadSurface(ctx.store), WORKFLOW)).not.toBeNull()
      expect((await readChatTurnEnd(asAsyncEventReadSurface(ctx.store), STEP_CONVERSATION))?.end).toEqual({ reason: "paused", pausedBy: "runtime", planned: true })
      gate.resolve()
      await blocker
      await supervisor.disposeAll()
    })
  })


})
