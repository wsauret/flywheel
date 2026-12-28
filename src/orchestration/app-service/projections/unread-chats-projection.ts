import { CorruptEventRowError, type AsyncEventAppender, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createBackgroundLane } from "../../../infra/diagnostics/operation-log.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { parseConversationTreeFact } from "../../session/conversation/conversation-facts.js"
import type { StoredConversationEntry } from "../../session/conversation/conversation-entry-schemas.js"
import { turnEndOfEntry } from "../../session/conversation/turn-end-record.js"
import { answerOf } from "../../session/control/chat-turn-stops.js"
import type { ChatReadCause, ChatReadRecordedFact } from "../../session/persistence/chat-read-receipt-facts.js"
import type { ChatTurnStopFact } from "../../session/persistence/chat-turn-stop-facts.js"
import { parseSessionFact } from "../../session/persistence/session-fact-registry.js"
import { decodeSessionMetadataFactForReplay } from "../../session/metadata/session-metadata-facts.js"
import { prepareSessionFactAppend } from "../../session/persistence/session-fact-writer.js"
import type { ChatTurnEnding } from "../../../protocol/session/chat-settlement-protocol-types.js"
import { unreadChatsCursor, type RuntimeUnreadChatsSnapshotResult, type StoppedChat, type UnreadChatsMutation, type UnreadChatsView } from "../../../protocol/session/unread-protocol-types.js"
import type { RuntimePosition, RuntimeUiPatchInput } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { RuntimeReadAnchor } from "./runtime-ui-patch-sequencer.js"

const log = Log.create({ service: "unread-chats-projection" })

const SESSION_AGGREGATE_PREFIX = "session:"
const DELETED_FACT_TYPE = "session.deleted"
const CREATED_FACT_TYPE = "session.created"
/** Each session's creation names the conversation of a root chat, whose
 *  entry batches give a chat that records no turn its latest turn time. */
const BASELINE_FACT_TYPES = ["chat.turn.stopped", "chat.turn.started", "chat.read.recorded", CREATED_FACT_TYPE, DELETED_FACT_TYPE] as const
const ENTRIES_FACT_TYPE = "chat.entries.appended"
/** Every fact type that the set folds. */
export const UNREAD_CHATS_FACT_TYPES: readonly string[] = [...BASELINE_FACT_TYPES, ENTRIES_FACT_TYPE]
const FOLDED_TYPES = new Set(UNREAD_CHATS_FACT_TYPES)
/** The newest entry batches of each conversation that work at the baseline:
 *  enough for the turn's newest answer and cut, never its history. */
const TAIL_BATCHES = 16
/** The answer to a mark unread of a chat with no final message, no error,
 *  and no new assistant message: there is nothing that could be unread. */
const NOTHING_TO_MARK_UNREAD = "This session has nothing to mark unread."

const conversationAggregate = (conversationId: string) => `conversation:${conversationId}`

/** What the set holds of one chat. */
interface ChatReadState {
  /** The time of the chat's latest turn. */
  readonly turnAt?: number
  /** Whether the chat works and holds unread messages. */
  readonly unread: boolean
  readonly stopped?: StoppedChat
  /** The position of the fact that recorded the stop in `stopped`. Absent
   *  when the person marked that stop unread, because a mark never makes a
   *  stop new. */
  readonly stopPosition?: number
  /** The key of the newest stop that a patch announced in `newStops`. It
   *  stays when the chat is read or marked. */
  readonly announcedStop?: string
}

/** `Connection` names one client connection, the owner of its presence. */
export interface UnreadChatsProjection<Connection> {
  /** The stopped unread chats and the chats with unread messages, and the
   *  position of the cursor that the answer covers. The first call reads
   *  the baseline, which publishes nothing. */
  snapshot(): Promise<RuntimeUnreadChatsSnapshotResult>
  /** Reads the baseline, unless the set holds it. */
  load(): Promise<void>
  /** What the loaded set holds of one chat, with no scan, or nothing once it
   *  heard that the chat was deleted. */
  chat(sessionId: string): ChatReadState | undefined
  /** Tells the listener the chats that a change of the loaded set moved. */
  watch(listener: (sessionIds: ReadonlySet<string>) => void): () => void
  /** The position of the newest fact that the set has seen. */
  position(): number
  /** Serves a presence report of `connection`, or a mark. A report says that
   *  the person is at its chat, or at no chat; when the last connection at a
   *  chat leaves it, the chat's receipt is recorded. A report with no
   *  connection has no one to hold it and does nothing. A chat marked unread
   *  stays unread for the connections at it until one of them reports it
   *  again. A mark unread of a chat with nothing to read returns a notice, so the
   *  list that offered it can say why nothing changed. */
  dispatch(command: UnreadChatsMutation, connection: Connection | undefined): Promise<{ readonly ok: true; readonly notice?: string } | { readonly ok: false; readonly error: string }>
  /** The chats that a person is at now, on any connection. */
  present(): ReadonlySet<string>
  /** The connection ended, and its presence with it. */
  disconnect(connection: Connection): void
  dispose(): void
}

export interface UnreadChatsProjectionDeps {
  readonly reader: Pick<AsyncEventStateReadSurface, "capturePosition" | "readPage">
  /** Reads the newest `perAggregate` facts of `types` of each aggregate, in
   *  as many reads as the state boundary needs, and names the aggregates
   *  that it could not serve. */
  readonly readNewest: (aggregateIds: readonly string[], types: readonly string[], perAggregate: number, afterPosition?: number) => Promise<{
    readonly facts: readonly (StoredFact | CorruptEventRowError)[]
    readonly unserved: readonly string[]
  }>
  readonly writer: Pick<AsyncEventAppender, "append">
  /** The baseline moves with the store: a chat with no receipt has read
   *  everything stored so far, as a baseline read at any later time says. A
   *  reader of a project that nothing serves sets it, so what it says never
   *  depends on when it began to read. */
  readonly movingBaseline?: true
  /** Receives each readable session creation in store order on a cold scan,
   *  before unread-state filtering. Restores and later changes do not call it. */
  readonly onBaselineCreation?: (fact: StoredFact) => void
  /** A proved fold and the facts since it, all part of the new baseline. */
  readonly restored?: { readonly state: UnreadBaseline; readonly tail: readonly StoredFact[] }
  readonly onStored: (listener: (events: readonly StoredFact[]) => void) => () => void
  readonly bus: {
    publish(input: RuntimeUiPatchInput): void
    snapshotPosition(anchor: RuntimeReadAnchor): RuntimePosition
  }
}

interface ChatStop {
  readonly position: number
  readonly stoppedAt: number
  readonly ending: ChatTurnEnding
  readonly finalEntryId?: string
  readonly firstLine?: string
}

type ReceiptPayload = ChatReadRecordedFact["payload"]

/** What the set knows about one root chat, folded from its newest stop,
 *  start, and receipt, and from the entry batches of its conversation. */
interface ChatRead {
  stop?: ChatStop
  started?: { readonly position: number; readonly startedAt: number; readonly conversationId: string }
  /** The conversation that the root chat was created with, and the time of
   *  its newest entry batch: the chat's latest turn time while it records no
   *  turn, as it is for a chat from before turns were recorded. */
  createdWith?: string
  historyAt?: number
  receipt?: ReceiptPayload & { readonly position: number }
  /** Receipts on their way to the store, oldest first. The newest one is
   *  what the person has read until the store answers. */
  readonly pending: ReceiptPayload[]
  /** The newest entry batch that this fold read, and in it the newest
   *  assistant entry, the newest answer since the person's last message (the
   *  answer that the chat's next stop names when its turn says nothing new),
   *  and the newest cut that ended a turn with no stop. */
  entriesAt?: number
  assistantAt?: number
  answerId?: string
  cutAt?: number
}

/** The durable inputs to the view. Announcement decisions belong to its reader. */
export interface UnreadBaseline {
  readonly chats: Map<string, ChatRead>
  readonly unreadable: Set<string>
}

/** The chat's place in the published view. */
type ViewEntry = { readonly kind: "stopped"; readonly position: number; readonly chat: StoppedChat } | { readonly kind: "unread" }

/** The project's chats that stopped for the person unread, and its working
 *  chats with unread messages (ARCH-PROTOCOL-072), beside the set of
 *  sessions that wait on a question. It also owns the presence that clients
 *  report and the read receipts that the presence and the person's marks
 *  produce (ARCH-SESSIONS-052).
 *
 *  It also holds the time of each chat's latest turn (ARCH-PROTOCOL-072,
 *  PI-INTERACTION-189): the time of its newest start or stop, and for a chat
 *  that records neither, the time of the newest entry batch of the
 *  conversation that it was created with.
 *
 *  Nothing is read at construction. The first request reads the newest stop,
 *  start, receipt, and creation of every session in one paged read, the
 *  newest entry batches of the chats that work, and the newest entry batch
 *  of each root chat with no start or stop, each in reads of many
 *  conversations. After it, each stored fact advances the set from its own
 *  payload with no read. A patch carries the view when a chat's place in it
 *  changed, and the latest turn times that moved. A chat whose
 *  newest facts cannot be decoded is left out and recorded once. A chat with
 *  no receipt has read its messages through the baseline
 *  (PI-INTERACTION-188). */
export function createUnreadChatsProjection<Connection>(options: UnreadChatsProjectionDeps): UnreadChatsProjection<Connection> & { checkpoint(): UnreadBaseline } {
  const { restored: initial, ...deps } = options
  let restored = initial
  let chats: Map<string, ChatRead> | undefined
  let baseline: Promise<Map<string, ChatRead>> | undefined
  // Facts stored while the baseline read ran. Each applies once the baseline
  // lands; one that the baseline already holds is older than its fold.
  let heldDuringBaseline: StoredFact[] | undefined
  let baselinePosition = 0
  let latestPosition = 0
  const entries = new Map<string, ViewEntry>()
  // The latest turn time that clients hold for each chat.
  const turns = new Map<string, number>()
  const unreadable = restored?.state.unreadable ?? new Set<string>()
  const judged = new Map<string, string>()
  const announced = new Map<string, string>()
  const deleted = new Set<string>()
  const at = new Map<Connection, { readonly sessionId: string; counts: boolean }>()
  const watchers = new Set<(sessionIds: ReadonlySet<string>) => void>()
  const writes = createBackgroundLane(log, "unread-chats")
  let failedWrites = 0
  let disposed = false

  function reportUnreadable(sessionIds: Iterable<string>, cause: string): void {
    const fresh = [...sessionIds].filter((sessionId) => !unreadable.has(sessionId))
    if (fresh.length === 0) return
    for (const sessionId of fresh) unreadable.add(sessionId)
    log.warn("read state unreadable; chats left out of the unread set", { count: fresh.length, sessionIds: fresh, cause })
  }

  /** Folds one fact into `held`, and answers the chat it changed. */
  function fold(held: Map<string, ChatRead>, fact: StoredFact): string | undefined {
    const { sessionId } = fact
    if (unreadable.has(sessionId)) return undefined
    try {
      if (fact.type === ENTRIES_FACT_TYPE) {
        const chat = held.get(sessionId)
        if (!chat || (chat.entriesAt ?? -1) >= fact.position) return undefined
        if (chat.createdWith !== undefined && fact.aggregateId === conversationAggregate(chat.createdWith)) chat.historyAt = fact.timestamp
        // A batch that cannot be decoded holds nothing this fold can read,
        // and it never hides the chat's stop.
        const appended = decodeEntries(fact)
        if (!appended) return undefined
        chat.entriesAt = fact.position
        foldEntries(chat, appended, fact.position)
        return sessionId
      }
      if (fact.aggregateId !== `${SESSION_AGGREGATE_PREFIX}${sessionId}`) return undefined
      if (fact.type === DELETED_FACT_TYPE) {
        if (held.delete(sessionId)) deleted.add(sessionId)
        judged.delete(sessionId)
        announced.delete(sessionId)
        return sessionId
      }
      if (fact.type === CREATED_FACT_TYPE) {
        // A creation that cannot be decoded names no conversation, and it
        // never hides the chat: its row's own times order it.
        const conversationId = rootChatConversation(fact)
        if (conversationId === undefined) return undefined
        const chat = held.get(sessionId) ?? { pending: [] }
        held.set(sessionId, chat)
        chat.createdWith = conversationId
        return sessionId
      }
      const parsed = parseProjectionFact(fact, parseSessionFact<ChatTurnStopFact | ChatReadRecordedFact>)
      const chat = held.get(sessionId) ?? { pending: [] }
      held.set(sessionId, chat)
      if (parsed.type === "chat.turn.started") {
        if ((chat.started?.position ?? -1) >= fact.position) return undefined
        chat.started = { position: fact.position, startedAt: fact.timestamp, conversationId: parsed.payload.conversationId }
      } else if (parsed.type === "chat.turn.stopped") {
        if ((chat.stop?.position ?? -1) >= fact.position) return undefined
        const { ending, finalEntryId, firstLine } = parsed.payload
        chat.stop = { position: fact.position, stoppedAt: parsed.payload.endedAt ?? fact.timestamp, ending, ...(finalEntryId ? { finalEntryId } : {}), ...(firstLine !== undefined ? { firstLine } : {}) }
        if (finalEntryId) chat.answerId = finalEntryId
      } else {
        if ((chat.receipt?.position ?? -1) >= fact.position) return undefined
        chat.receipt = { position: fact.position, ...parsed.payload }
      }
      return sessionId
    } catch {
      // `cause` is a kind, never an error message: the message quotes the stored payload.
      reportUnreadable([sessionId], fact.type)
      return sessionId
    }
  }

  function present(sessionId: string): boolean {
    for (const presence of at.values()) if (presence.counts && presence.sessionId === sessionId) return true
    return false
  }

  /** Whether the chat holds something the person has not read under
   *  `receipt`, setting presence aside. */
  function unreadUnder(chat: ChatRead, receipt: ReceiptPayload | undefined): boolean {
    if (receipt?.cause === "marked_unread") return markable(chat)
    const { stop } = chat
    if (stop && isStopped(chat)) {
      if (stop.finalEntryId !== undefined) return receipt?.finalEntryId !== stop.finalEntryId
      return stop.ending.kind !== "completed" && stop.position > (receipt?.readThrough ?? -1)
    }
    return isWorking(chat) && chat.assistantAt !== undefined && chat.assistantAt > (receipt?.readThrough ?? (deps.movingBaseline ? latestPosition : baselinePosition))
  }

  function entryOf(sessionId: string, chat: ChatRead | undefined): ViewEntry | undefined {
    if (!chat || unreadable.has(sessionId) || present(sessionId) || !unreadUnder(chat, chat.pending.at(-1) ?? chat.receipt)) return undefined
    const { stop } = chat
    if (!stop || !isStopped(chat)) return { kind: "unread" }
    return {
      kind: "stopped",
      position: stop.position,
      chat: { sessionId, ending: stop.ending, ...(stop.firstLine !== undefined ? { firstLine: stop.firstLine } : {}), stoppedAt: stop.stoppedAt, stopKey: stopKeyOf(stop) },
    }
  }

  /** Moves each chat of `sessionIds` to its place in the view, and answers
   *  the chats whose place changed. */
  function place(held: Map<string, ChatRead>, sessionIds: Iterable<string>): Set<string> {
    const changed = new Set<string>()
    for (const sessionId of sessionIds) {
      const next = entryOf(sessionId, held.get(sessionId))
      if (JSON.stringify(next) === JSON.stringify(entries.get(sessionId))) continue
      if (next) entries.set(sessionId, next)
      else entries.delete(sessionId)
      changed.add(sessionId)
    }
    return changed
  }

  /** The latest turn times of `sessionIds` that differ from what clients
   *  hold, which clients now hold: null for a chat that no longer has one,
   *  as a deleted chat does. */
  function moveTurns(held: Map<string, ChatRead>, sessionIds: Iterable<string>): Map<string, number | null> {
    const moved = new Map<string, number | null>()
    for (const sessionId of sessionIds) {
      const chat = held.get(sessionId)
      const turnAt = chat === undefined ? undefined : latestTurnAt(chat)
      if (turnAt === turns.get(sessionId)) continue
      if (turnAt === undefined) turns.delete(sessionId)
      else turns.set(sessionId, turnAt)
      moved.set(sessionId, turnAt ?? null)
    }
    return moved
  }

  /** Moves the chats of `sessionIds` to their places and publishes what
   *  moved: the view when a place changed, and the latest turn times that
   *  changed. `stoppedNow` names the chats whose live stop
   *  fact this change folded: each one that the view now lists with a stop
   *  it did not judge before, and that no mark lists, is announced in the
   *  patch, so a pager pages for a real stop and never for a read, a mark,
   *  or a baseline. */
  function refresh(sessionIds: Iterable<string>, stoppedNow: Iterable<string> = []): void {
    if (!chats) return
    const ids = [...sessionIds]
    const changed = place(chats, ids)
    const moved = moveTurns(chats, ids)
    const newStops: StoppedChat[] = []
    for (const sessionId of stoppedNow) {
      const chat = chats.get(sessionId)
      if (!chat?.stop) continue
      const key = stopKeyOf(chat.stop)
      if (judged.get(sessionId) === key) continue
      judged.set(sessionId, key)
      const entry = entries.get(sessionId)
      if (entry?.kind !== "stopped" || isStopMarkedUnread(chat)) continue
      announced.set(sessionId, key)
      newStops.push(entry.chat)
    }
    if ((changed.size === 0 && moved.size === 0) || disposed) return
    deps.bus.publish({ cursor: unreadChatsCursor(), payload: { kind: "unreadChats.changed", ...(changed.size > 0 ? { places: places() } : {}), turns: Object.fromEntries(moved), newStops } })
    if (watchers.size === 0) return
    const touched = new Set([...changed, ...moved.keys()])
    for (const watcher of watchers) watcher(touched)
  }

  function places(): Omit<UnreadChatsView, "turns"> {
    const stopped = [...entries.values()].flatMap((entry) => entry.kind === "stopped" ? [entry] : []).toSorted((first, second) => second.position - first.position)
    const unread = [...entries].flatMap(([sessionId, entry]) => entry.kind === "unread" ? [sessionId] : []).toSorted()
    return { stopped: stopped.map((entry) => entry.chat), unread }
  }

  function apply(held: Map<string, ChatRead>, events: readonly StoredFact[]): void {
    const touched = new Set<string>()
    const stopped = new Set<string>()
    for (const event of events) {
      latestPosition = Math.max(latestPosition, event.position)
      if (!FOLDED_TYPES.has(event.type)) continue
      const sessionId = fold(held, event)
      if (sessionId === undefined) continue
      touched.add(sessionId)
      if (event.type === "chat.turn.stopped") stopped.add(sessionId)
    }
    refresh(touched, stopped)
    // A chat that stops while the person is at it is read at its stop.
    for (const sessionId of stopped) if (present(sessionId)) record(held, sessionId, "stopped_under_presence")
  }

  /** The receipt that `cause` records now: a read covers every fact stored
   *  so far and names the answer in front of the person, and a mark unread
   *  keeps the position read before it. Undefined for a mark unread of a
   *  chat with nothing to read. */
  function receiptFor(chat: ChatRead, cause: ChatReadCause): ReceiptPayload | undefined {
    const prior = chat.pending.at(-1) ?? chat.receipt
    if (cause === "marked_unread") return markable(chat) ? { readThrough: prior?.readThrough ?? baselinePosition, cause } : undefined
    const finalEntryId = isStopped(chat) ? chat.stop?.finalEntryId : chat.answerId
    return { readThrough: latestPosition, ...(finalEntryId ? { finalEntryId } : {}), cause }
  }

  /** Records the receipt for `cause`. Its content is taken now, so a fact
   *  stored before the write reaches the store is never read by it, and the
   *  chat reads as that receipt until the store answers. Whether to write is
   *  decided in the ordered write lane against the committed receipt, after
   *  every earlier receipt settled: nothing is written when the receipt
   *  would not change what the chat shows. A failed write leaves the chat as
   *  the store holds it, so the next trigger records it again. */
  function record(held: Map<string, ChatRead>, sessionId: string, cause: ChatReadCause): Promise<void> {
    const chat = held.get(sessionId)
    if (!chat || unreadable.has(sessionId)) return Promise.resolve()
    const receipt = receiptFor(chat, cause)
    if (!receipt) return Promise.resolve()
    chat.pending.push(receipt)
    refresh([sessionId])
    return writes.run(async () => {
      try {
        if (held.get(sessionId) !== chat || unreadUnder(chat, receipt) === unreadUnder(chat, chat.receipt)) return
        const stored = await deps.writer.append(prepareSessionFactAppend(sessionId, { type: "chat.read.recorded", version: 1, actor: "user", payload: receipt }))
        if (chats === held) apply(held, [stored])
        const { readThrough, finalEntryId } = receipt
        log.info("chat read recorded", { sessionId, cause, readThrough, position: stored.position, ...(finalEntryId ? { finalEntryId } : {}), ...(failedWrites > 0 ? { failedBefore: failedWrites } : {}) })
        failedWrites = 0
      } catch (error) {
        if (failedWrites === 0) log.warn("chat read not recorded", { sessionId, cause, error: errorMessage(error) })
        failedWrites += 1
      } finally {
        chat.pending.splice(chat.pending.indexOf(receipt), 1)
        refresh([sessionId])
      }
    })
  }

  async function readBaseline(): Promise<Map<string, ChatRead>> {
    if (restored) {
      const { state, tail } = restored
      restored = undefined
      baselinePosition = await deps.reader.capturePosition()
      latestPosition = baselinePosition
      for (const fact of tail) if (FOLDED_TYPES.has(fact.type)) fold(state.chats, fact)
      return state.chats
    }
    const held = new Map<string, ChatRead>()
    // The newest row of each session and type decides, and only it is folded.
    // A row that a newer one superseded is never decoded, so it cannot hide a
    // chat even when it cannot be parsed or its schema is not this build's.
    // Pages arrive in position order, so a later row replaces an earlier one.
    const newest = new Map<string, StoredFact | CorruptEventRowError>()
    const rowOf = (fact: StoredFact | CorruptEventRowError) => fact instanceof CorruptEventRowError ? fact.row : fact
    const query = { aggregatePrefix: SESSION_AGGREGATE_PREFIX, types: BASELINE_FACT_TYPES }
    const upper = await deps.reader.capturePosition()
    for (let position = 0; position < upper;) {
      const page = await deps.reader.readPage(query, upper, position, true, "deferred")
      for (const fact of page.facts) {
        if (!(fact instanceof CorruptEventRowError) && fact.type === CREATED_FACT_TYPE) deps.onBaselineCreation?.(fact)
        const row = rowOf(fact)
        newest.set(`${row.aggregateId}\u0000${row.type}`, fact)
      }
      if (page.continuationPosition === null) break
      position = page.continuationPosition
      await yieldToNextTask()
    }
    const deciding = [...newest.values()].toSorted((first, second) => rowOf(first).position - rowOf(second).position)
    // A creation that cannot be read names no conversation, and it never
    // hides the chat's read state.
    reportUnreadable(deciding.flatMap((fact) => fact instanceof CorruptEventRowError && fact.row.type !== CREATED_FACT_TYPE ? [fact.row.sessionId] : []), "baseline read")
    for (const fact of deciding) if (!(fact instanceof CorruptEventRowError)) fold(held, fact)
    baselinePosition = upper
    latestPosition = Math.max(latestPosition, upper)
    await readWorkingTails(held)
    await readQuietHistory(held)
    return held
  }

  /** One read of the newest entry batch of the conversation of each chat
   *  that records no turn, so it has a latest turn time that opening it
   *  never moves. */
  async function readQuietHistory(held: Map<string, ChatRead>): Promise<void> {
    const sessionOf = new Map([...held].flatMap(([sessionId, chat]) => chat.createdWith !== undefined && chat.started === undefined && chat.stop === undefined ? [[conversationAggregate(chat.createdWith), sessionId] as const] : []))
    for (const fact of await readNewestBatches([...sessionOf.keys()], 1)) {
      const row = fact instanceof CorruptEventRowError ? fact.row : fact
      const chat = held.get(sessionOf.get(row.aggregateId) ?? "")
      if (chat) chat.historyAt = row.timestamp
    }
  }

  /** One read of the newest entry batches of every chat that works at the
   *  baseline, so its newest assistant entry, its answer, and a cut that
   *  ended its turn survive a restart. */
  async function readWorkingTails(held: Map<string, ChatRead>): Promise<void> {
    const working = [...held.values()].flatMap((chat) => isWorking(chat) && chat.started ? [chat.started] : [])
    const aggregateIds = [...new Set(working.map((started) => conversationAggregate(started.conversationId)))]
    if (aggregateIds.length === 0) return
    const afterPosition = Math.min(...working.map((started) => started.position))
    // A batch that cannot be decoded holds nothing this fold can read.
    const tail = (await readNewestBatches(aggregateIds, TAIL_BATCHES, afterPosition)).flatMap((fact) => fact instanceof CorruptEventRowError ? [] : [fact])
    for (const fact of tail.toSorted((first, second) => first.position - second.position)) fold(held, fact)
  }

  /** The newest `perConversation` entry batches of each conversation
   *  aggregate of `aggregateIds`, after `afterPosition` when it is given. A
   *  conversation whose batches alone pass the state boundary's budget is
   *  left out and recorded once, so its chat orders by its row's own times
   *  and the rest of the set still loads. */
  async function readNewestBatches(aggregateIds: readonly string[], perConversation: number, afterPosition?: number): Promise<readonly (StoredFact | CorruptEventRowError)[]> {
    const { facts, unserved } = await deps.readNewest(aggregateIds, [ENTRIES_FACT_TYPE], perConversation, afterPosition)
    if (unserved.length > 0) log.warn("newest entry batches past the read budget; chats ordered by their row times", { count: unserved.length, aggregateIds: unserved, perConversation })
    return facts
  }

  function load(): Promise<Map<string, ChatRead>> {
    baseline ??= (async () => {
      heldDuringBaseline = []
      const held = await readBaseline()
      place(held, held.keys())
      moveTurns(held, held.keys())
      // The stops that the baseline holds are judged: none of them pages.
      for (const [id, chat] of held) if (chat.stop) judged.set(id, stopKeyOf(chat.stop))
      chats = held
      const pending = heldDuringBaseline
      heldDuringBaseline = undefined
      apply(held, pending)
      // A presence reported before the baseline held while the chat stopped.
      for (const { sessionId, counts } of at.values()) {
        const chat = held.get(sessionId)
        if (counts && chat && isStopped(chat)) record(held, sessionId, "stopped_under_presence")
      }
      return held
    })().catch((error: unknown) => {
      // The next request reads the baseline again, and that read covers
      // every fact that this one would have.
      baseline = undefined
      heldDuringBaseline = undefined
      throw error
    })
    return baseline
  }

  /** The chat that `connection` left: the last connection at it records the receipt. */
  function left(prior: { readonly sessionId: string; readonly counts: boolean } | undefined, next: string | undefined): Promise<void> {
    if (!prior?.counts || prior.sessionId === next) return Promise.resolve()
    const { sessionId } = prior
    // A loaded set decides at once, so no fact folds between the end of the
    // presence and its receipt and shows the chat unread for a moment.
    const decide = (held: Map<string, ChatRead>): Promise<void> => present(sessionId) ? Promise.resolve() : record(held, sessionId, "presence_ended")
    return chats ? decide(chats) : load().then(decide)
  }

  const unsubscribeStored = deps.onStored((events) => {
    if (disposed) return
    if (chats) apply(chats, events)
    else if (heldDuringBaseline) heldDuringBaseline.push(...events.filter((event) => FOLDED_TYPES.has(event.type)))
  })

  async function report(connection: Connection, sessionId: string | undefined): Promise<void> {
    const prior = at.get(connection)
    if (sessionId === undefined) at.delete(connection)
    else at.set(connection, { sessionId, counts: true })
    const leaving = left(prior, sessionId)
    if (chats) refresh(sessionId === undefined ? [] : [sessionId])
    else if (sessionId !== undefined) void load().catch((error: unknown) => { log.warn("unread set not loaded for a presence", { error: errorMessage(error) }) })
    await leaving
  }

  /** Records a mark, and answers false for a mark unread of a chat with
   *  nothing to read, which records nothing. */
  async function mark(sessionId: string, read: boolean): Promise<boolean> {
    const held = await load()
    const chat = held.get(sessionId)
    if (!read && (chat === undefined || !markable(chat))) return false
    if (!read) for (const presence of at.values()) if (presence.sessionId === sessionId) presence.counts = false
    await record(held, sessionId, read ? "marked_read" : "marked_unread")
    refresh([sessionId])
    return true
  }

  return {
    checkpoint() {
      if (!chats) throw new Error("The unread fold has not loaded")
      return { chats, unreadable }
    },
    async snapshot() {
      await load()
      await writes.settled()
      // Taken with the view, so every patch the answer covers is one the
      // client skips.
      return { ...places(), turns: Object.fromEntries(turns), snapshotPosition: deps.bus.snapshotPosition({ kind: "cursor", cursor: unreadChatsCursor() }) }
    },
    load: () => load().then(() => {}),
    chat(sessionId) {
      if (deleted.has(sessionId)) return undefined
      const chat = chats?.get(sessionId)
      const entry = entries.get(sessionId)
      const turnAt = turns.get(sessionId)
      const announcedStop = announced.get(sessionId)
      return {
        unread: entry?.kind === "unread",
        ...(turnAt === undefined ? {} : { turnAt }),
        ...(entry?.kind === "stopped" ? { stopped: entry.chat, ...(chat && isStopMarkedUnread(chat) ? {} : { stopPosition: entry.position }) } : {}),
        ...(announcedStop === undefined ? {} : { announcedStop }),
      }
    },
    watch(listener) {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
    position: () => latestPosition,
    async dispatch(command, connection) {
      if (command.type === "chat.presence") {
        if (connection !== undefined) await report(connection, command.sessionId)
        return { ok: true }
      }
      return await mark(command.sessionId, command.type === "chat.mark_read") ? { ok: true } : { ok: true, notice: NOTHING_TO_MARK_UNREAD }
    },
    present: () => new Set([...at.values()].map(({ sessionId }) => sessionId)),
    disconnect(connection) {
      const prior = at.get(connection)
      at.delete(connection)
      left(prior, undefined).catch((error: unknown) => { log.warn("presence end not recorded", { error: errorMessage(error) }) })
    },
    dispose() {
      disposed = true
      unsubscribeStored()
    },
  }
}

function decodeEntries(fact: StoredFact): readonly StoredConversationEntry[] | undefined {
  try {
    const appended = parseProjectionFact(fact, parseConversationTreeFact)
    return appended.type === ENTRIES_FACT_TYPE ? appended.payload.entries : undefined
  } catch {
    return undefined
  }
}

/** Advances `chat` by one entry batch of its conversation, stored at `position`. */
function foldEntries(chat: ChatRead, batch: readonly StoredConversationEntry[], position: number): void {
  for (const entry of batch) {
    if (entry.kind !== "message") continue
    const { message } = entry
    if (message.kind === "user" && message.origin === "human") chat.answerId = undefined
    if (message.kind === "assistant") chat.assistantAt = position
    const answer = answerOf(entry)
    if (answer) chat.answerId = answer.entryId
    const end = turnEndOfEntry(entry)
    // A cut ends the turn with no stop: an interrupt, a close, or a crash.
    // A planned cut has a successor that continues the same turn.
    if (end && (end.reason === "crash" || (end.reason === "paused" && end.planned !== true))) chat.cutAt = position
  }
}

/** The conversation of a root chat that `fact`, a session's creation, names.
 *  Most creations of a large project are of agents, so the kind is read
 *  before the payload is decoded. */
function rootChatConversation(fact: StoredFact): string | undefined {
  if (fact.payload.kind !== "chat") return undefined
  try {
    const created = parseProjectionFact(fact, (value) => decodeSessionMetadataFactForReplay(value))
    return created?.type === CREATED_FACT_TYPE && created.payload.kind === "chat" ? created.payload.conversationId : undefined
  } catch {
    return undefined
  }
}

/** When the chat's newest turn started or stopped, else the time of its
 *  newest entry batch at the baseline. */
function latestTurnAt(chat: ChatRead): number | undefined {
  const { started, stop } = chat
  if (started !== undefined && (stop === undefined || started.position > stop.position)) return started.startedAt
  return stop?.stoppedAt ?? chat.historyAt
}

/** The identity of a stop: its final entry, or the stop itself for one with no answer. */
function stopKeyOf(stop: ChatStop): string {
  return stop.finalEntryId ?? `stop:${stop.position}`
}

function isStopped(chat: ChatRead): boolean {
  return chat.stop !== undefined && chat.stop.position > (chat.started?.position ?? -1)
}

/** Whether the person marked the chat unread after its newest stop, which
 *  they had then already dealt with. */
function isStopMarkedUnread({ stop, receipt }: ChatRead): boolean {
  return stop !== undefined && receipt?.cause === "marked_unread" && receipt.position > stop.position
}

/** Whether the chat's agent still works: its newest start is newer than its
 *  newest stop and than any cut. */
function isWorking(chat: ChatRead): boolean {
  return chat.started !== undefined && !isStopped(chat) && chat.started.position > (chat.cutAt ?? -1)
}

/** Whether the chat holds something to read: a stop with a final message or
 *  an error, or a working turn with an assistant message. */
function markable(chat: ChatRead): boolean {
  if (isStopped(chat)) return chat.stop?.finalEntryId !== undefined || chat.stop?.ending.kind !== "completed"
  return isWorking(chat) && chat.assistantAt !== undefined
}
