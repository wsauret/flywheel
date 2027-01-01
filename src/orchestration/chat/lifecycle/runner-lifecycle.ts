import { createChatModuleHosts } from "../chat-module-host.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { createEmit, type EventBus } from "../../../infra/substrate/events/event-bus.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { ConnectionState } from "../../../infra/substrate/events/output-blocks.js"
import type { ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import { PersistenceWriteRefused } from "../../../infra/substrate/store/event-store-types.js"
import { wakeInput, type AgentLoopWakeInput, type TurnEndedContext } from "../../../infra/substrate/events/agent-loop-events.js"
import { randomUUID } from "node:crypto"

import { recordUnreadResumes, watchChatRun } from "./chat-unread-input.js"
import { endsRunLocally, localFailureMessage } from "../../agent-runtime/llm/routing/runtime-errors.js"
import { createAgentGeneration } from "../../agent-runtime/runner/turn-host/host.js"
import type { AgentHostContextOptions } from "../../agent-runtime/runner/turn-host/types.js"
import { reportPersistenceWriteRefusal, resolveProviderNotices } from "../../agent-runtime/runner/agent-resilience.js"
import { AgentTurnAborted } from "../../agent-runtime/runner/turn-host/agent-turn-types.js"
import type { ChatSessionDeps, ChatSessionState } from "../types.js"
import type { ChatPorts } from "../host-ports.js"
import { createForegroundBashHoldController } from "../../session/control/background-work/foreground-bash-hold.js"
import type { RetryState } from "../../agent-runtime/llm/retry-budget.js"
import type { AgentRunResult } from "../../agent-runtime/types.js"
import type { AgentLoopMaintenance } from "../../agent-runtime/agent-loop-types.js"
import { ChatTurnMailbox } from "../turn-mailbox.js"
import { createChatTurnSlot, type ChatTurnLease } from "../turn-slot.js"
import { createChatQueuedInputRecall } from "./chat-queued-input-recall.js"
import { createChatQuestionHold } from "./chat-question-hold.js"
import { createChatMessageDelivery } from "./runner-message-delivery.js"
import { createChatWorkspace } from "./chat-workspace.js"
import { createChatTurnFailures } from "./chat-turn-failures.js"
import { createChatIdleLanding } from "./chat-idle-landing.js"
import type { OutputSession } from "../../session-store/output-session.js"
import { createRunnerBusBridge } from "../../agent-runtime/runner/bus-bridge.js"
import { completionWorkIds } from "../../session/control/background-work/background-work-notifications.js"
import type { AskUserController } from "../../agent-runtime/tools/sessions/ask-user-controller.js"
import { createModuleChatObservers } from "./module-observers.js"
import { readChatTurnEndEvidence } from "../../session/control/chat-session-run-evidence.js"
import { createChatWaitState } from "../runner-wait-state.js"
import { watchNoticeRow } from "../../../infra/substrate/events/watch-notices.js"
import { restoreChildWork } from "../../session/control/children/restored-child-work.js"
import { isAutomaticCut, waitsForPerson } from "../../session/conversation/turn-end-record.js"
import { NO_MODULE_RUNTIMES, type ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js"
import { createIdleCompaction } from "../idle-compaction.js"
import { createChatInvocationCompletion, createChatTurnDurability, type ChatTurnEnding } from "../runner-completion.js"
import { createChatCapacityWait } from "./chat-capacity-wait.js"
import { continueChatSavedWork, createChatBackground, holdChatRuntime } from "./chat-background.js"
import { createSessionEngines } from "./session-engines.js"
import { createChatRequestOptions } from "./chat-request-options.js"
import { createChatTurnStops } from "../../session/control/chat-turn-stops.js"

const log = Log.create({ service: "chat" })

interface RunningChatTurn {
  readonly completion: ReturnType<typeof createChatInvocationCompletion>
  readonly lease: ChatTurnLease
  preparatoryContextBuilt: boolean
  /** The decision of an attempt that begins with a compaction or hold: whether the last turn waits for the person. */
  maintenance?: Promise<AgentLoopMaintenance>
  /** The start consumes a Resume, which continues the open wait of a turn
   *  that an exit cut (`AgentLifecycleCallbacks.continuedWait`).
   *  A maintenance start that parks for the person carries it as well, for
   *  the Resume that the parked loop consumes. */
  readonly resumes?: true
}

type TurnStartupPurpose = "interactive" | "queued" | "maintenance"

interface ChatRunnerLifecycleInput {
  deps: ChatSessionDeps
  eventBus: EventBus
  session: OutputSession
  state: ChatSessionState
  askUser: AskUserController & { hasPendingQuestions(): boolean }
  setConnectionState: (state: ConnectionState) => void
  awaitDurableFacts: () => Promise<void>
}

export function createChatRunnerLifecycle(lifecycleInput: ChatRunnerLifecycleInput): ChatPorts {
  const { deps, session, state, askUser, setConnectionState, awaitDurableFacts } = lifecycleInput
  const emit = createEmit(lifecycleInput.eventBus)
  const turns = createChatTurnSlot()
  const generation = createAgentGeneration({ createRunner: deps.createAgent, closeTurnWithoutContext: turns.closeLiveTurn })
  const { sessionId } = deps
  // Chat input is purely next-turn: external arrivals (user messages,
  // subagent completion batches) defer to the next turn deterministically.
  // No current-turn channel exists today; see chat/turn-mailbox.ts.
  const idleCompaction = createIdleCompaction({
    enabled: () => !state.ended && deps.idleCompaction?.enabled() === true && deps.proactiveCompactionThreshold() > 0,
    request: () => { mailbox.enqueueCompact("idle") },
  })
  const mailbox = new ChatTurnMailbox(idleCompaction.cancel)
  const cancelIdleCompaction = (): void => {
    idleCompaction.cancel()
    mailbox.cancelIdleCompaction()
  }
  const unsubscribeIdleCompaction = deps.idleCompaction?.subscribe(cancelIdleCompaction)
  const wait = createChatWaitState({
    turns, sessionId,
    readLastTurnWaitsForPerson: async () => waitsForPerson((await readChatTurnEndEvidence(deps.infra.projectionReader, deps.conversationId, { restoreWait: true }))?.turnEnd),
  })
  const capacity = createChatCapacityWait({ sessionId, conversationId: deps.conversationId, unattended: deps.rootChatCompletion?.unattended === true, eventStore: deps.infra.eventStore, onNotice: (operation) => { emit("agent.notice.changed", { sessionId, data: { operation } }) } })
  const durability = createChatTurnDurability({
    endTurn: () => deps.treeWriter.endTurn(), onFailure: deps.onTreeFailure,
    personCut: () => wait.turnCut()?.kind === "interrupted" && !deps.treeWriter.holdsForQuestion(),
    writePersonInterrupt: () => deps.treeWriter.commitTurnEnd("person"),
  })
  // How the last turn ended, until the chat accepts input or starts a turn (`ChatPorts.lastTurnEnding`).
  let lastTurnEnding: ChatTurnEnding | undefined
  // A run that no person reads records no stop for the person (ARCH-SESSIONS-051).
  const turnStops = createChatTurnStops({ sessionId, conversationId: deps.conversationId, writer: deps.infra.sessionEventWriter, branch: deps.treeWriter, attended: deps.rootChatCompletion?.unattended !== true })
  const { background, notifications, onBackgroundEvent } = createChatBackground({
    deps, emit, mailbox, awaitDurableFacts, admitsInput: () => !state.ended && !deps.rootChatCompletion?.sealed,
    deliver: (text, notificationKey) => submit(text, { source: "background", notificationKey }),
    // A watch holds its events while the chat cannot take a turn: its turn
    // was interrupted, also as the stored turn end of a chat with no turn in
    // the slot records it, a question waits for the person, or it waits for
    // model capacity (PI-AGENT-136).
    holdsWatchEvents: () => wait.waitsForPersonNow() || askUser.hasPendingQuestions() || capacity.waiting(),
  })
  const foregroundBashHold = createForegroundBashHoldController((activeIds) => deps.updateEntry({ activeForegroundBashToolCallIds: activeIds }))
  let moduleRuntimes: ModuleRuntimes = NO_MODULE_RUNTIMES
  const runtimeListeners = new Set<(modules: ModuleRuntimes) => void>()
  const moduleObserver = createModuleChatObservers(deps.moduleSelection, {
    sessionId,
    eventStore: deps.infra.eventStore,
    projectionReader: deps.infra.projectionReader,
    writer: deps.infra.sessionEventWriter,
    enqueueSilentSystem: (message) => { mailbox.enqueueSilentSystem(message) },
    showSystemMessage: (message) => { session.pushSystemMessage(message, Date.now()); session.flush() },
  }, lifecycleInput.eventBus)
  background.addSettle(async () => { await moduleObserver.dispose() })

  const moduleHosts = createChatModuleHosts(deps.moduleSelection, { deps, state, emit, background, foregroundBashHold, mailbox, hasActiveTurn })
  background.addSettle(() => moduleHosts.dispose())

  // A chat with no provider session identity yet takes one now, which its pre-start and its first run share: the
  // client that the pre-start built serves the run, and holds the identity that it was built with. The first run's
  // result records it as the chat's identity (`captureProviderConversationId`).
  let mintedProviderSessionKey: string | undefined
  const chatProviderSessionKey = (): string => state.providerConversationId ?? (mintedProviderSessionKey ??= `agent-${randomUUID()}`)

  function workspaceFailure(message: string): void { session.pushSystemMessage(message, Date.now(), { level: "error" }); session.flush() }
  const turnFailures = createChatTurnFailures({ sessionId, session, treeWriter: deps.treeWriter })
  /** Shows the chat at work for a compaction that starts no logical turn.
   *  The park after the compaction, or the end of the run, ends it. */
  function showCompactionStart(): void { emit("agent.turn.resumed", { sessionId, data: {} }) }
  const workspace = createChatWorkspace({ deps, emit, background, onFailure: workspaceFailure })
  const requestOptions = createChatRequestOptions({
    deps, workspace: workspace.open, surfaces: { background, foregroundBashHold, askUser }, awaitDurableFacts, providerSessionKey: chatProviderSessionKey,
  })
  // The session's engines live while a client shows it, which the session's owner reports (`ChatRunner.setShown`).
  const engines = createSessionEngines({
    sessionId, prepareRequest: deps.prepareRequest, resolveRoles: deps.resolveRoles,
    chatOptions: requestOptions.prestart,
    hostOptions: requestOptions.host,
  })
  const unsubscribeRoleChanges = deps.subscribeRoleChanges(() => { engines.rolesChanged() })

  function isLiveTurn(turn: RunningChatTurn): boolean {
    return turns.ownsTurn(turn.lease) && !turn.lease.signal.aborted
  }

  function hasActiveTurn(): boolean {
    return turns.turnState === "active"
  }

  const recalls = createChatQueuedInputRecall({
    mailbox, session, retire: (keys) => deps.treeWriter.dropQueuedUserInputs(keys), ended: () => state.ended,
  })
  deps.treeWriter.ownQueuedUserInputs((key) => mailbox.holdsDispatchId(key) || recalls.withdraws(key))
  const questionHold = createChatQuestionHold({ treeWriter: deps.treeWriter, mailbox, session, ended: () => state.ended, refreshDisplay: deps.refreshDisplay })
  const landWhileIdle = createChatIdleLanding({
    turns, mailbox, wait, recalls, ended: () => state.ended, onTreeFailure: (error) => deps.onTreeFailure(error), startQueuedInputTurn,
    sessionId, agentWorkWaits: () => deps.agentWorkWaits?.() === true,
  })

  async function completeCurrentModelTurn(turn: RunningChatTurn, runtimeConfig?: TurnEndedContext["runtimeConfig"]): Promise<void> {
    if (!isLiveTurn(turn)) return
    // Per-turn boundaries: the runner parks in the input source reservation
    // between turns, so durability and output-projection turn-end semantics
    // fire here, not at runner exit. The adapter handles the output reset
    // from the explicit logical lifecycle event before this flush lands.
    emit("agent.logical_turn.ended", { sessionId, data: { status: "completed" } })
    await moduleObserver.onTurnComplete("turn_end")
    session.flush()
    await durability.end()
    moduleHosts.onTurnCompleted(runtimeConfig?.moduleSections)
  }

  async function buildRunnerContextOptions(
    turn: RunningChatTurn,
    providerConversationId?: string,
    startupPurpose: TurnStartupPurpose = "interactive",
  ): Promise<AgentHostContextOptions> {
    turn.completion.bindInputSource(() => mailbox.hasPending)
    turn.completion.beginAttempt()
    const firstBuild = !turn.preparatoryContextBuilt
    let requestContext: string | undefined
    if (mailbox.pendingInput?.kind === "request-context") {
      const pending = mailbox.pendingInput
      mailbox.drainPending()
      // A cold runner must read a trailing canonical user turn. The loop
      // cannot commit this invocation because strict context assembly precedes it.
      await deps.treeWriter.commitUserTurn(pending.input)
      if (!isLiveTurn(turn)) throw new AgentTurnAborted()
      requestContext = pending.text
      emit("agent.logical_turn.started", { sessionId, data: { origin: "user", reason: "queued_input" } })
      turnStops.started()
    }
    const roles = await deps.resolveRoles()
    if (!isLiveTurn(turn)) throw new AgentTurnAborted()
    const selectedModel = roles.get("chat")
    // The session tree IS the model-visible context. Build it after any
    // commitUserTurn has settled so the trailing user message is included;
    // the agent runtime treats that trailing user as the current turn and
    // does not re-seed the instruction. A maintenance start answers no
    // person, so module work owed to the next person's turn waits for one.
    if (startupPurpose !== "maintenance") await moduleHosts.beforeTurn()
    // An attempt that begins with a compaction or hold sends no request on the
    // stored history, so an assistant tail is no prefill, and it parks after it.
    const maintenanceStart = startupPurpose === "maintenance" && firstBuild
    const beginsWithControl = mailbox.offerOwedControl(maintenanceStart) || maintenanceStart
    if (beginsWithControl && !maintenanceStart) turn.maintenance = wait.decideMaintenance(turn.lease)
    // After a refused start, the next message follows the unread one in
    // the mailbox. The loop appends them before its first provider request.
    const preparatory = beginsWithControl || startupPurpose === "queued"
    const treeContext = await deps.treeWriter.buildContext(preparatory ? { allowAssistantTail: true } : undefined)
    turn.preparatoryContextBuilt = true
    if (beginsWithControl && treeContext.messages.length === 0) {
      mailbox.drainPending()
      throw new AgentTurnAborted()
    }
    // A maintenance start parks where the last turn ended (`decideMaintenance`).
    const maintenance = turn.maintenance ? await turn.maintenance : undefined
    // A start that parks for the person or consumes their Resume carries
    // the open wait that a Resume of an exit cut continues.
    const restored = maintenance || turn.resumes
      ? await readChatTurnEndEvidence(deps.infra.projectionReader, deps.conversationId, { restoreWait: true }) : undefined
    const parked = maintenance && !maintenance.personWait ? restored?.restoredWait : undefined
    const planned = parked && !parked.parkOnly && !parked.recovery && isAutomaticCut(restored?.turnEnd.end)
    const restoredWait = parked && planned ? { ...parked, planned } : parked
    const continuedWait = maintenance?.personWait || turn.resumes ? restored?.continuedWait : undefined
    if (!isLiveTurn(turn)) throw new AgentTurnAborted()
    // The loop answers input already in history without a logical turn start.
    // Resume the activity clock here, as for a live wait that woke on input.
    if (firstBuild && restoredWait?.requestOwed) {
      turnStops.started()
      emit("agent.turn.resumed", { sessionId, data: {} })
    }
    await moduleHosts.replay(treeContext.messages)

    const busBridge = createRunnerBusBridge({ emit, sessionId, isLive: () => isLiveTurn(turn) })

    return {
      ...await requestOptions.send(selectedModel, engines.chat),
      conversation: requestOptions.conversation({
        providerSessionKey: providerConversationId, priorMessages: treeContext.messages, isLive: () => isLiveTurn(turn),
        recordInterruption: durability.recordPersonInterrupt,
        onAssistantMessage: (message) => { moduleHosts.noteAssistantMessage(message.content) },
      }),
      ...(requestContext ? { requestContext } : {}),
      resetContribution: () => moduleObserver.resetContribution(),
      ...busBridge,
      waitForEventCapacity: (signal) => lifecycleInput.eventBus.waitForCapacity(signal),
      onNotification: deps.onNotification,
      onSystemMessage: (message, level) => {
        if (!isLiveTurn(turn)) return
        emit("agent.system_message.recorded", { sessionId, data: { message, level } })
      },
      lifecycle: {
        ...(turn.completion.seal ? { kind: "complete-on-idle" as const, seal: turn.completion.seal } : { kind: "parkable" as const }),
        ...busBridge.lifecycle,
        inputSource: mailbox,
        ...(maintenance ? { maintenance } : {}),
        ...(restoredWait ? { restoredWait } : {}),
        ...(continuedWait ? { continuedWait } : {}),
        // The tree writer's phase follows the logical turn, not the runner's
        // life: a parked runner consuming queued input opens a turn, and a
        // park closes one. An interrupt parks without onTurnEnded, so the
        // park is what lands the interrupt marker and anything else held
        // behind the killed turn.
        onLogicalTurnStarted: (ctx) => {
          engines.turnStarted()
          wait.resumed()
          durability.begin()
          if (ctx.origin === "user") wait.clearStall()
          if (isLiveTurn(turn)) {
            deps.treeWriter.beginTurn()
            turnStops.started()
          }
          busBridge.lifecycle.onLogicalTurnStarted(ctx)
        },
        onTurnParked: async (ctx) => {
          await workspace.park()
          wait.parked(ctx.park)
          await capacity.parked(ctx.park)
          busBridge.lifecycle.onTurnParked(ctx)
          // The loop takes a compaction from this park and resumes no turn for it.
          if (isLiveTurn(turn) && ctx.park === "interrupted" && mailbox.pendingInput?.kind === "compact") showCompactionStart()
          if (isLiveTurn(turn)) await durability.end()
          // The loop parks idle only when its turn was answered, no wait is
          // open, and no work that owes it a result runs: the turn's entries
          // are durable here, so the stop follows its final message.
          if (isLiveTurn(turn) && !state.ended) await turnStops.parked(ctx.park)
          if (isLiveTurn(turn) && !mailbox.hasPending) idleCompaction.park(ctx)
          durability.finish()
          // A turn that waits on its background work still uses the chat's client; its settle ends it.
          if (ctx.park !== "waiting_on_work") engines.turnEnded()
        },
        onTurnResumed: () => {
          engines.turnStarted()
          cancelIdleCompaction()
          wait.resumed()
          durability.begin()
          busBridge.lifecycle.onTurnResumed()
        },
        onTurnEnded: ({ runtimeConfig, contentRefused }) => {
          if (isLiveTurn(turn)) {
            lastTurnEnding = turn.completion.turnEnded(contentRefused === true)
            turnStops.turnEnded(lastTurnEnding)
          }
          return completeCurrentModelTurn(turn, runtimeConfig)
        },
        onConnectionState: (next) => { if (isLiveTurn(turn)) setConnectionState(next) },
        onRuntimeAssembled: async ({ modules }) => {
          moduleRuntimes = modules
          for (const listener of runtimeListeners) {
            try { listener(modules) } catch (error) { log.warn("module runtime listener failed", { error: errorMessage(error) }) }
          }
          if (restoredWait) await restoreChildWork({
            reader: deps.infra.eventStore, projectionReader: deps.infra.projectionReader,
            parentSessionId: sessionId, parentConversationId: deps.conversationId, tasks: background.tasks,
          })
          capacity.refuseResumedWait()
        },
      },
      onBackgroundEvent,
      onChildEvent: (childSessionId, event) => { emit(event.type, { sessionId: childSessionId, data: event.data }) },
    }
  }

  function startTurn(
    message: string | AgentLoopWakeInput,
    opts: {
      source?: "user" | "background"
      skipLogicalStart?: boolean
      purpose?: TurnStartupPurpose
      resumes?: true
      /** The turn continues a settled question: the input held behind it
       *  lands after its result, before the request. */
      releasesHeld?: true
    } = {},
  ): void {
    const lease = turns.takeReservedTurn() ?? turns.reserveTurn()
    if (!lease) throw new Error("startTurn requires an idle or reserved turn slot")
    engines.turnStarted()
    lastTurnEnding = undefined
    const turn: RunningChatTurn = { lease, completion: deps.rootChatCompletion ?? createChatInvocationCompletion(undefined), preparatoryContextBuilt: false, ...(opts.purpose === "maintenance" ? { maintenance: wait.decideMaintenance(lease) } : {}), ...(opts.resumes ? { resumes: true as const } : {}) }
    const reading = watchChatRun(mailbox)
    lease.signal.addEventListener("abort", reading.interrupted, { once: true })
    durability.begin()
    if (opts.source !== "background" && opts.purpose !== "maintenance") wait.clearStall()

    if (opts.skipLogicalStart !== true) {
      emit("agent.logical_turn.started", {
        sessionId,
        data: {
          origin: opts.source === "background" ? "background" : "user",
          reason: "new_input",
        },
      })
      turnStops.started()
    }

    emit("agent.run.started", { sessionId, data: { stepIndex: 0 } })

    // Moving forward clears the action-needed notice: starting a turn resolves
    // any blocked provider notice a prior terminal failure left behind, before
    // the first stream event would.
    emit("agent.notice.changed", { sessionId, data: { operation: resolveProviderNotices() } })

    // providerConversationId is the chat runner's provider session identity,
    // never its prompt-cache key. It is NOT Flywheel's chat context source;
    // the session tree owns that.
    const providerConversationId = chatProviderSessionKey()

    const run = async (): Promise<void> => {
      // Per-attempt bookkeeping only: the runner's typed terminal already says
      // why it exited, so nothing here infers liveness from side-channel flags.
      const classifyResult = (result: AgentRunResult): AgentRunResult => {
        if (!turns.ownsTurn(turn.lease)) return result
        if (result.providerSessionKey && state.captureProviderConversationId(result.providerSessionKey)) {
          // A newly observed provider continuation token lands in the live
          // entry and in durable chat metadata at the same moment.
          deps.updateEntry({ providerConversationId: result.providerSessionKey })
          deps.onChatMetadata?.({ providerConversationId: result.providerSessionKey })
        }
        const captured = { ...result, providerSessionKey: state.providerConversationId ?? result.providerSessionKey }
        session.flush()
        return captured
      }

      let result: AgentRunResult | undefined
      // How a run that failed or that the provider refused ended its turn.
      let runEnding: ChatTurnEnding | undefined
      try {
        // A command a previous build handed to this conversation is this
        // chat's before any request, so the turn parks on it as on its own.
        // The report of a lost script arrives like any notice, so no request waits for it.
        void background.reportLostScripts()
        await background.adoptHandedOver()
        if (opts.releasesHeld) await questionHold.release()
        result = await generation.runTurn({
          createContextOptions: async ({ providerSessionKey }: RetryState) =>
            buildRunnerContextOptions(turn, providerSessionKey ?? providerConversationId, opts.purpose),
          onContextCreated: (ctx) => {
            // The host aborts the context when this callback throws.
            if (!isLiveTurn(turn)) throw new AgentTurnAborted()
            reading.started()
            state.attachRunner(ctx)
            deps.treeWriter.beginTurn()
          },
          message,
          resilience: {
            setConnectionState: (next) => { if (isLiveTurn(turn)) setConnectionState(next) },
            pushSystemMessage: (msg) => { if (isLiveTurn(turn)) turnFailures.publish(msg) },
            onNotice: (operation) => {
              // Resilience clears notices before publishing a startup failure.
              // Input accepted in response must count as new authorization.
              reading.failed()
              if (!isLiveTurn(turn)) return
              emit("agent.notice.changed", { sessionId, data: { operation } })
            },
            signal: turn.lease.signal,
            originalProviderSessionKey: providerConversationId,
            ...capacity.resilience,
          },
          classifyResult,
          onAttemptFailure: async () => {
            if (!isLiveTurn(turn)) return
            try {
              await deps.treeWriter.flushSavePoint()
            } catch (err) {
              deps.onTreeFailure(err)
              throw err
            }
          },
        }).finally(() => { mailbox.dropOwedControl() })
        if (!turns.ownsTurn(turn.lease)) return
        // The runner is done: pending assistant/tool_result entries become
        // durable as one batch before any next provider request observes
        // them via `buildContext`, and the writer is idle for the next one.
        runEnding = await turn.completion.finish(result.terminal, durability.end)
        lastTurnEnding = runEnding ?? lastTurnEnding
        if (result.terminal.kind === "stream_stalled") wait.stall()
        const completed = state.ended || result.terminal.kind === "completed" || result.terminal.kind === "budget_exhausted"
        state.detachRunner(session, completed ? "completed" : "paused")
      } catch (err) {
        if (!turns.ownsTurn(turn.lease)) return
        if (err instanceof PersistenceWriteRefused && result?.terminal.kind !== "local_persistence_error") reportPersistenceWriteRefusal(err, { pushSystemMessage: turnFailures.publish })
        reading.failed()
        if (!state.ended && endsRunLocally(err)) turnFailures.publish(localFailureMessage(err))
        else if (!state.ended && !(err instanceof PersistenceWriteRefused)) log.warn("agent turn exited unexpectedly", { error: errorMessage(err) })
        // Even on failure, completed messages already buffered must land:
        // committed pending writes are preserved across abort.
        await durability.end().catch(() => undefined)
        state.detachRunner(session, "paused")
      } finally {
        // A run that someone cut keeps its Resume unread: the cut decides what continues.
        if (!reading.readQueue() && isLiveTurn(turn) && !state.ended && wait.turnCut() === undefined) await recordUnreadResumes({ mailbox, treeWriter: deps.treeWriter, onTreeFailure: deps.onTreeFailure })
        await turnFailures.save()
        if (turns.ownsTurn(turn.lease) && !deps.commandHandover?.handsOver()) await workspace.park()
        lease.signal.removeEventListener("abort", reading.interrupted)
        const owned = turns.ownsTurn(turn.lease)
        if (owned) durability.finish()
        // The turn settled on every exit here, and its run no longer uses the chat's client. A turn that a newer turn
        // replaced leaves the newer turn's end to it.
        if (owned) engines.turnEnded()
        // The decision reads the queue as the open recall leaves it. An
        // interrupt can release the slot meanwhile, so ownership is read again.
        if (owned && recalls.open) await recalls.open
        // Input that a run left unread waits for the person (`watchChatRun`).
        const canResume = !wait.stalled || mailbox.hasPendingUserMessage
        // Input queued behind a question that still waits, as a person's
        // interrupt of the parked ask leaves it, waits for the answer's turn.
        if (turns.ownsTurn(turn.lease) && reading.admitsNext(turn.lease.signal.aborted) && !state.ended && !turn.completion.sealed && mailbox.hasPending && canResume && !deps.treeWriter.holdsForQuestion()) {
          turns.continueAfterTurn(turn.lease, startQueuedInputTurn)
        } else if (runEnding && isLiveTurn(turn) && !state.ended && background.tasks.awaitedTaskCount() === 0) {
          // A failed run stopped the chat, under the rule of the loop's idle
          // park: nothing continues it, the person did not cut it, and no
          // work owes it a result. That work's own turn stops it instead.
          // The write queues without holding the turn slot, so the start of
          // a later turn lands after it.
          void turnStops.runEnded(runEnding)
        }
      }
    }

    turns.startTurn(lease, run)
  }

  /** Starts a turn that only assembles the runtime and then parks. */
  function startMaintenanceTurn(): void {
    mailbox.enqueueHold()
    startTurn(wakeInput(), { skipLogicalStart: true, purpose: "maintenance" })
  }

  /** Starts the turn that drains the mailbox, for input that waits there
   *  with no loop left to consume it. */
  function startQueuedInputTurn(): void {
    startTurn(wakeInput(), { source: "user", purpose: "queued", skipLogicalStart: true })
  }

  // Single submission channel for both user input and subagent completion
  // batches. Branch-not-both: if a runner is attached, enqueue for the
  // parked loop's drainPending; otherwise spawn a fresh runner whose
  // buildContext picks up the already-committed user turn from the tree.
  // After state.end() (session shutdown) drop silently.
  //
  // A background notification is held before either delivery branch. With an
  // attached runner it keeps the existing silent mailbox path. Without one,
  // its system-origin conversation entry commits before the respawn reads context.
  //
  // Two producers can deliver one keyed notification at once: an adopted
  // command's own completion and the drain of held notices that a
  // continuation runs. The conversation knows a repeat only after the first
  // delivery commits, so the runner also keeps each key it is delivering. A
  // key that lands while no turn runs leaves the set when it lands; a key in
  // the mailbox lands with the turn's own writes and stays for the runner's life.
  const deliveringKeys = new Set<string>()
  async function submit(input: ChatInputLike, opts?: { source: "user" | "background"; notificationKey?: string }): Promise<boolean> {
    cancelIdleCompaction()
    if (state.ended || deps.rootChatCompletion?.sealed) return false
    // Every user-source submission is one real user turn: the review's
    // memory counter. Background notifications are not the user speaking.
    if (opts?.source !== "background") moduleHosts.noteUserTurn()
    const backgroundText = opts?.source === "background" ? (typeof input === "string" ? input : input.text) : undefined
    let backgroundNotification
    if (backgroundText !== undefined) {
      const registryOwned = opts?.notificationKey !== undefined && completionWorkIds(opts.notificationKey).length > 0
      try {
        backgroundNotification = await deps.treeWriter.holdBackgroundNotification(backgroundText, opts?.notificationKey)
      } catch (err) {
        deps.onTreeFailure(err)
        return false
      }
      // A repeat of a keyed notification the conversation already committed
      // has nothing new to deliver, and wakes no turn.
      if (backgroundNotification === undefined) return true
      // Nor does a repeat of one this runner is still delivering.
      if (!registryOwned && backgroundNotification.key !== undefined && deliveringKeys.has(backgroundNotification.key)) return true
      if (!registryOwned && backgroundNotification.key !== undefined) deliveringKeys.add(backgroundNotification.key)
      // Shutdown after the durable hold leaves the accepted notification for reactivation.
      if (state.ended) return true
    }
    lastTurnEnding = undefined
    const activeTurn = turns.activeTurnLease
    if (activeTurn) {
      if (backgroundNotification) {
        mailbox.enqueueBackgroundNotification(backgroundNotification)
        return true
      }
      mailbox.enqueueNextTurn(input)
      // A person's message ends a capacity wait: the turn continues with it.
      capacity.continueNow()
      return true
    }
    // A question that waits holds the conversation (ARCH-SESSIONS-050): the
    // input waits in the mailbox, as behind a parked ask, and the turn that
    // continues the answer takes it. A person's message comes here after
    // its send opened the writer; a notice may meet an unopened one.
    if (backgroundNotification ? await deps.treeWriter.awaitsAnswer() : deps.treeWriter.holdsForQuestion()) {
      if (backgroundNotification) mailbox.enqueueBackgroundNotification(backgroundNotification)
      else mailbox.enqueueNextTurn(input)
      return true
    }

    // A message still in its cell is not in history: the turn reads it from
    // the mailbox, after the input that waits there.
    if (!backgroundNotification && typeof input !== "string" && input.dispatchIds?.length) {
      restartWithQueuedInputs([input])
      return true
    }

    const reservation = turns.reserveTurn()
    if (!reservation) {
      if (backgroundNotification) mailbox.enqueueBackgroundNotification(backgroundNotification)
      return backgroundNotification !== undefined
    }
    if (backgroundNotification) {
      // With no runner, the held notification commits before the respawn
      // reads context. With a runner parked after an interrupt, the loop's
      // own gate folds it in; with none (after a restart) the durable turn
      // end is the same gate: the committed notification lands on Resume or
      // the next message.
      const notification = backgroundNotification
      try {
        await landWhileIdle(reservation, {
          admit: (waits) => ({ result: true, landing: waits ? "hold" : "wake" }),
          commit: async () => {
            const entryId = await deps.treeWriter.commitBackgroundNotification(notification)
            // The turn this commit wakes echoes the entry without its key, so
            // the live row of a watch notice comes from the commit, under the
            // entry id that stored history projects it with.
            const row = entryId === null ? undefined : watchNoticeRow([entryId], notification.text)
            if (entryId !== null && row !== undefined) {
              session.pushSystemMessage(row.text, Date.now(), { id: entryId, watch: row.watch })
              session.flush()
            }
            return entryId
          },
          wake: () => startTurn(typeof input === "string" ? input : input.text, opts),
        })
      } catch {
        return false
      } finally { if (notification.key !== undefined) deliveringKeys.delete(notification.key) }
      return true
    }
    startTurn(typeof input === "string" ? input : input.text, opts)
    return true
  }

  const messages = createChatMessageDelivery({
    turns,
    mailbox,
    session,
    ended: () => state.ended || deps.rootChatCompletion?.sealed === true,
    wait,
    landWhileIdle,
    commitHeldMessage: (input) => deps.treeWriter.commitHeldMessage(input),
    awaitsAnswer: () => deps.treeWriter.awaitsAnswer(),
    // A parked loop's ask, which the person can still answer. A person's
    // interrupt of it ends the loop, so no parked turn outlives its ask.
    leasedQuestionWaits: () => askUser.hasPendingQuestions(),
    wake: (input) => startTurn(input.text, { source: "background" }),
  })

  function restartWithQueuedInputs(inputs: readonly ChatInputLike[]): void {
    if (state.ended || deps.rootChatCompletion?.sealed) return
    for (const input of inputs) mailbox.enqueueNextTurn(input)
    if (hasActiveTurn() || deps.treeWriter.holdsForQuestion()) return
    startQueuedInputTurn()
  }

  function requestWithContext(input: ChatInputLike, context: string): boolean {
    if (state.ended || deps.rootChatCompletion?.sealed) return false
    // Its one-shot context has no durable hold, so a question that waits
    // refuses it, parked or at rest; the person runs it again after the
    // answer (ARCH-SESSIONS-050).
    if (deps.treeWriter.holdsForQuestion()) return false
    mailbox.enqueueRequestWithContext(input, context)
    if (!hasActiveTurn()) startTurn(wakeInput(), { skipLogicalStart: true })
    return true
  }

  function resumeCommitted(options?: Parameters<ChatPorts["resumeCommitted"]>[0]): boolean {
    if (state.ended || deps.rootChatCompletion?.sealed || (wait.stalled && options?.explicit !== true)) return false
    // A person's Resume is the loop's authorizing input: a runner parked
    // after an interrupt continues on it, and a fresh runner consumes it
    // first and records the continuation. The automatic wake after a
    // settled question authorizes nothing and records nothing.
    if (options?.explicit) {
      wait.clearStall()
      mailbox.enqueueResume(options.recovery)
    }
    // A person's Resume starts its turn in the loop; the wake after a
    // settled question continues the turn with no logical start.
    if (!options?.explicit) turnStops.started()
    if (turns.turnState === "active") {
      if (!options?.explicit) mailbox.enqueueWake()
      return true
    }
    emit("agent.turn.resumed", { sessionId, data: {} })
    startTurn(wakeInput(), { skipLogicalStart: true, ...(options?.explicit ? { resumes: true as const } : { releasesHeld: true as const }) })
    return true
  }

  return {
    get invocationCompletion() { return deps.rootChatCompletion },
    get turnState() { return turns.turnState },
    onModuleRuntimesChange: (listener) => { runtimeListeners.add(listener); return () => runtimeListeners.delete(listener) },
    interruptGeneration: () => {
      cancelIdleCompaction()
      // A turn that waits for capacity runs no generation: the interrupt cuts
      // the wait, and the turn ends with the person's turn end. Both run.
      const interrupted = [capacity.cutWait("person"), generation.interruptGeneration()].includes(true)
      if (interrupted) {
        // A background wait may already have settled its last save point.
        if (wait.turnCut() === undefined) durability.begin()
        wait.cut("person")
        const { saving } = durability
        if (saving) deps.infra.sessionEventWriter.openInterruptWindow(saving)
        emit("agent.turn.interrupted", { sessionId, data: {} })
      }
      return interrupted
    },
    get turnRunning() { return wait.turnRunning() },
    get turnCut() { return wait.turnCut() },
    cutTurn: (by) => { wait.cut(by) },
    setShown: engines.setShown,
    servingChanged: engines.servingChanged,
    // The teardown abort, not a person's interrupt: an interrupted loop parks
    // in its turn slot with its in-memory history, but the runtime's planned
    // stop ends the runner, and its resume after the restart builds context
    // from the committed leaf, where the turn-end record is. The aborted run
    // still lands what it committed.
    abortRunningTurn: () => {
      cancelIdleCompaction()
      if (!wait.turnRunning()) return false
      generation.abortGeneration()
      return true
    },
    abortGeneration: () => { cancelIdleCompaction(); generation.abortGeneration() },
    enqueueInput: submit,
    deliverHeldMessage: messages.deliverHeldMessage,
    messageState: messages.messageState,
    deliverBackgroundNotification: async (notification) => {
      if (state.ended || deps.rootChatCompletion?.sealed) return false
      const accepted = background.tasks.deliverDurableSubagentNotification(notification) !== undefined
      await notifications.settle()
      return accepted
    },
    get unreadUserInput() { return mailbox.hasPendingUserMessage },
    drainQueuedUserInputs: () => mailbox.drainUserMessages(),
    recallQueuedUserInput: recalls.recall,
    restartWithQueuedInputs,
    requestWithContext,
    get moduleRuntimes() { return moduleRuntimes },
    backgroundTasks: background.tasks,
    chatModuleHosts: moduleHosts,
    resumeCommitted,
    // The Resume runs as any turn does, under the host: its first request is
    // refused until the row's time, by the account's durable availability
    // for a spent limit and by the row itself for a rate limit or an outage,
    // and the turn waits as it waited before the exit.
    awaitOwedCapacity: () => capacity.resumeWaitAhead(() => !hasActiveTurn() && resumeCommitted({ explicit: true })),
    hold: async () => {
      if (!state.ended && moduleRuntimes !== NO_MODULE_RUNTIMES) return moduleRuntimes
      const assembled = Promise.withResolvers<ModuleRuntimes>()
      runtimeListeners.add(assembled.resolve)
      return holdChatRuntime({ turns, ended: () => state.ended, holdsForQuestion: deps.treeWriter.holdsForQuestion, startMaintenanceTurn, assembled: assembled.promise })
        .finally(() => { runtimeListeners.delete(assembled.resolve) })
    },
    capabilities: async () => deps.planCapabilities((await requestOptions.prestart(engines.chat)).options),
    promptSections: async () => deps.previewPromptSections((await requestOptions.prestart(engines.chat)).options),
    requestCompact: () => {
      if (deps.rootChatCompletion?.sealed) throw new Error("The one-shot session has already completed")
      const queued = !mailbox.parked
      mailbox.enqueueCompact()
      if (!hasActiveTurn()) {
        // Behind a waiting question the request waits in the mailbox for
        // the turn that the answer continues (ARCH-SESSIONS-050).
        if (deps.treeWriter.holdsForQuestion()) return "behind_question"
        showCompactionStart()
        startTurn(wakeInput(), { skipLogicalStart: true, purpose: "maintenance" })
        return "started"
      }
      if (!queued) showCompactionStart()
      return queued ? "queued" : "started"
    },
    adoptHeldInput: questionHold.adopt,
    settle: async () => { await Promise.all([generation.settle(), turns.settle()]) },
    get pendingTurnSettlement() { return durability.pendingTurnSettlement },
    get lastTurnEnding() { return lastTurnEnding },
    awaitLogicalTurnDurability: durability.awaitDurable,
    get savingPersonInterrupt() { return wait.turnCut()?.kind === "interrupted" ? durability.saving : undefined },
    learn() {
      if (deps.rootChatCompletion?.sealed) return false
      return moduleHosts.review()
    },
    // Session end runs after turn settlement. Close managed work first, then
    // verify that every pre-transfer hold cleaned itself up before disposing
    // the transient hold authority.
    terminateBackgroundWorks: async () => {
      cancelIdleCompaction()
      await unsubscribeIdleCompaction?.()
      await workspace.close()
      runtimeListeners.clear()
      await foregroundBashHold.awaitSettlement()
      foregroundBashHold.dispose()
      await unsubscribeRoleChanges()
      await engines.close()
    },
    terminateBackgroundWork: (toolUseId) => background.tasks.terminate(toolUseId),
    releaseForegroundBash: (toolUseId) => foregroundBashHold.release(toolUseId),
    transferForegroundForReplacement: () => foregroundBashHold.transferForReplacement(),
    adoptHandedOver: workspace.adoptHandedOver,
    continueSavedWork: () => continueChatSavedWork({ background, turns, ended: () => state.ended, holdsForQuestion: deps.treeWriter.holdsForQuestion, startMaintenanceTurn }),
  }
}
