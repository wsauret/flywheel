import type { FrontendMutation, ProtocolChatAttachment, SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"
import type { AgentInputAnswer } from "../../../../src/protocol/session/question-protocol-types.js"
import type { ChatSubmissions, LocalChatSubmission, LocalRecall, QueuedRecallAnswer } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { dispatchInterrupt, resumeMutation, resumeNotice, stopMutation } from "../../../../src/protocol/client/work/session-controls.js"
import { NEW_CHAT_ENTRIES } from "./workspace/outbox.js"
import type { HoldOutcome } from "../../../../src/protocol/client/session/held-session-details.js"

type ChatInput = LocalChatSubmission["input"]

/** A refused child send leaves its draft in place and needs only the runtime's warning. */
export class DraftKeptRefusal extends Error {}

/** The input and controls a session dispatches against its open session. */
export interface SessionInput {
  /** Sends text and files. Into an open session the message is a local entry
   *  from this call until the runtime shows it back; a failed send rejects and
   *  leaves its entry in place, marked as not delivered. */
  send(text: string, attachments?: readonly ProtocolChatAttachment[]): Promise<void>
  /** Up and a message's Edit control, by the rule every client shares
   *  (`ChatSubmissions.recallLocal`): a message that did not go through
   *  comes back for the composer to edit and send again, and a message that
   *  waits for the connection stays and says why. With no chat open, that is
   *  a first message whose new chat failed. Undefined when neither applies. */
  recallLocal(entryId?: string): LocalRecall | undefined
  /** Interrupts the open session, whatever its kind: a chat turn, a
   *  workflow agent, or a child's run. It keeps everything committed, and
   *  Resume continues it (PI-INTERACTION-043, PI-INTERACTION-103, PI-INTERACTION-044,
   *  PI-AGENT-020). Workflow targets select items or agents; omitted targets act on the whole workflow. */
  interrupt(targets?: readonly string[]): Promise<void>
  /** Continues the open session with no new message, using the same optional workflow targets as Interrupt.
   *  Answers the notice of an accepted Resume that the session shows no other change for (`resumeNotice`), if any. */
  resume(targets?: readonly string[]): Promise<string | undefined>
  /** Cancels a session that answers a parent's tool call: the parent's
   *  `background.terminate` of that call. A canceled subagent or workflow is
   *  final and admits no Resume. Rejects with the runtime's reason when the
   *  runtime refuses the Cancel. */
  stop(sessionId: string): Promise<void>
  answer(toolUseId: string, answers: { readonly [question: string]: AgentInputAnswer }): Promise<void>
  /** Withdraws a question the agent asked, letting the turn continue without an
   *  answer. */
  cancelQuestion(toolUseId: string): Promise<void>
  /** Summarises the conversation so far so a long one can keep going. */
  compact(): Promise<void>
  /** Stops one background task of the session `sessionId` without
   *  interrupting its turn. The caller names the session, because a child
   *  Cancel can wait on a question while another session opens. */
  terminateBackground(sessionId: string, toolUseId: string): Promise<void>
  /** Releases a foreground bash hold so the turn continues while the command
   *  keeps running. */
  detachBash(toolUseId: string): Promise<void>
  /** Up on an empty box, after `recallLocal`, by the rule every client shares
   *  (`ChatSubmissions.recallQueued`). */
  recallQueued(): QueuedRecallAnswer
}

/** Dispatches the input and controls of one view against its open session.
 *  A refusal rejects, so the client action boundary can report it. */
export function createSessionInput(options: {
  readonly connection: RuntimeConnection
  readonly selected: () => string | undefined
  readonly row: (id: string) => SessionRow | undefined
  readonly refreshStatus: (id: string) => void
  readonly hold: (id: string) => Promise<HoldOutcome>
  readonly submissions: ChatSubmissions
}): SessionInput {
  const { connection, submissions } = options
  /** Dispatches the mutation for the open session; with none open there is
   *  nothing to act on. A refusal rejects with the runtime's words, so a tap
   *  that does nothing says why. */
  const onOpenSession = async (mutation: (sessionId: string) => OpenSessionMutation): Promise<void> => {
    const sessionId = options.selected()
    if (sessionId === undefined) return
    const result = await connection.dispatch(mutation(sessionId))
    if (!result.ok) throw new Error(result.error)
  }
  /** A refusal rejects for the action boundary to report. A message that
   *  waits for the connection is no failure, so it reports nothing. */
  const submit = async (sessionId: string, input: ChatInput): Promise<void> => {
    const row = sessionId === NEW_CHAT_ENTRIES ? undefined : options.row(sessionId)
    const outcome = await submissions.send(sessionId, input, row?.kind === "subagent" && row.runOutcome === "completed" ? true : undefined)
    if (outcome.kind === "draft_kept") throw new DraftKeptRefusal(outcome.error)
    if (outcome.kind === "failed") throw new Error(outcome.error)
  }
  /** The open session's row, or a refusal that says why the control cannot
   *  act: a tap that does nothing must say so. A child's row is unknown until
   *  its detail arrives. */
  const controlledRow = (verb: string): SessionRow => {
    const id = options.selected()
    if (id === undefined) throw new Error(`No session is open to ${verb}`)
    const row = options.row(id)
    if (!row) throw new Error(`The details have not loaded yet, so Flywheel cannot ${verb} it. Try again in a moment`)
    return row
  }
  const interruptRow = async (row: SessionRow, targets?: readonly string[]): Promise<void> => {
    const refusal = await dispatchInterrupt(connection, row, targets)
    options.refreshStatus(row.id)
    if (refusal) throw new Error(refusal.reason)
  }
  const resumeRow = async (row: SessionRow, targets?: readonly string[]): Promise<string | undefined> => {
    const result = await connection.dispatch(resumeMutation(row, targets))
    if (!result.ok) throw new Error(result.error)
    void options.hold(row.id)
    return resumeNotice(result)
  }
  return {
    async send(text, attachments) {
      const trimmed = text.trim()
      const files = attachments !== undefined && attachments.length > 0 ? attachments : undefined
      if (trimmed.length === 0 && files === undefined) return
      const input: ChatInput = files === undefined ? { text: trimmed } : { text: trimmed, attachments: files }
      // The entry shows in this call, before any wait. With no chat open it
      // is the first message of a new chat, which the send moves the pane to.
      return submit(options.selected() ?? NEW_CHAT_ENTRIES, input)
    },
    recallLocal(entryId) {
      return submissions.recallLocal(options.selected() ?? NEW_CHAT_ENTRIES, entryId) ?? undefined
    },
    recallQueued() {
      const sessionId = options.selected()
      if (sessionId === undefined) return { kind: "history" }
      return submissions.recallQueued(sessionId, () => connection.query({ type: "recallQueuedMessage", sessionId }))
    },
    // Each control is async, so a refusal reaches its caller as a rejection.
    async interrupt(targets) { await interruptRow(controlledRow("interrupt"), targets) },
    async resume(targets) { return resumeRow(controlledRow("resume"), targets) },
    async stop(target) {
      const mutation = stopMutation(options.row(target))
      if (!mutation) throw new Error("This child cannot be canceled.")
      const result = await connection.dispatch(mutation)
      options.refreshStatus(target)
      if (!result.ok) throw new Error(`This child cannot be canceled: ${result.error}`)
    },
    answer: (toolUseId, answers) => onOpenSession((sessionId) => ({ type: "question.answer", sessionId, toolUseId, answers })),
    cancelQuestion: (toolUseId) => onOpenSession((sessionId) => ({ type: "question.cancel", sessionId, toolUseId })),
    compact: () => onOpenSession((sessionId) => ({ type: "chat.compact", sessionId })),
    async terminateBackground(sessionId, toolUseId) {
      const result = await connection.dispatch({ type: "background.terminate", sessionId, toolUseId })
      if (!result.ok) throw new Error(result.error)
    },
    detachBash: (toolUseId) => onOpenSession((sessionId) => ({ type: "bash.detach", sessionId, toolUseId })),
  }
}

/** The controls that act on the open session and answer only accepted or refused. */
type OpenSessionMutation = Extract<FrontendMutation, { type: "question.answer" | "question.cancel" | "chat.compact" | "bash.detach" }>
