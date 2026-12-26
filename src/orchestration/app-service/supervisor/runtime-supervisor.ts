import { isUntitledSession, UNTITLED_SESSION_TITLE } from "../../../protocol/runtime/untitled-session.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { loggedOperation } from "../../../infra/diagnostics/operation-log.js"
import { startupTrace } from "../../../infra/diagnostics/startup-trace.js"
import type { ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import type { ChatRunner } from "../../chat/runner-types.js"
import type { AgentInputAnswer } from "../../../protocol/session/question-protocol-types.js"
import type { SessionRuntimeView, SessionTitlePatch } from "../../../protocol/runtime/app-service-types.js"
import { chatDurabilityContext, createDurableChatSession } from "./actor/session-chat-durability.js"
import { createSessionRuntimeActor } from "./actor/session-runtime-actor.js"
import type { SessionRuntimeActor, SessionRuntimeActorContext } from "./actor/session-runtime-actor-types.js"
import type { QuestionSettlementOutcome, ResumeChatOutcome, RuntimeSupervisor, RuntimeSupervisorDeps, SendChatOutcome } from "./runtime-supervisor-types.js"
import { attachedRunnerDelivery } from "./session-background-notifications.js"
import { liveChildRuns, liveSessionControl } from "../../session/control/live-session-control.js"
import { isEmptyChat } from "../../session/conversation-records/empty-chat.js"
import type { SessionKind } from "../../session/metadata/types.js"
import { suspendReplyWaits } from "../../session/control/messaging/reply-waits.js"
import { closeOwedWork, interruptOwedWork } from "../../session/control/owed-work.js"
import { workflowAttemptsReached } from "../../session/control/messaging/workflow-addressing.js"
import type { ControlInterruption } from "../../session/conversation/turn-end-record.js"
import type { WorkflowDeliveryAddress } from "../../session/conversation/addressed-workflow-messages.js"
import { entryActivity } from "../../session-store/activity.js"
import { claimComposerReturns } from "../../session/control/messaging/composer-returns.js"
import { isTurnAtRest } from "../../../protocol/runtime/app-service-types.js"
import {
  executeChildSessionDeletionPlan as executeDeletionPlan,
  type ChildSessionDeletionPlan,
} from "../../session/control/children/child-session-deletion.js"

const log = Log.create({ service: "runtime-supervisor" })

interface QuestionAnswers {
  readonly [question: string]: AgentInputAnswer
}

export function createRuntimeSupervisor(deps: RuntimeSupervisorDeps): RuntimeSupervisor {
  const reader = deps.projectionReader
  const eventWriter = deps.writer
  const actors = new Map<string, SessionRuntimeActor>()
  const owedWork = { reader, writer: eventWriter, manager: deps.manager, pauseCommands: deps.keeper.pause, ...(deps.settleRecovery === undefined ? {} : { settle: deps.settleRecovery }) }
  let disposed = false
  async function executeChildSessionDeletion(plan: ChildSessionDeletionPlan): Promise<void> {
    await executeDeletionPlan({
      projectRoot: deps.directories.projectRoot,
      reader,
      projectionReader: reader,
      writer: eventWriter,
      read: deps.manager.read,
      finalizeDeletionTarget: async (target) => {
        if (target.kind === "workflow") return await deps.manager.finalizeDeletionTarget(target)
        await deps.sessionStore.abort(target.sessionId)
        await deps.sessionStore.remove(target.sessionId)
        return await deps.manager.finalizeDeletionTarget(target)
      },
      // A workflow that ended before the deletion can wait to report its end until the running turn of its parent chat
      // saves, so that turn ends with it.
      abort: async (workflowId) => { await Promise.all([deps.workflowHosts.abort(workflowId, "person"), deps.sessionStore.abort(plan.rootSessionId)]) },
      deliverNotification: attachedRunnerDelivery(deps.sessionStore),
    }, plan)
  }
  /** The sessions that a client shows (`SessionRuntimeActorContext.isShown`). Only a client's activation, its release,
   *  its hide, and the session's close or deletion change it. */
  const shownSessions = new Set<string>()
  const actorContext: SessionRuntimeActorContext = {
    transcriptCache: deps.transcriptCache,
    sessionStore: deps.sessionStore,
    manager: deps.manager,
    projectionReader: reader,
    eventWriter,
    executeChildSessionDeletion,
    authProfileId: deps.authProfileId,
    sessionViewLoader: deps.sessionViewLoader,
    directories: deps.directories,
    sessionOwnerPid: deps.sessionOwnerPid ?? process.pid,
    runtime: deps.runtime,
    runnerCapabilities: deps.runnerCapabilities,
    onRunnerError: deps.onRunnerError,
    reconcileChildSessionCompletions: deps.reconcileChildSessionCompletions,
    ...(deps.closeStartupGraceMs !== undefined ? { closeStartupGraceMs: deps.closeStartupGraceMs } : {}),
    isDisposed: () => disposed,
    isShown: (id) => shownSessions.has(id),
    forget: (id) => { actors.delete(id) },
  }
  function ensureActor(sessionId: string): SessionRuntimeActor {
    if (disposed) throw new Error("runtime supervisor is disposed")
    let actor = actors.get(sessionId)
    if (!actor) {
      actor = createSessionRuntimeActor(sessionId, actorContext)
      actors.set(sessionId, actor)
      log.debug("actor created", { sessionId, actors: actors.size })
    }
    return actor
  }
  async function reconcileChildSessionCompletions(parentSessionId: string) {
    // Workflow teardown can publish a result after admission closes. Keep its
    // notice durable without waking a runner that shutdown has already closed.
    if (disposed) return await deps.reconcileChildSessionCompletions(parentSessionId)
    return ensureActor(parentSessionId).reconcileChildSessionCompletions()
  }
  /** A client's start of a chat: it always opens a new chat and never takes
   *  or removes another one. */
  async function openSessionRuntime(options: { readonly name?: string } = {}): Promise<string> {
    return loggedOperation({ log, operation: "open chat shell", level: "debug", summarize: (sessionId) => ({ sessionId, actors: actors.size }) }, async () => {
      startupTrace("runtime openSessionRuntime start")
      const sessionId = deps.manager.allocateId()
      const conversationId = deps.manager.allocateId()
      startupTrace("runtime openSessionRuntime ids allocated")
      // The catalog projection is strict: a row needs durable metadata carrying
      // the canonical executionCwd (ARCH-DIRECTORIES-006), so the shell is never visible
      // before it. The id was allocated here, so the row is created without a
      // read, born with its auth profile; a later send or rename
      // reuses this row rather than creating a second one, and an untouched
      // blank shell is tombstoned on discard, close, or a stop that no client
      // holds the project through.
      await createDurableChatSession(chatDurabilityContext(actorContext, sessionId), conversationId, options.name === undefined ? {} : { name: options.name })
      startupTrace("runtime openSessionRuntime durable metadata published")
      const actor = ensureActor(sessionId)
      deps.sessionStore.openSessionRuntime({ sessionId, conversationId, description: options.name ?? UNTITLED_SESSION_TITLE })
      startupTrace("runtime openSessionRuntime store opened")
      // A named chat (a workflow launch's parent) takes its run's generated
      // name later, so it generates no title of its own.
      if (options.name === undefined) actor.startTitleGeneration()
      return sessionId
    })
  }
  function adoptBlankChat(options: { readonly sessionId: string; readonly conversationId: string; readonly description: string }): void {
    if (!deps.sessionStore.has(options.sessionId)) deps.sessionStore.openSessionRuntime(options)
    ensureActor(options.sessionId).startTitleGeneration()
  }
  function forkSession(sourceSessionId: string): Promise<string> {
    return loggedOperation(
      { log, operation: "fork session", level: "debug", fields: { sourceSessionId }, summarize: (destinationSessionId) => ({ destinationSessionId }) },
      () => deps.manager.forkChat(sourceSessionId),
    )
  }
  async function activateSession(sessionId: string, options?: { readonly shown?: true; readonly forCommand?: true }): Promise<boolean> {
    // The supervisor's steps are DEBUG: the app-service dispatch record is the
    // one record of the user's mutation, and the actor records the session's
    // activation and close.
    // Activation is an ordered mailbox command: the actor serializes it against
    // concurrent activations and sends, closing the double-openSessionRuntime race.
    return loggedOperation(
      { log, operation: "activate session", level: "debug", fields: { sessionId }, summarize: (result) => ({ activated: result, actors: actors.size }) },
      () => {
        if (options?.shown === true) shownSessions.add(sessionId)
        return ensureActor(sessionId).dispatch({ kind: "session.activate", ...options })
      },
    )
  }
  function ensureChatRunner(sessionId: string): Promise<ChatRunner> {
    return loggedOperation({ log, operation: "ensure chat runner", level: "debug", fields: { sessionId } }, () => ensureActor(sessionId).ensureChatRunner())
  }
  /** Availability (activation, missing/inactive session) is the supervisor's
   *  job because it owns the session-view loader; the actor mailbox then
   *  serializes the runner-or-cold-commit work for the confirmed-available
   *  session. Callers check residency synchronously first: a turn on a
   *  resident session must enter the mailbox in the tick it was requested,
   *  ahead of a recall or command dispatched right after it. */
  async function activateChat(sessionId: string): Promise<boolean> {
    return await activateSession(sessionId) && deps.sessionStore.get(sessionId)?.kind === "chat"
  }
  const isResidentChat = (sessionId: string): boolean => deps.sessionStore.get(sessionId)?.kind === "chat"
  /** A delivered turn is proof the session is in use, so a paused session that takes one becomes active. */
  async function markActive(sessionId: string): Promise<void> {
    if ((await deps.manager.read(sessionId))?.lifecycleState === "inactive") await deps.manager.updateLifecycleState(sessionId, "active")
  }
  async function sessionKind(sessionId: string): Promise<SessionKind | undefined> {
    return deps.sessionStore.get(sessionId)?.kind ?? (await deps.manager.read(sessionId))?.kind
  }
  async function sendChat(sessionId: string, input: ChatInputLike): Promise<SendChatOutcome> {
    if (!isResidentChat(sessionId) && !(await activateChat(sessionId))) return { ok: false, reason: `Session ${sessionId} is no longer available` }
    const outcome = await loggedOperation(
      { log, operation: "send chat", level: "debug", fields: { sessionId }, summarize: (result) => ({ ok: result.ok }) },
      () => ensureActor(sessionId).dispatch({ kind: "session.send", input }),
    )
    if (outcome.ok) await markActive(sessionId)
    return outcome
  }
  async function requestChatContext(sessionId: string, input: ChatInputLike, context: string): Promise<boolean> {
    if (!isResidentChat(sessionId) && !(await activateChat(sessionId))) return false
    const delivered = await loggedOperation(
      { log, operation: "request chat context", level: "debug", fields: { sessionId }, summarize: (result) => ({ delivered: result }) },
      () => ensureActor(sessionId).dispatch({ kind: "chat.request_context", input, context }),
    )
    if (delivered) await markActive(sessionId)
    return delivered
  }
  /** A session no actor holds has no runner to end; one with an actor takes
   *  the release through its mailbox, behind an activation or a send queued
   *  before it. */
  async function releaseSession(sessionId: string): Promise<void> {
    shownSessions.delete(sessionId)
    await actors.get(sessionId)?.dispatch({ kind: "session.release" })
  }
  async function hideSession(sessionId: string): Promise<void> {
    shownSessions.delete(sessionId)
    await actors.get(sessionId)?.dispatch({ kind: "session.hide" })
  }
  async function closeChat(sessionId: string, atRest?: true): Promise<boolean> {
    // Close is idempotent user intent: nothing may refuse it. A session unknown
    // to both the resident store and the durable record is already closed, so
    // report success. A durable but non-resident session (e.g. a workflow that
    // went inactive under an open tab) still gets its real teardown through the
    // actor, which no-ops the parts that no longer exist. A tab's close ends
    // no work, so the release of its last holder decides whether a client
    // still shows the chat.
    const close = async () => {
      if (!deps.sessionStore.get(sessionId) && await deps.manager.read(sessionId) === null) return true
      return ensureActor(sessionId).dispatch(atRest ? { kind: "session.close", atRest } : { kind: "session.close" })
    }
    if (atRest) return close()
    shownSessions.delete(sessionId)
    const closed = await close()
    await closeOwedWork({ ...owedWork, lanes: deps.lanes }, sessionId)
    // A continuation that the close overtook in the chat's lane opened the
    // chat again, for no client.
    return deps.sessionStore.has(sessionId) && !shownSessions.has(sessionId) ? close() : closed
  }
  async function discardTransientChat(sessionId: string): Promise<{ readonly removed: boolean }> {
    const entry = deps.sessionStore.get(sessionId)
    if (entry && (entry.kind !== "chat" || entry.outputBlocks().length > 0)) return { removed: false }
    const existing = actors.has(sessionId)
    const actor = ensureActor(sessionId)
    // A chat that no runner serves has no entry, so its record alone decides.
    if (!await actor.shouldTombstone()) {
      if (!existing && actors.get(sessionId) === actor) actor.retireIfUnused()
      return { removed: false }
    }
    await actor.dispatch({ kind: "session.discard_transient" })
    return { removed: true }
  }
  async function deleteSession(sessionId: string, inactiveBefore?: number): Promise<boolean> {
    if (inactiveBefore !== undefined) {
      const existing = actors.has(sessionId)
      const actor = ensureActor(sessionId)
      try {
        return await actor.dispatch({ kind: "session.delete", inactiveBefore })
      } finally {
        if (!existing && actors.get(sessionId) === actor) actor.retireIfUnused()
      }
    }
    if (!deps.sessionStore.has(sessionId) && await deps.manager.read(sessionId) === null) {
      // Unreadable metadata must not block removal: no live runtime exists for
      // a session that cannot be projected, so skip the actor and tombstone
      // directly (the metadata-store delete is unconditional by design).
      if (!await isCorruptSession(sessionId)) return false
      await executeChildSessionDeletion(await deps.manager.admitDeletion(sessionId))
      return true
    }
    shownSessions.delete(sessionId)
    await ensureActor(sessionId).dispatch({ kind: "session.delete" })
    return true
  }
  async function isCorruptSession(sessionId: string): Promise<boolean> {
    return (await deps.manager.listMetadata()).errors.some((error) => error.sessionId === sessionId)
  }
  async function renameSession(sessionId: string, patch: SessionTitlePatch): Promise<boolean> {
    if (!deps.sessionStore.has(sessionId) && await deps.manager.read(sessionId) === null) return false
    // Ordered mailbox command: rename may materialize a transient chat's
    // durable row, so it must serialize against a cold send doing the same.
    return ensureActor(sessionId).dispatch({ kind: "session.rename", ...patch })
  }
  function reorderSession(sessionId: string, beforeSessionId: string | null): boolean {
    return deps.sessionStore.reorder(sessionId, beforeSessionId)
  }
  /** Out-of-actor by design: a notice dismissal is a store patch, never runner
   *  coordination. Dismissing a scope with no raised notice is a successful
   *  no-op, matching resolve semantics everywhere else. */
  function dismissNotice(sessionId: string, scope: string): boolean {
    if (!deps.sessionStore.has(sessionId)) return false
    deps.sessionStore.updateEntry(sessionId, { noticeOperation: { operation: { type: "resolve-scope", scope }, timestamp: Date.now() } })
    return true
  }
  /** The one Interrupt of a session by a person or by the parent agent of
   *  a child. Preemptive and actor-free, like the detach below: a running
   *  turn, step, or subagent run is cut at once. A chat answers only once
   *  its cut is durable. A session at rest takes its
   *  turn with the runtime's continuation of it, and work that would continue
   *  on its own then ends as interrupted by `by` (`interruptOwedWork`).
   *  A subagent's run lives in its parent's runner, so its live control
   *  cuts it and settles it as interrupted. */
  async function interruptSession(sessionId: string, by: ControlInterruption, address?: WorkflowDeliveryAddress): Promise<boolean> {
    const interruptLive = (): boolean | Promise<boolean> | undefined => {
      const control = liveSessionControl(reader, sessionId)
      if (control?.member) return control.member.interrupt(by)
      if (deps.workflowHosts.isRunning(sessionId)) return deps.workflowHosts.get(sessionId)?.interrupt(by, address)
      if (control?.child) return control.child.interrupt(by)
      const runner = deps.sessionStore.activeRunner(sessionId)
      if (!runner) return undefined
      const pending = runner.pendingPersonInterrupt
      if (pending) return pending.then(() => true)
      const entry = deps.sessionStore.get(sessionId)
      if (!entry || isTurnAtRest({ activity: entryActivity(entry), waitingOnBackgroundWork: entry.waitingOnBackgroundWork })) return undefined
      if (!runner.interrupt()) return false
      return runner.awaitLogicalTurnDurability().then(() => true)
    }
    const live = interruptLive()
    if (live !== undefined) return live
    return deps.lanes.run(sessionId, async () => {
      const attemptIds = address === undefined ? undefined : await workflowAttemptsReached(reader, sessionId, address)
      const entry = deps.sessionStore.get(sessionId)
      return await interruptOwedWork({
        ...owedWork, id: sessionId, by,
        ...(attemptIds === undefined ? {} : { attemptIds }),
        ...(entry?.kind === "chat" && entry.runner ? { holder: entry.runner } : {}),
      }) || (await interruptLive() ?? false)
    })
  }
  async function resumeChat(sessionId: string): Promise<ResumeChatOutcome> {
    // A resume is new work on the session, so it activates the session the
    // way a send does: the runner it starts is the session's, and the row
    // that admits Interrupt while the turn runs reads the active lifecycle.
    if (!isResidentChat(sessionId) && !(await activateChat(sessionId))) return { ok: false, reason: `Session ${sessionId} is no longer available` }
    if ((await deps.manager.read(sessionId))?.lifecycleState === "inactive") await deps.manager.updateLifecycleState(sessionId, "active")
    return ensureActor(sessionId).dispatch({ kind: "chat.resume" })
  }
  function releaseForegroundBash(sessionId: string, toolUseId: string): boolean {
    // Preemptive and actor-free: the hold lives on the runner in the shared
    // session store, and workflow sessions have no per-session chat actor.
    return liveSessionControl(reader, sessionId)?.member?.releaseForegroundBash(toolUseId)
      ?? deps.sessionStore.activeRunner(sessionId)?.releaseForegroundBash(toolUseId)
      ?? false
  }
  /** A person's Stop of one background call of a session. A call that
   *  launched a child stops through the child's durable binding, and the
   *  child kind's installed owner settles it, so no runner has to hold the
   *  call: the Stop works for every launch origin and after the chat's runner
   *  restarted or ended. It runs outside the chat's mailbox, so a Stop never
   *  waits for the chat's running turn. A command a planned
   *  replacement handed over stops through the keeper. Other work stops in
   *  the registry of the live run that owns it: a subagent's or a workflow
   *  agent's through its live control, because neither has a chat actor, and a
   *  chat's through its runner. */
  async function terminateBackgroundWork(sessionId: string, toolUseId: string): Promise<void> {
    if (deps.keeper.terminate(sessionId, toolUseId)) return
    const settle = await deps.sessionStops(sessionId, toolUseId)
    const control = liveSessionControl(reader, sessionId)
    const agent = control?.child ?? control?.member
    log.info("background stop routed", { sessionId, route: settle ? "child-binding" : agent ? "live-agent" : "runner" })
    if (settle) {
      const answer = await settle()
      if (!answer.ok) throw new Error(answer.error)
      return
    }
    const stopping = agent ? agent.terminateBackgroundWork(toolUseId) : await ensureActor(sessionId).dispatch({ kind: "background.terminate", toolUseId })
    if (!stopping) throw new Error("Flywheel found no running work to stop here. It may have ended already.")
  }
  /** An answer or a skip continues the chat's turn, so it activates a
   *  paused chat as a message and a Resume do (PI-INTERACTION-185). */
  async function settleQuestion(sessionId: string, command: { readonly kind: "question.answer"; readonly toolUseId: string; readonly answers: QuestionAnswers } | { readonly kind: "question.cancel"; readonly toolUseId: string }): Promise<QuestionSettlementOutcome> {
    const outcome = await ensureActor(sessionId).dispatch(command)
    if (outcome.ok && isResidentChat(sessionId)) await markActive(sessionId)
    return outcome
  }
  function answerQuestion(sessionId: string, toolUseId: string, answers: QuestionAnswers): Promise<QuestionSettlementOutcome> {
    return settleQuestion(sessionId, { kind: "question.answer", toolUseId, answers })
  }
  function cancelQuestion(sessionId: string, toolUseId: string): Promise<QuestionSettlementOutcome> {
    return settleQuestion(sessionId, { kind: "question.cancel", toolUseId })
  }
  function compactChat(sessionId: string): Promise<boolean> {
    const member = liveSessionControl(reader, sessionId)?.member
    if (member) return member.compact()
    return ensureActor(sessionId).dispatch({ kind: "chat.compact" })
  }
  function reviewChat(sessionId: string): Promise<boolean> {
    return ensureActor(sessionId).dispatch({ kind: "chat.learn" })
  }
  async function recallQueuedMessage(sessionId: string): Promise<ChatInputLike | null> {
    return await ensureActor(sessionId).dispatch({ kind: "recall-input" })
  }
  function runtimeState(sessionId: string): Extract<SessionRuntimeView, { kind: "starting" | "failed" }> | null {
    return actors.get(sessionId)?.runtimeState() ?? null
  }
  async function awaitAcceptedWork(sessionIds: readonly string[]): Promise<void> {
    const held = (): SessionRuntimeActor[] => sessionIds.flatMap((sessionId) => actors.get(sessionId) ?? [])
    let joined: readonly SessionRuntimeActor[]
    do {
      joined = held()
      await Promise.all(joined.map((actor) => actor.awaitAcceptedWork()))
    } while (held().some((actor) => !joined.includes(actor) || actor.hasAcceptedWork()))
  }
  function warmChatRunner(): Promise<void> {
    return deps.runnerCapabilities().then(({ runnerLoader }) => runnerLoader.warm(), () => {})
  }
  /** Moves every held foreground command of every session here to the
   *  background, and settles once each moved command is tracked or has
   *  ended. A child's held commands are its parent's, so the move covers
   *  them before any child's interrupt. */
  async function transferForegroundForReplacement(): Promise<void> {
    await Promise.all([
      ...deps.sessionStore.allIds().flatMap((sessionId) => [
        deps.sessionStore.activeRunner(sessionId)?.transferForegroundForReplacement(),
        liveSessionControl(reader, sessionId)?.member?.transferForegroundForReplacement(),
      ]),
      ...deps.workflowHosts.allIds().map((id) => deps.workflowHosts.get(id)?.transferForegroundForReplacement()),
    ])
  }
  /** Interrupts the running children and then the running workflow agents,
   *  each while the host that settles it still runs, so each records that the
   *  exit cut it. The chats follow with their own close. A failure costs only
   *  that work its record, which the next start's repair writes. */
  async function interruptForExit(): Promise<void> {
    const settled = [
      ...await Promise.allSettled(liveChildRuns(reader).map((control) => control.child.interrupt("exit"))),
      ...await Promise.allSettled(deps.workflowHosts.allIds().map((id) => deps.workflowHosts.get(id)?.interruptForExit())),
    ]
    const errors = settled.flatMap((result) => result.status === "rejected" ? [errorMessage(result.reason)] : [])
    if (errors.length > 0) log.warn("some running work did not record that the exit cut it", { count: errors.length, errors })
  }
  /** The stop of everything this supervisor runs. The stop of a served
   *  runtime ends each running turn as an exit's cut, which the next start
   *  continues and no surface shows (ARCH-SESSIONS-039); a one-shot runtime's
   *  ends as the runtime's interrupt. When a planned replacement asked for the
   *  stop, each running shell command goes to the next build instead of
   *  ending: the work of the modules stops first, then its held foreground
   *  commands move to the background, and
   *  every host that closes from then on, and the keeper after them, hands its
   *  commands over (PI-REMOTE-019, ARCH-RUNTIME-033).
   *
   *  Marking an actor closing invalidates its startup in flight, and each
   *  retained settlement joins the store and auth lifecycle promises supplied
   *  by the composition owner. A stop that a client holds the project through
   *  is a runtime restart: each tab that client shows attaches its session
   *  again, so the stop keeps a blank chat for it. A stop that no client holds
   *  the project through, such as the project's sleep, is the close of every
   *  tab: it discards a blank chat as a tab's close does, and it removes each
   *  paused empty chat, which no tab closes (PI-INTERACTION-075, ARCH-RUNTIME-024). */
  async function disposeAll(): Promise<void> {
    const clientsHold = deps.clientsHold()
    const cause = deps.served ? "exit" : "runtime"
    await loggedOperation({ log, operation: "dispose all", level: "info", fields: { actors: actors.size, clientsHold }, summarize: (removed) => ({ removedEmptyChats: removed }) }, async () => {
      // The sessions open here as the stop begins: each actor decides its own.
      const open = new Set([...deps.sessionStore.allIds(), ...actors.keys()])
      disposed = true
      // A stop ends no reply wait: each stays held, and the next runtime
      // registers it again and applies the end rules (ARCH-SESSIONS-032).
      suspendReplyWaits(reader)
      const closing = [...actors.values()]
      for (const actor of closing) actor.markClosing()
      if (deps.beginStop()) {
        // A script that waits for a held command must not read the move as that command's result (ARCH-TOOLS-030).
        await deps.stopModuleWork?.()
        await transferForegroundForReplacement().catch((error: unknown) => {
          log.warn("some foreground commands could not move to the background, so they end with this runtime", { error: errorMessage(error) })
        })
      }
      if (deps.served) await interruptForExit()
      // Shutdown shelves turns; it never speaks the Escape verb. The user
      // interrupt path records a durable "Interrupted by user." marker as
      // confirmation of intent, and a runtime that is merely stopping must
      // not forge that record. The session store's settlement below aborts
      // each workflow with the same interruption.
      for (const actor of closing) actor.prepareForShutdown(cause)
      // A startup that fails is a settled startup: only the close settlements
      // below carry an unsafe outcome worth reporting.
      await Promise.allSettled(closing.map((actor) => actor.settleStartup()))
      // A command that ran during the wait can have set a rest watch again;
      // the second mark cancels it before the drain.
      for (const actor of closing) actor.markClosing()
      await Promise.all(closing.map(actor => actor.joinOrderedWork()))
      const actorSettlements = await Promise.allSettled(closing.map((actor) => actor.closeSettled(clientsHold ? "restart" : "close")))
      const removed = clientsHold ? [] : await removePausedEmptyChats(open)
      const settlements = await Promise.allSettled([deps.lifecycle.settleSessionStore(cause)])
      // The keeper closes once every host has closed with its runner, so no
      // host's adoption can still take a command the keeper hands over or ends.
      const keeperSettlement = await Promise.allSettled([deps.keeper.close()])
      const authSettlement = await Promise.allSettled([deps.lifecycle.settleAuthAdmission()])
      actors.clear()
      const failures = [...actorSettlements, ...settlements, ...keeperSettlement, ...authSettlement].flatMap((settlement) => settlement.status === "rejected" ? [settlement.reason] : [])
      if (failures.length > 0) throw new AggregateError(failures, "runtime supervisor disposal failed")
      return removed
    })
  }
  /** The paused empty chats that no tab will close: an earlier stop that a
   *  client held, a recovery, or the close of a tab while the executor
   *  recovered from an exit paused each one. The catalog metadata names the
   *  candidates, a paused chat with the label every new chat has, so only a
   *  candidate is read further, by the rule that decides every empty chat
   *  (`isEmptyChat`). A chat open here is its actor's to decide. A candidate
   *  that fails is recorded and left to the next such stop, and the others
   *  go on. Returns the chats it removed. */
  async function removePausedEmptyChats(open: ReadonlySet<string>): Promise<readonly string[]> {
    const listing = await deps.manager.listMetadata().catch((error: unknown) => {
      log.warn("paused empty chats could not be listed; the next stop that no client holds the project through removes them", { error: errorMessage(error) })
      return undefined
    })
    const candidates = listing?.sessions.filter((row) =>
      row.kind === "chat" && row.lifecycleState === "inactive" && isUntitledSession(row.label) && !open.has(row.id)) ?? []
    const removed: string[] = []
    for (const { id } of candidates) {
      try {
        if (!await isEmptyChat(await deps.manager.read(id), reader)) continue
        await executeChildSessionDeletion(await deps.manager.admitDeletion(id))
        removed.push(id)
      } catch (error) {
        log.warn("a paused empty chat could not be removed; the next stop that no client holds the project through tries again", { sessionId: id, error: errorMessage(error) })
      }
    }
    return removed
  }
  return { claimComposerReturns: (sessionId, submissionIds) => claimComposerReturns({ reader, writer: eventWriter }, sessionId, submissionIds), reconcileChildSessionCompletions, openSessionRuntime, adoptBlankChat, forkSession, activateSession, releaseSession, hideSession, ensureChatRunner, sessionKind, sendChat, closeChat, discardTransientChat, deleteSession, renameSession, reorderSession, dismissNotice, interruptSession, resumeChat, releaseForegroundBash, terminateBackgroundWork, answerQuestion, cancelQuestion, compactChat, reviewChat, requestChatContext, recallQueuedMessage, runtimeState, ownedSessionIds: () => [...actors.keys()], awaitAcceptedWork, warmChatRunner, disposeAll }
}
