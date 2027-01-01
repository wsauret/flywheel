import { emitToolExecutionOutput, emitBackgroundCommandRecorded, emitToolExecutionOutputRecorded } from "../../agent-runtime/runner/emit.js"
import type { createEmit } from "../../../infra/substrate/events/event-bus.js"
import type { RuntimeEvent } from "../../../infra/substrate/runtime-facts/runtime-event-types.js"
import { createBackgroundExecutionOwner } from "../../agent-runtime/background-execution/background-execution-owner.js"
import { notifyLiveWorkChanged } from "../../session/control/live-session-control.js"
import { isBackgroundScript } from "../../session/control/background-work/background-scripts.js"
import { createBackgroundWorkRegistry } from "../../session/control/background-work/background-work.js"
import type { NoticedEnd } from "../../session/control/background-work/background-work-types.js"
import type { ConversationTreeWriterController } from "../tree-writer.js"
import type { HeldBackgroundNotification } from "../../session/conversation/queued-background-notifications.js"
import { watchNoticeRow } from "../../../infra/substrate/events/watch-notices.js"
import type { OutputSession } from "../../session-store/output-session.js"
import type { ChatSessionDeps } from "../types.js"
import type { ChatTurnMailbox } from "../turn-mailbox.js"
import type { ChatTurnSlot } from "../turn-slot.js"

/** Commit an idle notification before the next turn reads history. The turn
 *  echoes the entry without its key, so only the commit can show a watch row
 *  with the same id as the stored transcript. A failed commit rejects. */
export async function commitIdleNotification(
  tree: Pick<ConversationTreeWriterController, "commitBackgroundNotification">,
  session: Pick<OutputSession, "pushSystemMessage" | "flush">,
  notification: HeldBackgroundNotification,
): Promise<string | null> {
  const entryId = await tree.commitBackgroundNotification(notification)
  if (entryId === null) return null
  const row = watchNoticeRow([entryId], notification.text)
  if (row) {
    session.pushSystemMessage(row.text, Date.now(), { id: entryId, watch: row.watch })
    session.flush()
  }
  return entryId
}

/** Holds a Chat completion before mailbox admission and acknowledges only its
 * keyed commit. A closing Chat keeps the hold without taking more input. */
function createChatNotificationDelivery(options: {
  conversation: Pick<ConversationTreeWriterController, "holdBackgroundNotification" | "waitForBackgroundNotification">
  admitsInput: () => boolean
  submit: (notification: HeldBackgroundNotification) => Promise<boolean>
  awaitDurableFacts: () => Promise<void>
}) {
  let admission = Promise.resolve()
  return {
    enqueue(text: string, key?: string, _runtimeNotice?: boolean, end?: NoticedEnd): Promise<void> {
      let held: HeldBackgroundNotification | undefined
      const admitted = admission.catch(() => {}).then(async () => {
        // The record that the work runs is stored first, so it never replaces the record of its end.
        if (end) await options.awaitDurableFacts()
        held = await options.conversation.holdBackgroundNotification(text, key, end)
        end?.recorded()
        if (held && options.admitsInput() && !await options.submit(held)) throw new Error("Background notification was not admitted to Chat")
      })
      admission = admitted
      return admitted.then(async () => {
        if (held?.key !== undefined) await options.conversation.waitForBackgroundNotification(held.key)
      })
    },
    settle: () => admission,
  }
}

/** A chat's background work: subagent and workflow dispatches and
 *  backgrounded commands. It is session-scoped: it survives runner respawns
 *  and turn interrupts, so the session owns it, not the runner. The owner is
 *  its only blanket kill switch; it closes once, at session end, where an
 *  executor that heard a planned replacement's handoff hands its running
 *  commands to the next build instead. Every completion reaches the chat
 *  through `deliver`, as a background notification under its key. */
export function createChatBackground(input: {
  readonly deps: ChatSessionDeps
  readonly emit: ReturnType<typeof createEmit>
  readonly mailbox: Pick<ChatTurnMailbox, "hasPending">
  readonly awaitDurableFacts: () => Promise<void>
  readonly admitsInput: () => boolean
  readonly deliver: (text: string, notificationKey: string | undefined) => Promise<boolean>
  readonly holdsWatchEvents: () => boolean
}) {
  const { deps, emit, mailbox } = input
  const { sessionId } = deps
  // Background render events bypass the per-turn isLiveTurn gate: a subagent
  // outliving its dispatching turn must still paint its terminal state.
  const onBackgroundEvent = (event: RuntimeEvent): void => { emit(event.type, { sessionId, data: event.data }) }
  const notifications = createChatNotificationDelivery({
    conversation: deps.treeWriter, admitsInput: input.admitsInput,
    submit: (held) => input.deliver(held.text, held.key),
    awaitDurableFacts: input.awaitDurableFacts,
  })
  const background = createBackgroundExecutionOwner(createBackgroundWorkRegistry({
    kind: "chat",
    pendingInput: () => mailbox.hasPending || deps.rootChatCompletion?.hasPendingInput === true,
    enqueueNotification: notifications.enqueue,
    settleNotificationAdmission: notifications.settle,
    onChange: (commands) => deps.updateEntry({ activeBackgroundCommands: commands }),
    onAwaitedWorkChanged: (work) => deps.updateEntry({ awaitedWork: work }),
    onExecutionOutput: (toolUseId, output, identity) => {
      emitToolExecutionOutput(onBackgroundEvent, toolUseId, output, identity)
    },
    onExecutionOutputRecorded: (toolUseId, output, identity, edits) => {
      emitToolExecutionOutputRecorded(onBackgroundEvent, toolUseId, output, identity, edits)
      return input.awaitDurableFacts()
    },
    onCommandRecorded: (record) => {
      emitBackgroundCommandRecorded(onBackgroundEvent, record)
      // A script start or end has no status patch to wake settlement of an interrupted chat.
      if (isBackgroundScript(record.processId)) notifyLiveWorkChanged(deps.infra.eventStore, `session:${sessionId}`)
    },
    holdsWatchEvents: input.holdsWatchEvents,
  }), deps.commandHandover ? {
    authority: deps.commandHandover, sessionId, conversationId: deps.conversationId, holder: "conversation",
    // A completion found at adoption reaches the chat as any completion does.
    deliver: async (completion) => { await input.deliver(completion.text, completion.key) },
  } : undefined, {
    // The chat's own turns, the only agent purpose `interactive-chat`, run
    // this owner's commands. Its learning review shares the owner but runs
    // no shell command.
    processorExempt: true,
    records: { reader: deps.infra.projectionReader, sessionId },
  })
  return { background, notifications, onBackgroundEvent }
}

/** Gives the adopted scripts a loop (`ChatRunner.continueSavedWork`). */
export async function continueChatSavedWork(input: {
  readonly background: ReturnType<typeof createChatBackground>["background"]
  readonly turns: Pick<ChatTurnSlot, "activeTurnLease" | "settle">
  readonly ended: () => boolean
  readonly holdsForQuestion: () => boolean
  /** Starts a turn that only assembles the runtime and then parks. */
  readonly startMaintenanceTurn: () => void
}): Promise<void> {
  const { background, turns } = input
  await background.adoptHandedOver()
  const lent = background.savedWorkLent()
  if (lent === undefined || input.ended()) return
  if (turns.activeTurnLease === null) {
    if (input.holdsForQuestion()) return
    input.startMaintenanceTurn()
  }
  const lease = turns.activeTurnLease
  await Promise.race([lent, turns.settle()])
  if (input.ended() || lease?.withdrawn) return
  await background.abandonSavedWork("its session could not prepare its tools")
}

/** Waits for the chat's module runtimes (`ChatPorts.hold`). An active turn is
 *  assembling them already. Otherwise a maintenance turn assembles them,
 *  consumes the hold, and parks on background work. Rejects when the turn
 *  ends without them, as when the model route is refused. */
export async function holdChatRuntime<Runtimes>(input: {
  readonly turns: Pick<ChatTurnSlot, "activeTurnLease" | "settle">
  readonly ended: () => boolean
  readonly holdsForQuestion: () => boolean
  readonly startMaintenanceTurn: () => void
  readonly assembled: Promise<Runtimes>
}): Promise<Runtimes> {
  const { turns } = input
  if (input.ended()) throw new Error("The runner has ended")
  if (turns.activeTurnLease === null) {
    // A maintenance turn would extend the conversation past a question
    // that waits for the person (ARCH-SESSIONS-050).
    if (input.holdsForQuestion()) throw new Error("The session waits for the person to answer its question")
    input.startMaintenanceTurn()
  }
  const endedUnassembled = async (): Promise<never> => {
    while (turns.activeTurnLease !== null) await turns.settle()
    throw new Error("The session could not prepare its tools")
  }
  return Promise.race([input.assembled, endedUnassembled()])
}
