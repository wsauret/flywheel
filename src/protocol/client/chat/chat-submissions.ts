import type { ChatInput, ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import type { AttachedRuntimeClient, FrontendOutputBlock } from "../../runtime/app-service-types.js"
import { lostWithLane } from "../runtime/connection-failures.js"
import type { TranscriptChange } from "./transcript/transcript-store.js"
import { returnedInputSubmissionId } from "../../transcript/composer-returns.js"

/** Where one message is on its way to the runtime. `waiting` is a message
 *  whose connection ended before the runtime answered, or that the person
 *  sent while the connection was down. It goes out again by itself, with
 *  the same identity, when the next connection opens, and the runtime
 *  records it once (ARCH-SESSIONS-030). A client shows it queued, as it shows
 *  `sending`. `accepted` keeps the session's block count this client knew
 *  when the runtime took it, which a later window compares with its first
 *  block; undefined when the client knew no count. A `failed` message is one
 *  the runtime refused, with its words. An `unconfirmed` message is one
 *  whose answer a fault other than the connection's end lost: it may have
 *  arrived, and this client cannot say. Both stay until the person recalls
 *  them for editing. */
type ChatSubmissionDelivery =
  | { readonly kind: "sending" }
  | { readonly kind: "waiting" }
  | { readonly kind: "accepted"; readonly position: number | undefined }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "unconfirmed" }

/** What a send answers when an unknown fault lost its answer, in place of
 *  the transport's own words, which name no cause a person can act on. */
const UNCONFIRMED_SEND = "Flywheel did not confirm that the message arrived. Edit it to send it again."

/** What a command with no words of its own answers when its connection
 *  ended first. It shows no entry, so nothing sends it again. */
const UNCONFIRMED_COMMAND = "Flywheel did not confirm that the command arrived. Run it again if it does not start."

/** What Up says about a message on its way: one still being sent, or one
 *  that waits for the connection. Until the runtime answers, the message
 *  may already be recorded, so it cannot come back for editing, and Up
 *  says so instead of reaching the runtime's queued recall or history. A
 *  client shows both as queued and offers no Edit control for either. */
const WAITING_RECALL = "Flywheel is still sending this message, so you cannot edit it now. If the connection is down, Flywheel sends it when the connection returns."

/** What Up says about a queued message that the agent has read, or that the
 *  runtime no longer holds for recall. */
const TAKEN_RECALL = "The agent already has this message, so it cannot be recalled."

/** How long after the agent reads a queued message the first Up still means
 *  that message, because the person can press it before they see the change. */
const JUST_READ_MS = 2_000

function undelivered(delivery: ChatSubmissionDelivery): boolean {
  return delivery.kind === "failed" || delivery.kind === "unconfirmed"
}

/** Whether a message is on its way: sent with no answer yet, or waiting to
 *  be sent again. */
function onItsWay(delivery: ChatSubmissionDelivery): boolean {
  return delivery.kind === "sending" || delivery.kind === "waiting"
}

/** What every client says beside a message that is not delivered: the
 *  runtime's refusal, or that the message is not confirmed. Each client adds
 *  its own way to edit the message. Undefined while it is on its way. */
export function undeliveredNotice(delivery: ChatSubmissionDelivery): string | undefined {
  if (delivery.kind === "failed") return `Not delivered: ${delivery.error}`
  return delivery.kind === "unconfirmed" ? "Not confirmed" : undefined
}

/** One message a person sent that the runtime has not yet shown back. A client
 *  renders it as a queued user message, marked as not delivered when its
 *  delivery failed. */
export interface LocalChatSubmission {
  /** Set only by a completed subagent's composer, never inferred on retry. */
  readonly newAssignment?: true
  readonly id: string
  readonly input: ChatInput
  readonly timestamp: number
  readonly delivery: ChatSubmissionDelivery
  /** Set once the runtime's output carries the message before the window
   *  shows it: whether the runtime holds it queued for a later turn. A client
   *  shows the message as the runtime does, and the entry stays, with its
   *  resend state, until the window adopts the runtime's row. */
  readonly carried?: { readonly pending: boolean }
}

/** The runtime's answer to one `session.send`. `confirmedSubmissionIds` is
 *  its receipt for a message it already shows, or holds from an earlier
 *  copy. `inTranscript` says that a session transcript shows those
 *  messages or their returned notices, now or when its reader takes them. */
export type ChatSubmissionResult = { readonly ok: true; readonly confirmedSubmissionIds?: readonly string[]; readonly inTranscript?: boolean } | { readonly ok: false; readonly error: string; readonly kind?: "stale" | "handing_off" }

/** What one send means for the person. A waiting message stays queued until
 * connection returns. With `draft_kept`, the caller keeps its draft and shows
 * the warning without a failed-delivery row. */
type ChatSendOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "waiting" }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "draft_kept"; readonly error: string }

/** What Up or a message's Edit control finds among a session's own entries:
 *  a message that did not go through, back for editing with no identity, so
 *  that its resubmission gets a new one; or a message on its way, which
 *  stays, with the words that say why. */
export type LocalRecall =
  | { readonly kind: "input"; readonly input: ChatInput }
  | { readonly kind: "waiting"; readonly notice: string }

/** What Up does about a session's queued messages (PI-INTERACTION-227).
 *  `input` returns to the prompt, and its row is already hidden. `kept`
 *  leaves the prompt as it is and opens no history: `notice` says why, or is
 *  absent when another recall runs or a failure was reported. Only `history`
 *  opens prompt history. */
export type QueuedRecall =
  | { readonly kind: "input"; readonly input: ChatInput }
  | QueuedKept

type QueuedKept =
  | { readonly kind: "kept"; readonly notice?: string }
  | { readonly kind: "history" }

/** A recall answers at once unless it has to ask the runtime. */
export type QueuedRecallAnswer = QueuedKept | Promise<QueuedRecall>

/** A message the runtime has not answered, as a client hands it to the
 *  client that replaces it: a reloaded page or a restarted terminal shows it
 *  queued again and sends it on its first connection. This is the shape
 *  each client stores as it is, so the input keeps only what a person
 *  typed and the identity it goes out under. */
export interface UnsentChatSubmission {
  readonly newAssignment?: true
  readonly sessionId: string
  readonly id: string
  readonly input: Pick<ChatInput, "text" | "attachments" | "invocation"> & { readonly submissionIds: readonly string[] }
  readonly timestamp: number
}

/** The client state a submission was sent and settled in, for diagnostics. */
export interface ChatSubmissionContext {
  readonly health: string
  readonly foregroundId: string | undefined
}

/** One metadata-only account of a failed, slow, or unfinished submission. It
 *  never carries the message text, the attachment bytes, or the error words. */
interface ChatSubmissionFeedback {
  readonly sessionId: string
  readonly payload: {
    readonly submissionId: string
    readonly outcome: "adopted" | "withdrawn" | "failed" | "incomplete"
    readonly failed: boolean
    readonly slow: boolean
    readonly durationMs: number
    readonly dispatchMs: number | null
    readonly adoptedMs: number | null
    /** What retired the message: the transcript change that carried it, or
     *  the runtime's receipt for a session with no transcript. */
    readonly adoptedBy: ChatAdoption | "receipt" | null
    readonly withdrawnMs: number | null
    readonly firstFrameMs: number | null
    readonly maxFrameGapMs: number
    readonly resends: number
    readonly textBytes: number
    readonly attachmentCount: number
    readonly submittedContext: ChatSubmissionContext | null
    readonly settledContext: ChatSubmissionContext | null
  }
}

/** The resident transcript window a client holds after a change: the
 *  absolute index of its first block, or null while nothing is resident. */
export interface ChatSubmissionWindow {
  readonly startBlockIndex: number | null
}

export interface ChatSubmissionsDeps {
  /** A message's first send, through the client's own admission. */
  readonly dispatch: (sessionId: string, input: ChatInput, newAssignment?: true) => Promise<ChatSubmissionResult>
  /** Sends a waiting message again straight to the runtime, with no
   *  client-side admission: its first send passed that admission, and a
   *  refusal now could fail a message the runtime already recorded. Without
   *  it, `dispatch` sends it again. */
  readonly resend?: (sessionId: string, input: ChatInput, newAssignment?: true) => Promise<ChatSubmissionResult>
  /** Each new lane sends the waiting messages again. */
  readonly lanes: Pick<AttachedRuntimeClient, "onLane">
  /** The messages a predecessor client handed over unanswered. They show
   *  queued at once and go out on the first lane. */
  readonly unsent?: readonly UnsentChatSubmission[]
  readonly now?: () => number
  /** The session's block count as this client knows it now, or undefined
   *  when it reads no transcript of that session. */
  readonly position?: (sessionId: string) => number | undefined
  /** The session's resident transcript window, or undefined while this client
   *  holds none. `hasNewer` says that the window ends before the live end, so
   *  it cannot show whether a message is queued. */
  readonly transcript?: (sessionId: string) => { readonly blocks: readonly FrontendOutputBlock[]; readonly hasNewer: boolean } | undefined
  readonly context?: () => ChatSubmissionContext
  /** Receives one account per abnormal submission. Without it, no timing is kept. */
  readonly feedback?: (feedback: ChatSubmissionFeedback) => void
}

export interface ChatSubmissions {
  /** True while this window owns an input that is not consumed, recalled, or returned. */
  ownsSubmission(id: string): boolean
  /** Retires sender ownership after its composer-return claim settles. */
  settleReturned(submissionIds: readonly string[]): void
  /** Shows the input as a local entry at once, then dispatches it, or, while
   *  earlier messages to the session wait for the connection, queues it
   *  behind them. A failure stays on the entry, unless its awaited receipt
   *  says `draft_kept`. An invocation with no visible words gets no entry. */
  send(sessionId: string, input: ChatInput, newAssignment?: true): Promise<ChatSendOutcome>
  /** Moves every entry of `from` to the end of `to`. A client that shows
   *  messages for a destination with no session yet, such as a new chat the
   *  runtime still creates, moves them to the session once it exists. */
  move(from: string, to: string): void
  /** Retires entries across owners whose identities these runtime blocks carry,
   *  and entries in `sessionId` that `window` proves the runtime showed before it: the runtime took
   *  them, and the window starts past the block count known then. A client
   *  that comes back to a session reads only its tail, so without this rule a
   *  message the runtime took while the person was away stays queued for good.
   *  Blocks `carried` past the window retire nothing: they only mark their
   *  entries `carried`, because the window does not show those rows yet. */
  observe(sessionId: string, blocks: readonly FrontendOutputBlock[], window: ChatSubmissionWindow, via: ChatAdoption): void
  /** Called once per client frame while feedback is kept. Idle frames do no work. */
  frame(): void
  /** Reports unfinished submissions once and releases listeners. */
  dispose(): void
  /** Up and the Edit control, for every client. Takes the entry `entryId`
   *  names, or else the newest entry the runtime refused or did not confirm,
   *  out of the transcript and answers its input. When the named entry, or
   *  with none named any entry, is on its way, answers why it stays. Null
   *  when neither applies, and the client then calls `recallQueued`. */
  recallLocal(sessionId: string, entryId?: string): LocalRecall | null
  /** Up on an empty prompt, after `recallLocal`. Runs `query`, the runtime's
   *  recall, only while a message of the person shows as queued or the client
   *  cannot see whether one is. A withdrawn message joins `recalled` and
   *  leaves the local entries before the answer resolves. Rejects with the
   *  query's error, which leaves the message queued. */
  recallQueued(sessionId: string, query: () => Promise<ChatInputLike | null>): QueuedRecallAnswer
  /** The keys of recalled messages whose queued rows the transcript can still
   *  hold, for `shownQueuedRows`. The set is replaced on every change. */
  recalled(): ReadonlySet<string>
  /** The session's entries, oldest first. The array is replaced on every
   *  change and never mutated, so a client can compare it by identity. */
  pending(sessionId: string | undefined): readonly LocalChatSubmission[]
  /** Calls `listener` after every change to a session's entries or recalled
   *  messages, with the id of that session. A move names both sessions. */
  subscribe(listener: (sessionId: string) => void): () => void
  /** The messages on their way or waiting, oldest first in each session,
   *  for the client that replaces this one. */
  unsent(): readonly UnsentChatSubmission[]
}

interface SubmissionTiming {
  sessionId: string
  readonly startedAt: number
  readonly textBytes: number
  readonly attachmentCount: number
  readonly submittedContext: ChatSubmissionContext | undefined
  dispatchMs?: number
  adoptedMs?: number
  adoptedBy?: ChatAdoption | "receipt"
  withdrawnMs?: number
  firstFrameMs?: number
  failed: boolean
  resends: number
  lastFrameAt: number
  maxFrameGapMs: number
}

const NONE: readonly LocalChatSubmission[] = Object.freeze([])
const SENDING: ChatSubmissionDelivery = Object.freeze({ kind: "sending" })
const WAITING: ChatSubmissionDelivery = Object.freeze({ kind: "waiting" })
const SENT: ChatSendOutcome = Object.freeze({ kind: "sent" })
const WAITS: ChatSendOutcome = Object.freeze({ kind: "waiting" })
const NONE_BLOCKS: readonly FrontendOutputBlock[] = Object.freeze([])
const SLOW_MS = 1_000

type MessageRow = Extract<FrontendOutputBlock, { readonly kind: "userMessage" }>

/** What names a message row: its submissions, or its own id when its sender,
 *  such as a client that keeps no local entries, named none. */
function rowKeys(row: Pick<MessageRow, "id" | "submissionIds">): readonly string[] {
  return row.submissionIds?.length ? row.submissionIds : [row.id]
}

/** The queued rows a client shows: all but the recalled ones, which the
 *  runtime's transcript can hold for a moment after their text is back in the
 *  prompt (PI-INTERACTION-227). */
export function shownQueuedRows<Row extends Pick<MessageRow, "id" | "submissionIds">>(rows: readonly Row[], recalled: ReadonlySet<string>): readonly Row[] {
  return recalled.size === 0 ? rows : rows.filter((row) => !rowKeys(row).some((key) => recalled.has(key)))
}

/** Which transcript change delivered blocks, for delivery diagnostics. */
export type ChatAdoption = "deltas" | "carried" | `window.${Extract<TranscriptChange, { readonly kind: "window" }>["reason"]}`

/** The blocks one transcript change delivered. A pure text append only grew a
 *  block that an earlier change already delivered. Carried messages count:
 *  the runtime's output holds them, though the window does not show them yet,
 *  so they acknowledge their entries rather than retire them. */
export function adoptedBlocks(change: TranscriptChange): readonly FrontendOutputBlock[] {
  if (change.kind === "window") return change.adopted
  if (change.kind === "carried") return change.blocks
  if (change.kind !== "deltas") return NONE_BLOCKS
  return change.replaced.filter((replacement) => replacement.appendedText.length === 0).map((replacement) => replacement.next)
}

/** How `change` delivered its blocks; undefined for a change that delivers none. */
export function adoptionOf(change: TranscriptChange): ChatAdoption | undefined {
  if (change.kind === "window") return `window.${change.reason}`
  return change.kind === "deltas" || change.kind === "carried" ? change.kind : undefined
}

/** Owns unconfirmed client input for every client. Adopted runtime output
 *  confirms delivery to this transcript; a receipt confirms delivery to a
 *  workflow's agent views, since a workflow has no transcript. Matching uses submission identities, never
 *  equal text. Frame timing describes client frames, not whether a row is
 *  inside the viewport.
 *
 *  It is also the outbox of messages lost with the connection. A message
 *  whose lane ended waits, and each new lane sends the waiting messages of
 *  each session again, one at a time, in the order the person sent them. The
 *  runtime keys a person's message by its submission identity, so a message
 *  it recorded before the lane ended answers a receipt and is not recorded
 *  twice (ARCH-SESSIONS-030). */
export function createChatSubmissions(deps: ChatSubmissionsDeps): ChatSubmissions {
  const sessions = new Map<string, readonly LocalChatSubmission[]>()
  // Queued output replaces the optimistic row before the model consumes it.
  const sent = new Set<string>()
  const listeners = new Set<(sessionId: string) => void>()
  const timings = new Map<string, SubmissionTiming>()
  const now = deps.now ?? (() => performance.now())
  const encoder = new TextEncoder()
  const resend = deps.resend ?? deps.dispatch
  /** Entries a send already went out for, which go out again without
   *  client-side admission. An entry leaves it when it leaves the client. */
  const attempted = new Set<string>()
  /** Sessions whose waiting entries go out now, one at a time. */
  const flushing = new Set<string>()
  let lane = 0
  /** The person's messages shown as queued, by row key, with their session. */
  let queued = new Map<string, string>()
  /** The recalled messages, by row key, with their session. */
  let withdrawn = new Map<string, string>()
  let recalled: ReadonlySet<string> = new Set()
  /** When the agent last read a message shown as queued, by session. */
  const readAt = new Map<string, number>()
  /** Sessions whose recall waits for the runtime. */
  const recalling = new Set<string>()

  for (const { sessionId, ...handed } of deps.unsent ?? []) {
    sent.add(handed.id)
    queued.set(handed.id, sessionId)
    attempted.add(handed.id)
    sessions.set(sessionId, [...(sessions.get(sessionId) ?? NONE), { ...handed, delivery: WAITING }])
  }

  function notify(sessionId: string): void {
    for (const listener of listeners) listener(sessionId)
  }

  function write(sessionId: string, entries: readonly LocalChatSubmission[]): void {
    if (entries.length > 0) sessions.set(sessionId, entries)
    else sessions.delete(sessionId)
    notify(sessionId)
  }

  function remove(sessionId: string, ids: ReadonlySet<string>): void {
    const entries = sessions.get(sessionId)
    if (!entries?.some((entry) => ids.has(entry.id))) return
    for (const entry of entries) if (ids.has(entry.id)) attempted.delete(entry.id)
    write(sessionId, entries.filter((entry) => !ids.has(entry.id)))
  }

  function report(id: string, timing: SubmissionTiming, incomplete = false): void {
    timings.delete(id)
    const failed = timing.failed || incomplete
    const slow = Math.max(timing.dispatchMs ?? 0, timing.adoptedMs ?? 0, timing.firstFrameMs ?? 0, timing.maxFrameGapMs) >= SLOW_MS
    if (!failed && !slow && timing.resends === 0) return
    deps.feedback?.({
      sessionId: timing.sessionId,
      payload: {
        submissionId: id,
        outcome: incomplete ? "incomplete" : timing.adoptedMs !== undefined ? "adopted" : timing.withdrawnMs !== undefined ? "withdrawn" : "failed",
        failed, slow,
        durationMs: now() - timing.startedAt,
        dispatchMs: timing.dispatchMs ?? null,
        adoptedMs: timing.adoptedMs ?? null,
        adoptedBy: timing.adoptedBy ?? null,
        withdrawnMs: timing.withdrawnMs ?? null,
        firstFrameMs: timing.firstFrameMs ?? null,
        maxFrameGapMs: timing.maxFrameGapMs,
        resends: timing.resends,
        textBytes: timing.textBytes,
        attachmentCount: timing.attachmentCount,
        submittedContext: timing.submittedContext ?? null,
        settledContext: deps.context?.() ?? null,
      },
    })
  }

  /** The entry `id` names and the session it is in now. */
  function find(id: string): { readonly owner: string; readonly entry: LocalChatSubmission } | undefined {
    for (const [owner, entries] of sessions) {
      const entry = entries.find((candidate) => candidate.id === id)
      if (entry !== undefined) return { owner, entry }
    }
    return undefined
  }

  /** The part of `keys` whose row or local entry this client still holds, so
   *  a key goes with its row or its session. */
  function resident(keys: ReadonlyMap<string, string>): Map<string, string> {
    const rows = new Set<string>()
    for (const sessionId of new Set(keys.values())) {
      for (const block of deps.transcript?.(sessionId)?.blocks ?? NONE_BLOCKS) if (block.kind === "userMessage") for (const key of rowKeys(block)) rows.add(key)
    }
    return new Map([...keys].filter(([key]) => rows.has(key) || find(key) !== undefined))
  }

  /** Follows one message row of the person from queued to read. */
  function follow(sessionId: string, row: MessageRow): void {
    const keys = rowKeys(row)
    if (!row.pending) {
      for (const key of keys) if (queued.delete(key)) readAt.set(sessionId, now())
      return
    }
    const arrived = keys.filter((key) => !queued.has(key) && !recalled.has(key))
    if (arrived.length === 0) return
    queued = resident(queued)
    for (const key of arrived) queued.set(key, sessionId)
  }

  /** The person's queued rows that the resident window shows, oldest first. */
  function queuedRows(sessionId: string): readonly MessageRow[] {
    const rows = (deps.transcript?.(sessionId)?.blocks ?? NONE_BLOCKS).flatMap((block) => block.kind === "userMessage" && block.pending && block.from === undefined ? [block] : [])
    return shownQueuedRows(rows, recalled)
  }

  /** Why a message shown as queued stays when the runtime holds none to
   *  recall; undefined when none shows as queued. */
  function queuedNotice(sessionId: string): string | undefined {
    const entries = sessions.get(sessionId) ?? NONE
    if (queuedRows(sessionId).length > 0 || entries.some(({ delivery, carried }) => delivery.kind === "accepted" && carried?.pending !== false)) return TAKEN_RECALL
    return entries.some(({ delivery }) => onItsWay(delivery)) ? WAITING_RECALL : undefined
  }

  /** Takes a message the runtime withdrew out of everything this client
   *  shows. The runtime withdraws the latest message, so an input that names
   *  no submission is the latest row that names none. */
  function withdraw(sessionId: string, input: ChatInput): void {
    const unnamed = input.submissionIds?.length ? undefined : queuedRows(sessionId).findLast((row) => !row.submissionIds?.length)
    const keys = unnamed === undefined ? input.submissionIds ?? [] : rowKeys(unnamed)
    if (keys.length === 0) return
    withdrawn = resident(withdrawn)
    for (const key of keys) {
      withdrawn.set(key, sessionId)
      queued.delete(key)
      sent.delete(key)
    }
    recalled = new Set(withdrawn.keys())
    settle(sessionId, keys, "withdrawn")
    remove(sessionId, new Set(keys))
    notify(sessionId)
  }

  /** Records the delivery of entry `id` wherever it now is. An entry that
   *  adoption or a recall already retired stays retired, and a moved entry
   *  settles where it now is. */
  function deliver(id: string, delivery: (owner: string) => ChatSubmissionDelivery): void {
    const found = find(id)
    if (found === undefined) return
    const next = delivery(found.owner)
    // A refusal outranks output that carried the message, such as a row the
    // runtime showed before it failed to save it: the entry is editable again.
    const { carried: _carried, ...uncarried } = found.entry
    const updated = undelivered(next) ? { ...uncarried, delivery: next } : { ...found.entry, delivery: next }
    const entries = sessions.get(found.owner) ?? NONE
    write(found.owner, entries.map((candidate) => (candidate === found.entry ? updated : candidate)))
  }

  /** Marks the entries whose identities carried runtime rows hold, wherever
   *  they now are, with how the runtime shows each row. */
  function acknowledge(blocks: readonly FrontendOutputBlock[]): void {
    const shown = new Map<string, boolean>()
    for (const block of blocks) if (block.kind === "userMessage") for (const id of block.submissionIds ?? []) shown.set(id, block.pending)
    if (shown.size === 0) return
    for (const [owner, entries] of sessions) {
      settle(owner, shown.keys(), "carried")
      const marks = (entry: LocalChatSubmission): boolean => shown.has(entry.id) && !undelivered(entry.delivery) && entry.carried?.pending !== shown.get(entry.id)
      if (!entries.some(marks)) continue
      write(owner, entries.map((entry) => marks(entry) ? { ...entry, carried: { pending: shown.get(entry.id) === true } } : entry))
    }
  }

  /** Marks each tracked identity of `sessionId` as withdrawn, or as adopted
   *  `via` one way, once. */
  function settle(sessionId: string, ids: Iterable<string>, via: ChatAdoption | "receipt" | "withdrawn"): void {
    const at = now()
    for (const id of ids) {
      const timing = timings.get(id)
      if (timing?.sessionId !== sessionId) continue
      if (via === "withdrawn") timing.withdrawnMs ??= at - timing.startedAt
      else if (timing.adoptedMs === undefined) {
        timing.adoptedMs = at - timing.startedAt
        timing.adoptedBy = via
      }
    }
  }

  function confirm(ids: ReadonlySet<string>, via: ChatAdoption | "receipt"): void {
    for (const owner of sessions.keys()) {
      settle(owner, ids, via)
      remove(owner, ids)
    }
  }

  /** Whether a new message to `sessionId` must wait behind earlier ones that
   *  wait for the connection, so that the session receives them in order. */
  function behindWaiting(sessionId: string): boolean {
    return flushing.has(sessionId) || (sessions.get(sessionId)?.some((entry) => entry.delivery.kind === "waiting") ?? false)
  }

  /** Sends entry `id` once and records what its send answered. A send whose
   *  lane ended leaves the entry waiting. When a newer lane opened while the
   *  send ran, no lane is left to send it again, so it goes out at once. */
  async function sendEntry(sessionId: string, { id, input, newAssignment }: LocalChatSubmission, sentAt: number | undefined, draftHeld: boolean): Promise<ChatSendOutcome> {
    const timing = timings.get(id)
    if (attempted.has(id) && timing) timing.resends += 1
    const via = attempted.has(id) ? resend : deps.dispatch
    attempted.add(id)
    const sentOnLane = lane
    let result: ChatSubmissionResult
    try {
      result = await via(sessionId, input, newAssignment)
    } catch (error) {
      if (timing) timing.dispatchMs ??= now() - timing.startedAt
      if (lostWithLane(error)) {
        deliver(id, () => WAITING)
        const at = find(id)
        if (at !== undefined && lane !== sentOnLane) flush(at.owner)
        return WAITS
      }
      if (timing) timing.failed = true
      deliver(id, () => ({ kind: "unconfirmed" }))
      return { kind: "failed", error: UNCONFIRMED_SEND }
    }
    if (timing) {
      timing.dispatchMs ??= now() - timing.startedAt
      timing.failed = !result.ok && !(result.kind === "handing_off" && draftHeld)
    }
    // A queued replay has no awaiting composer receipt. Its local entry is
    // the only editable copy, so a replay refusal must keep that entry.
    if (!result.ok && result.kind === "handing_off" && draftHeld) {
      const owner = find(id)?.owner
      sent.delete(id)
      if (owner !== undefined) {
        settle(owner, [id], "withdrawn")
        remove(owner, new Set([id]))
      }
      return { kind: "draft_kept", error: result.error }
    }
    // The runtime's own count places the message, never a clock: across
    // machines the client's clock and the runtime's disagree. A session
    // this client no longer reads keeps the count it knew at the send.
    deliver(id, result.ok ? (owner) => ({ kind: "accepted", position: deps.position?.(owner) ?? sentAt }) : () => ({ kind: "failed", error: result.error }))
    // A session with a transcript retires the entry when the transcript
    // shows the message, as for any accepted message: a child at rest shows
    // a message it holds only once it reads it, so the entry stays in view
    // until then. A workflow has no transcript, so its receipt retires it.
    if (result.ok && result.confirmedSubmissionIds && !result.inTranscript) {
      for (const confirmedId of result.confirmedSubmissionIds) sent.delete(confirmedId)
      confirm(new Set(result.confirmedSubmissionIds), "receipt")
    }
    return result.ok ? SENT : { kind: "failed", error: result.error }
  }

  /** Sends the waiting entries of `sessionId` one at a time, oldest first,
   *  until none waits or a lane ends under one. Each send waits for the one
   *  before it to settle, so the runtime receives them in send order. */
  function flush(sessionId: string): void {
    if (flushing.has(sessionId)) return
    flushing.add(sessionId)
    void (async () => {
      try {
        for (;;) {
          const next = sessions.get(sessionId)?.find((entry) => entry.delivery.kind === "waiting")
          if (next === undefined) return
          deliver(next.id, () => SENDING)
          if (await sendEntry(sessionId, next, deps.position?.(sessionId), false) === WAITS) return
        }
      } finally {
        flushing.delete(sessionId)
      }
    })()
  }

  const stopLanes = deps.lanes.onLane((opened) => {
    lane = opened
    for (const [sessionId, entries] of sessions) if (entries.some((entry) => entry.delivery.kind === "waiting")) flush(sessionId)
  })

  return {
    ownsSubmission: (id) => sent.has(id),
    settleReturned(ids) { for (const id of ids) sent.delete(id) },
    async send(sessionId, input, newAssignment) {
      const id = crypto.randomUUID()
      const submitted: ChatInput = { ...input, submissionIds: [id] }
      if (input.invocation && !input.invocation.args) {
        // A divider shows no entry, so nothing sends it again: a lost lane
        // says that the command may not have arrived.
        try {
          const result = await deps.dispatch(sessionId, submitted, newAssignment)
          return result.ok ? SENT : { kind: "failed", error: result.error }
        } catch (error) {
          return { kind: "failed", error: lostWithLane(error) ? UNCONFIRMED_COMMAND : UNCONFIRMED_SEND }
        }
      }
      const sentAt = deps.position?.(sessionId)
      if (deps.feedback) {
        const startedAt = now()
        timings.set(id, {
          sessionId, startedAt, lastFrameAt: startedAt, maxFrameGapMs: 0, failed: false, resends: 0,
          textBytes: encoder.encode(input.text).byteLength, attachmentCount: input.attachments?.length ?? 0,
          submittedContext: deps.context?.(),
        })
      }
      const waits = behindWaiting(sessionId)
      sent.add(id)
      queued.set(id, sessionId)
      const entry: LocalChatSubmission = { id, input: submitted, timestamp: Date.now(), delivery: waits ? WAITING : SENDING, ...(newAssignment ? { newAssignment } : {}) }
      write(sessionId, [...(sessions.get(sessionId) ?? NONE), entry])
      // Waiting entries go out on the next lane, and a flush that runs now
      // takes this one after them.
      return waits ? WAITS : sendEntry(sessionId, entry, sentAt, true)
    },
    move(from, to) {
      const moving = sessions.get(from)
      if (moving === undefined || from === to) return
      sessions.delete(from)
      for (const timing of timings.values()) if (timing.sessionId === from) timing.sessionId = to
      for (const [key, owner] of queued) if (owner === from) queued.set(key, to)
      write(to, [...(sessions.get(to) ?? NONE), ...moving])
      notify(from)
    },
    observe(sessionId, blocks, window, via) {
      if (via === "carried") { acknowledge(blocks); return }
      const confirmed = new Set<string>()
      for (const block of blocks) {
        if (block.kind === "userMessage" && block.from === undefined) follow(sessionId, block)
        if (block.kind === "userMessage") for (const id of block.submissionIds ?? []) {
          confirmed.add(id)
          if (!block.pending) sent.delete(id)
        }
        const returned = block.kind === "system" ? returnedInputSubmissionId(block.id) : undefined
        if (returned !== undefined) confirmed.add(returned)
      }
      confirm(confirmed, via)
      const entries = sessions.get(sessionId)
      if (entries === undefined) return
      confirmed.clear()
      // The runtime writes an accepted message where it accepted it, so the
      // message lies before a window that starts past the count known then.
      const start = window.startBlockIndex
      if (start !== null) {
        for (const { id, delivery } of entries) if (delivery.kind === "accepted" && delivery.position !== undefined && start > delivery.position) confirmed.add(id)
      }
      if (confirmed.size === 0) return
      settle(sessionId, confirmed, via)
      remove(sessionId, confirmed)
    },
    frame() {
      if (timings.size === 0) return
      const at = now()
      for (const [id, timing] of timings) {
        timing.firstFrameMs ??= at - timing.startedAt
        timing.maxFrameGapMs = Math.max(timing.maxFrameGapMs, at - timing.lastFrameAt)
        timing.lastFrameAt = at
        if (timing.dispatchMs !== undefined && (timing.adoptedMs !== undefined || timing.withdrawnMs !== undefined || timing.failed)) report(id, timing)
      }
    },
    dispose() {
      stopLanes()
      sent.clear()
      for (const [id, timing] of timings) report(id, timing, true)
      listeners.clear()
    },
    recallLocal(sessionId, entryId) {
      const entries = sessions.get(sessionId) ?? NONE
      const named = entryId === undefined ? undefined : entries.find((candidate) => candidate.id === entryId)
      if (entryId !== undefined && named === undefined) return null
      const entry = named ?? entries.findLast((candidate) => undelivered(candidate.delivery))
      if (entry !== undefined && undelivered(entry.delivery)) {
        const { submissionIds: _ids, ...input } = entry.input
        settle(sessionId, [entry.id], "withdrawn")
        sent.delete(entry.id)
        remove(sessionId, new Set([entry.id]))
        return { kind: "input", input }
      }
      // A message still being sent is not yet known lost, and a waiting one
      // goes out again by itself. Either may already be recorded, so taking
      // it back could record it twice or lose the edit: it stays and says why.
      const onTheWay = named ?? entries.find((candidate) => onItsWay(candidate.delivery))
      return onTheWay !== undefined && onItsWay(onTheWay.delivery) ? { kind: "waiting", notice: WAITING_RECALL } : null
    },
    recallQueued(sessionId, query) {
      if (recalling.has(sessionId)) return { kind: "kept" }
      const read = readAt.get(sessionId)
      readAt.delete(sessionId)
      const shown = queuedNotice(sessionId)
      const notice = shown ?? (read !== undefined && now() - read < JUST_READ_MS ? TAKEN_RECALL : undefined)
      const nothing: QueuedKept = notice === undefined ? { kind: "history" } : { kind: "kept", notice }
      if (shown === undefined && deps.transcript?.(sessionId)?.hasNewer === false) return nothing
      recalling.add(sessionId)
      return (async (): Promise<QueuedRecall> => {
        try {
          const answer = await query()
          if (answer === null) {
            // The person now knows, so the reading that follows is not news.
            for (const [key, owner] of queued) if (owner === sessionId) queued.delete(key)
            return nothing
          }
          const input = typeof answer === "string" ? { text: answer } : answer
          withdraw(sessionId, input)
          return { kind: "input", input }
        } finally {
          recalling.delete(sessionId)
        }
      })()
    },
    recalled: () => recalled,
    pending: (sessionId) => (sessionId === undefined ? undefined : sessions.get(sessionId)) ?? NONE,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    unsent() {
      return [...sessions].flatMap(([sessionId, entries]) => entries.flatMap(({ id, input, timestamp, delivery, newAssignment }) =>
        onItsWay(delivery)
          ? [{ sessionId, id, timestamp, ...(newAssignment ? { newAssignment } : {}), input: {
            text: input.text,
            ...(input.attachments?.length ? { attachments: input.attachments } : {}),
            ...(input.invocation ? { invocation: input.invocation } : {}),
            submissionIds: input.submissionIds ?? [id],
          } }]
          : []))
    },
  }
}
