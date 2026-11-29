import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workflowRunner } from "../app-service/_frontend-projection-fixtures.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types"
import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish"
import { WHOLE_WORKFLOW } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages.js"
import { resumeWithinDeadline } from "../../../../src/orchestration/session/control/resume-deadline.js"
import type { WorkflowResult, WorkflowRunner } from "../../../../src/orchestration/workflow-host/runner-types.js"
import type { WorkflowHosts } from "../../../../src/orchestration/workflow-host/host-collection.js"
import { workflowParentBinding } from "../../../helpers/workflow-parent.js"
import { createWorkflowLaunchLifecycle } from "../../../../src/orchestration/workflow-host/lifecycle/launch-lifecycle"
import { commitWorkflowEvent, createMockWorkflowHosts } from "./_workflow-host-fixtures"
import { cleanupProjectRoots, createDeps, fixtureWorkflow, makeWorkflowDeps, trackEventStore, trackProjectRoot, until } from "./_workflow-controller-fixtures"

afterEach(() => {
  cleanupProjectRoots()
})

/** One agent for each launch item and nothing after the list, so a failed
 *  item agent ends the run. */
const ITEMS_WORKFLOW = `id: items
name: Items
description: One agent for each item.
input:
  fields:
    items:
      type: list
      description: The items.
      unique: id
      of:
        type: object
        fields:
          id: { type: string, description: The item id. }
phases:
  - phase: item
    over: input.items
    label: id
    name: Item
    brief: Handle one item.
    output:
      summary: One sentence about the item.
`

/** A launched, bound run whose failed item agent ended it, after its
 *  other item agent handed off. */
async function publishFailedRun() {
  const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-controller-failed-turn-"))
  trackProjectRoot(projectRoot)
  const eventReader = trackEventStore(createSqliteEventStore(resolveEventStoreDbFile(projectRoot)))
  const reader = asAsyncEventReadSurface(eventReader)
  const manager = createSessionManager({ projectRoot, executionCwd: projectRoot, store: eventReader })
  const wfDeps = makeWorkflowDeps()
  const workflow = await fixtureWorkflow({ projectRoot }, ITEMS_WORKFLOW)
  const prepared = await prepareWorkflowLaunch({
    authProfileId: wfDeps.activeProfileId ?? "default", workflow, description: "Two items",
    input: { items: [{ id: "alpha" }, { id: "bad" }] },
    deps: wfDeps, projectRoot, definitionRevision: wfDeps.definitions.captureRevision(),
  })
  const sessionId = await manager.publishWorkflow({
    id: manager.allocateId(), description: prepared.description, workflowDefinitionId: prepared.workflowDefinitionId,
    initialRoles: prepared.initialRoles, facts: prepared.workflowFacts,
    launchedFrom: await workflowParentBinding(manager, { workflowDefinitionId: prepared.workflowDefinitionId }),
  })
  const commits = { manager, projectionReader: reader }
  let control = await commitWorkflowEvent(commits, sessionId, workflow, { type: "START" })
  const [alpha, bad] = control.attempts
  if (!alpha || !bad) throw new Error("The fixture expands two items")
  for (const attempt of [alpha, bad]) control = await commitWorkflowEvent(commits, sessionId, workflow, { type: "ATTEMPT_STARTED", attemptId: attempt.id, conversationId: `conversation-${attempt.id}` }, control)
  control = await commitWorkflowEvent(commits, sessionId, workflow, { type: "ATTEMPT_SUCCEEDED", outcome: { attemptId: alpha.id, conversationId: `conversation-${alpha.id}`, handoff: { summary: "Alpha is done." }, reassessment: null } }, control)
  control = await commitWorkflowEvent(commits, sessionId, workflow, { type: "ATTEMPT_FAILED", failure: { attemptId: bad.id, kind: "fatal", reason: "unauthorized", conversationId: `conversation-${bad.id}` } }, control)
  return { projectRoot, reader, manager, wfDeps, sessionId }
}

// A Resume of a failed workflow never waits on the parent's turn that asked
// for it, and an interrupt of that turn cuts the Resume (PI-AGENT-116,
// PI-AGENT-020).
describe("WorkflowController resume while the parent's turn runs", () => {
  /** A launched run whose failed item agent ended it, with hosts that
   *  settle as the executor's collection does: a run reports its end to
   *  its parent, a terminal run waits for the parent's acknowledgement
   *  until a removal aborts it, and the removal waits for the run's
   *  settlement, which reports the run done. The parent's
   *  reconciliation proves an end durable only after the parent's turn
   *  ends, and its first pass proves nothing when `firstPass` says so. */
  async function failedRunInParentTurn(firstPass: "not-durable" | "waits-on-turn") {
    const { projectRoot, reader, manager, wfDeps, sessionId } = await publishFailedRun()

    const parentTurn = Promise.withResolvers<void>()
    let reconciliations = 0
    const reconcileChildSessionCompletions = async () => {
      reconciliations += 1
      if (reconciliations > 1 || firstPass === "waits-on-turn") await parentTurn.promise
      return { reconciledCount: 1, workflowAggregateReads: 0, durableTerminalChildSessionIds: reconciliations > 1 || firstPass === "waits-on-turn" ? [sessionId] : [] }
    }
    const runners = new Map<string, WorkflowRunner>()
    const settlements = new Map<string, Promise<void>>()
    const starts: Parameters<WorkflowHosts["start"]>[0][] = []
    const result: WorkflowResult = { completed: false, attemptsCompleted: 1, attemptsTotal: 2, cost: 0, tokens: 0, reason: "bad failed" }
    let closing: Promise<void> | undefined
    let closingWaited: (() => void) | undefined
    let nextStart: { readonly reached: () => void; readonly gate: Promise<void> } | undefined
    const workflowHosts: WorkflowHosts = {
      onChange: () => () => {},
      async start(options) {
        starts.push(options)
        const held = nextStart
        nextStart = undefined
        held?.reached()
        await held?.gate
        const queue = await loadQueueSnapshotFromReader(reader, options.sessionId)
        if (!queue) throw new Error("Missing published queue")
        await options.onPrepared?.(queue)
        const aborted = Promise.withResolvers<void>()
        const run = (async () => {
          const acknowledgement = await options.onCoreCompleted?.(options.sessionId, result)
          if (!acknowledgement?.durable) await aborted.promise
          return result
        })()
        runners.set(options.sessionId, { ...workflowRunner(options.sessionId), abort: async () => { aborted.resolve(); await run } })
        settlements.set(options.sessionId, run.then((ended) => options.onRunnerDone?.(options.sessionId, ended)).then(() => {}))
        return options.sessionId
      },
      get: (id) => runners.get(id),
      allIds: () => [...runners.keys()],
      isRunning: (id) => runners.has(id),
      whenClosed: async () => { closingWaited?.(); await closing },
      abort: async () => false,
      async remove(id, cause) {
        const runner = runners.get(id)
        if (!runner) return
        closing = (async () => { await runner.abort(cause); await settlements.get(id) })()
        try { await closing } finally { runners.delete(id); closing = undefined }
      },
      refreshDeps: async () => {},
      disposeAll: async () => {},
    }
    const controller = createWorkflowController(createDeps({ workflowHosts, manager, projectRoot, eventReader: reader, prepareWorkflowDeps: async () => wfDeps, reconcileChildSessionCompletions }))
    // The first run fails and waits for its parent's acknowledgement.
    expect(await controller.resumeWorkflow(sessionId)).toEqual({ kind: "resumed", sessionId })
    await until(() => reconciliations === 1, "the failed run reported its end")
    return {
      controller, sessionId, starts, runners, parentTurn,
      setClosing: (close: Promise<void>) => { closing = close },
      /** Resolves once a Resume waits on the teardown of the ended run. */
      teardownWaited: () => new Promise<void>((waited) => { closingWaited = waited }),
      /** Holds the next start at its beginning until `gate` settles, and
       *  resolves once that start begins. */
      holdNextStart: (gate: Promise<void>) => new Promise<void>((reached) => { nextStart = { reached, gate } }),
    }
  }

  // The parent agent reads the failure in the turn that the failure's
  // notice started and resumes the workflow from that turn. The parent's
  // turn waits on that call, so retiring the ended run never waits on the
  // proof that the parent's turn holds (PI-AGENT-116).
  it("settles a parent agent's Resume from inside the turn that received the failure and starts the failed agents again", async () => {
    const run = await failedRunInParentTurn("not-durable")
    const ended = run.runners.get(run.sessionId)
    let answer: unknown
    void run.controller.resumeLaunch(run.sessionId).then((settled) => { answer = settled })
    await until(() => answer !== undefined, "the parent's Resume settled")
    expect(answer).toEqual({ ok: true })
    expect(run.starts).toHaveLength(2)
    expect(run.runners.get(run.sessionId)).not.toBe(ended)
    run.parentTurn.resolve()
  })

  // A person's Resume settles also while the ended run still waits for
  // the parent's turn to prove its first report.
  it("settles a person's Resume while the failed run's first report waits on the parent's turn", async () => {
    const run = await failedRunInParentTurn("waits-on-turn")
    let answer: unknown
    void run.controller.resumeWorkflow(run.sessionId, WHOLE_WORKFLOW, { explicit: "person" }).then((settled) => { answer = settled })
    await until(() => answer !== undefined, "the person's Resume settled")
    expect(answer).toEqual({ kind: "resumed", sessionId: run.sessionId })
    expect(run.starts).toHaveLength(2)
    run.parentTurn.resolve()
  })

  // An interrupt of the parent's turn reaches its pending Resume, which
  // then starts nothing (PI-AGENT-020).
  it("rejects a parent agent's Resume that an abort cuts while it waits on a teardown, and starts nothing", async () => {
    const run = await failedRunInParentTurn("not-durable")
    run.setClosing(new Promise<void>(() => {}))
    const interrupt = new AbortController()
    const resumed = resumeWithinDeadline({ entry: "process.resume", signal: interrupt.signal }, (window) => run.controller.resumeLaunch(run.sessionId, WHOLE_WORKFLOW, window))
    interrupt.abort(new DOMException("interrupted", "AbortError"))
    await expect(resumed).rejects.toThrow("interrupted")
    expect(run.starts).toHaveLength(1)
    run.parentTurn.resolve()
  })

  // A Resume that still waits on a teardown at its one-minute deadline
  // answers that it was withdrawn, names that wait, and starts nothing,
  // also once the teardown ends later (PI-AGENT-140).
  it("withdraws a Resume that waits on a teardown at its deadline, names the wait, and starts nothing", async () => {
    const run = await failedRunInParentTurn("not-durable")
    const teardown = Promise.withResolvers<void>()
    run.setClosing(teardown.promise)
    const waited = run.teardownWaited()
    let fire = (): void => {}
    const resumed = resumeWithinDeadline({ entry: "process.resume", setTimer: (deadline) => { fire = deadline; return () => {} } }, (window) => run.controller.resumeLaunch(run.sessionId, WHOLE_WORKFLOW, window))
    await waited
    fire()
    expect(await resumed).toEqual({ ok: false, error: "The Resume was withdrawn after one minute while it waited on the teardown of the workflow's ended run. Nothing changed. Resume again once that is done." })
    teardown.resolve()
    await Bun.sleep(0)
    expect(run.starts).toHaveLength(1)
    run.parentTurn.resolve()
  })

  // A Resume whose new run started but did not settle by the deadline
  // answers that it was accepted, and the run goes on (PI-AGENT-140).
  it("answers a Resume whose new run's start outlives the deadline as accepted and starting, and the start continues", async () => {
    const run = await failedRunInParentTurn("not-durable")
    const gate = Promise.withResolvers<void>()
    const reached = run.holdNextStart(gate.promise)
    let fire = (): void => {}
    const resumed = resumeWithinDeadline({ entry: "process.resume", setTimer: (deadline) => { fire = deadline; return () => {} } }, (window) => run.controller.resumeLaunch(run.sessionId, WHOLE_WORKFLOW, window))
    await reached
    fire()
    expect(await resumed).toEqual({ ok: true, starting: true })
    gate.resolve()
    expect(run.starts).toHaveLength(2)
    await until(() => run.runners.has(run.sessionId), "the new run registered")
    run.parentTurn.resolve()
  })

  // The new run's preparation commits its control, so an abort that lands
  // once the start began cannot undo it: the Resume reports the run that it
  // started, never an interrupt.
  it("reports a parent agent's Resume that an abort reaches after the new run's start began as continued", async () => {
    const run = await failedRunInParentTurn("not-durable")
    const gate = Promise.withResolvers<void>()
    const reached = run.holdNextStart(gate.promise)
    const interrupt = new AbortController()
    const resumed = resumeWithinDeadline({ entry: "process.resume", signal: interrupt.signal }, (window) => run.controller.resumeLaunch(run.sessionId, WHOLE_WORKFLOW, window))
    await reached
    interrupt.abort(new DOMException("interrupted", "AbortError"))
    gate.resolve()
    expect(await resumed).toEqual({ ok: true })
    expect(run.starts).toHaveLength(2)
    run.parentTurn.resolve()
  })

  // A person resumes a run whose failure has not reached its parent yet,
  // because the parent's turn holds the report. The Resume supersedes that
  // notice (ARCH-WORKFLOWS-035): the parent reconciles the resumed run, which
  // no longer reads as failed, and the new run's end is the one it receives.
  // Nothing of the superseded run is left to settle or to wait on.
  it("lets a Resume supersede a failure notice that the parent has not received, and leaves only the new run's tracking", async () => {
    const { projectRoot, reader, manager, sessionId } = await publishFailedRun()
    const parentTurn = Promise.withResolvers<void>()
    let reconciliations = 0
    let newRunEnded = false
    const lifecycle = createWorkflowLaunchLifecycle(createDeps({
      workflowHosts: createMockWorkflowHosts(), manager, projectRoot, eventReader: reader,
      reconcileChildSessionCompletions: async () => {
        reconciliations += 1
        await parentTurn.promise
        // The resumed run reads as not terminal until its own end.
        return { reconciledCount: 0, workflowAggregateReads: 0, durableTerminalChildSessionIds: newRunEnded ? [sessionId] : [] }
      },
    }))
    const result: WorkflowResult = { completed: false, attemptsCompleted: 1, attemptsTotal: 2, cost: 0, tokens: 0, reason: "bad failed" }
    const failed = await lifecycle.track(sessionId, "Items", "new")
    const firstReport = lifecycle.notifyOriginCoreCompleted(sessionId, result)
    lifecycle.retire(sessionId)
    expect(await firstReport).toEqual({ durable: false })
    await lifecycle.handleRunnerDone(sessionId, result)
    const resumed = await lifecycle.track(sessionId, "Items", "new")
    parentTurn.resolve()
    await until(() => reconciliations === 2, "the superseded run's report reconciled")
    let failedSettled = false
    void failed.done.then(() => { failedSettled = true })
    newRunEnded = true
    expect(await lifecycle.notifyOriginCoreCompleted(sessionId, { ...result, completed: true, attemptsCompleted: 2 })).toEqual({ durable: true })
    expect(await resumed.done).toMatchObject({ status: "completed" })
    await Bun.sleep(0)
    expect(failedSettled).toBe(false)
  })
})
