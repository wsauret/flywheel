import type { StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../../infra/diagnostics/operation-log.js"
import type { SessionEntry, SessionStoreReader } from "../../../session-store/types.js"
import { isBackgroundScript } from "../../../session/control/background-work/background-scripts.js"
import { isWorkingChild } from "../../../session/control/background-work/background-work-progress.js"
import { entryActivity } from "../../../session-store/activity.js"
import { createSessionViewProjection } from "./session-view-projection.js"
import { agentEnvironmentReading, statusCursor, type StatusView } from "../../../../protocol/session/status-protocol-types.js"
import type { RuntimePosition, RuntimeUiPatch, RuntimeUiPatchInput } from "../../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { CommandKeeper } from "../../runtime/command-keeper.js"
import { toReplyWaitViews, type OpenReplyWaitView } from "../../../session/control/messaging/reply-waits.js"
import { changesConversationContinuation } from "../../../session/control/chat-session-run-evidence.js"
import { installedChildSessionHistory } from "../../../session/control/module-session-operations.js"
import { displayedReplyWait } from "../../../../protocol/client/work/session-controls.js"
import type { ProcessorClaims } from "../../../agent-runtime/tools/bash/execution/processor-claims.js"

const log = Log.create({ service: "status-projection" })

export interface StatusProjection {
  snapshot(sessionId: string): Promise<StatusView | null>
  /** Projects the session again from what it is now and publishes what
   *  changed: for a change its store entry does not show, such as the end
   *  of an automatic continuation. */
  refresh(sessionId: string): void
  dispose(): void
}

export interface StatusProjectionDeps {
  readonly sessionStore: SessionStoreReader
  readonly publish: (input: RuntimeUiPatchInput) => RuntimeUiPatch
  readonly flushOutput: (sessionId: string) => Promise<void>
  readonly outputPosition: (sessionId: string) => RuntimePosition
  /** The save of a live run's visible cut, until it settles: the store does
   *  not hold yet what ended the turn, and the runtime will not continue it. */
  readonly savingInterrupt: (sessionId: string) => Promise<void> | undefined
  /** Whether the runtime will continue the session without a person's action. */
  readonly awaitsContinuation: (sessionId: string) => Promise<boolean>
  /** The active time the session's facts record, which a session no runner
   *  holds shows. */
  readonly recordedActiveMs: (sessionId: string) => Promise<number>
  /** Committed facts that can change `awaitsContinuation` after the runner
   *  last changed or when no runner holds the session. */
  readonly onStored: (listener: (facts: readonly StoredFact[]) => void) => () => void
  /** The running commands a previous build handed to a session no runner
   *  holds that the executor's keeper holds, and the keeper's word that they
   *  changed. */
  readonly handedOver: {
    commands(sessionId: string): Promise<StatusView["activeBackgroundCommands"]>
    /** A resident conversation reads its live owner, not the in-flight store. */
    liveCommands(sessionId: string, conversationId: string): StatusView["activeBackgroundCommands"] | undefined
    readonly onChange: CommandKeeper["onChange"]
  }
  /** The sessions a session waits on for a reply now, from the waits it
   *  stores, with their names, and the word that they changed, which no
   *  store change carries. The projection reads them again only after that
   *  word. */
  readonly replyWaits: {
    addressees(sessionId: string): Promise<readonly OpenReplyWaitView[]>
    onChange(listener: (sessionId: string) => void): () => void
  }
  /** The tool calls of each session's shell commands that take turns for
   *  processor time, and the word that they changed, which no store change
   *  carries (PI-AGENT-052). */
  readonly processorHolds: Pick<ProcessorClaims, "heldToolCallIds" | "onHoldsChanged">
}

/** The turn a session shows: its activity, and whether the turn is parked
 *  on background work. A session at rest that will continue automatically
 *  shows `waiting`, not idle, and offers no Resume (PI-REMOTE-012).
 *  If it stores a reply wait, its card and viewer name that wait until the
 *  next runner registers it again. A waiter that a person interrupted owes no
 *  continuation, so its turn shows parked on nothing. */
export async function presentedTurn(status: Pick<StatusView, "activity" | "waitingOnBackgroundWork" | "replyWaits">, awaitsContinuation: () => Promise<boolean>): Promise<Pick<StatusView, "activity" | "waitingOnBackgroundWork">> {
  const { activity, waitingOnBackgroundWork, replyWaits } = status
  if (!readsContinuation(activity) || !await awaitsContinuation()) return { activity, waitingOnBackgroundWork }
  return { activity: "waiting", waitingOnBackgroundWork: waitingOnBackgroundWork || replyWaits.length > 0 }
}

function readsContinuation(activity: StatusView["activity"]): boolean {
  return activity === "idle" || activity === "absent"
}

/** The status stream of every live session, and of a session no runner
 *  holds while a successor owes it a continuation or a command handed to it
 *  runs: the first keeps a working status from the cut, across the release
 *  of its runner by the service that cut it, until the successor resumes it,
 *  and the second shows the command with its Stop. */
export function createStatusProjection(deps: StatusProjectionDeps): StatusProjection {
  const displayedStatus = new Map<string, { key: string; startedAt: number }>()
  const displayedStart = (sessionId: string, turn: Pick<StatusView, "activity" | "waitingOnBackgroundWork">, replyWaits: readonly OpenReplyWaitView[], activityStartedAt: number | null): number | null => {
    const replyWait = turn.waitingOnBackgroundWork ? displayedReplyWait(replyWaits, (wait) => wait.isParent) : undefined
    const sourceStart = replyWait === undefined ? activityStartedAt : Math.max(replyWait.openedAtMs, activityStartedAt ?? replyWait.openedAtMs)
    if (sourceStart === null) {
      displayedStatus.delete(sessionId)
      return null
    }
    const key = JSON.stringify([turn.activity, turn.waitingOnBackgroundWork, replyWait?.sessionId])
    const previous = displayedStatus.get(sessionId)
    if (previous?.key === key) return previous.startedAt
    // An older wait can become visible when the selected wait closes.
    const startedAt = previous === undefined || sourceStart > previous.startedAt ? sourceStart : Date.now()
    displayedStatus.set(sessionId, { key, startedAt })
    return startedAt
  }
  // Resting entries reuse the last successful read until a continuation
  // change. For unheld sessions, keep only the waiting status already shown,
  // so a later interrupt can withdraw it.
  const continuation = new Map<string, boolean>()
  const readContinuation = async (sessionId: string, held: boolean): Promise<boolean> => {
    const known = continuation.get(sessionId)
    if (held && known !== undefined) return known
    try {
      const waiting = await deps.awaitsContinuation(sessionId)
      if (held || waiting) continuation.set(sessionId, waiting)
      else continuation.delete(sessionId)
      return waiting
    } catch (error) {
      continuation.delete(sessionId)
      log.warn("a session's continuation could not be read; its status shows its own activity", { sessionId, error: errorMessage(error) })
      return false
    }
  }
  // The reply waits of each session as last read. Only their own change
  // signal changes them, so a status change of the entry, which a streaming
  // run makes several times per step, reuses the read. A failed read is
  // read again. The names in a kept read are the session metadata at the
  // last reply-wait change: no client renders them, so a rename does not
  // read them again.
  const replyWaitReads = new Map<string, Promise<readonly OpenReplyWaitView[]>>()
  const replyWaitsOf = (sessionId: string): Promise<readonly OpenReplyWaitView[]> => {
    const held = replyWaitReads.get(sessionId)
    if (held) return held
    const read = deps.replyWaits.addressees(sessionId)
    replyWaitReads.set(sessionId, read)
    read.catch(() => { if (replyWaitReads.get(sessionId) === read) replyWaitReads.delete(sessionId) })
    return read
  }
  /** The status of an interrupted turn whose cut still saves, from live
   *  state alone: idle, parked on nothing, with no settlement barrier. */
  const cutView = (sessionId: string, entry: SessionEntry): StatusView | undefined => {
    if (deps.savingInterrupt(sessionId) === undefined) return undefined
    const turn = { activity: "idle", waitingOnBackgroundWork: false } as const
    return {
      ...statusView(sessionId, entry, deps.outputPosition, turn, [], displayedStart(sessionId, turn, [], entry.activityStartedAt), deps.processorHolds.heldToolCallIds(sessionId)),
      settledOutputPosition: null,
    }
  }
  // A cut that lands while the store holds a read decides over that read.
  const view = async (sessionId: string, entry: SessionEntry): Promise<StatusView> =>
    cutView(sessionId, entry) ?? await storedView(sessionId, entry).then((stored) => cutView(sessionId, entry) ?? stored)
  const storedView = async (sessionId: string, entry: SessionEntry): Promise<StatusView> => {
    const replyWaits = await replyWaitsOf(sessionId)
    const activity = entryActivity(entry)
    if (!readsContinuation(activity)) continuation.delete(sessionId)
    const turn = await presentedTurn({ activity, waitingOnBackgroundWork: entry.waitingOnBackgroundWork, replyWaits }, () => readContinuation(sessionId, true))
    if (turn.activity === "idle") await deps.flushOutput(sessionId)
    const sourceStart = turn.activity === entryActivity(entry) || (turn.waitingOnBackgroundWork && replyWaits.length > 0) ? entry.activityStartedAt : null
    const startedAt = displayedStart(sessionId, turn, replyWaits, sourceStart)
    const status = statusView(sessionId, entry, deps.outputPosition, turn, replyWaits, startedAt, deps.processorHolds.heldToolCallIds(sessionId))
    const kept = deps.handedOver.liveCommands(sessionId, entry.conversationId)
    return kept?.length ? { ...status, activeBackgroundCommands: withKept(status.activeBackgroundCommands, kept) } : status
  }
  const unheld = async (sessionId: string): Promise<StatusView | null> => {
    const continuing = await readContinuation(sessionId, false)
    const handedOver = await deps.handedOver.commands(sessionId)
    if (!continuing && handedOver.length === 0) {
      displayedStatus.delete(sessionId)
      replyWaitReads.delete(sessionId)
      return null
    }
    const replyWaits = await replyWaitsOf(sessionId)
    const turn = await presentedTurn({ activity: "idle", waitingOnBackgroundWork: false, replyWaits }, async () => continuing)
    return unheldStatus(turn, await deps.recordedActiveMs(sessionId), handedOver, deps.processorHolds.heldToolCallIds(sessionId), replyWaits, displayedStart(sessionId, turn, replyWaits, null))
  }
  const projection = createSessionViewProjection<StatusView>({
    sessionStore: deps.sessionStore,
    publish: deps.publish,
    label: "status-protocol",
    cursor: statusCursor,
    payloads: {
      updated: (status) => ({ kind: "status.updated", status }),
      removed: () => ({ kind: "status.removed" }),
    },
    view,
    inputs: (_sessionId, entry) => statusInputs(entry),
    departed: (sessionId) => {
      displayedStatus.delete(sessionId)
      return unheld(sessionId)
    },
    same: sameStatus,
  })
  const reproject = (sessionId: string, rereadContinuation = false): void => {
    void projection.run(sessionId, async () => {
      const entry = deps.sessionStore.get(sessionId)
      if (rereadContinuation && entry) continuation.delete(sessionId)
      projection.set(sessionId, entry === undefined ? await unheld(sessionId) : await projection.project(sessionId, entry, { fresh: true }))
    }).catch((error: unknown) => { recordBackgroundFailure(log, "status refresh", { sessionId }, error) })
  }
  const refresh = (sessionId: string): void => reproject(sessionId, true)
  // A cut shows outside the session's lane, which a store read can hold. The
  // end of its save, also a failed one, reads the stored status.
  const shownCuts = new WeakSet<Promise<void>>()
  const showCut = (sessionId: string): void => {
    const saving = deps.savingInterrupt(sessionId)
    const entry = deps.sessionStore.get(sessionId)
    const cut = entry && cutView(sessionId, entry)
    if (saving === undefined || cut === undefined) return
    projection.set(sessionId, cut)
    if (shownCuts.has(saving)) return
    shownCuts.add(saving)
    const saved = (): void => refresh(sessionId)
    void saving.then(saved, saved)
  }
  const unsubscribeCuts = deps.sessionStore.onChange((changed) => {
    for (const sessionId of changed ?? deps.sessionStore.allIds()) showCut(sessionId)
  }, "status-interrupts")
  const unsubscribeHandedOver = deps.handedOver.onChange(reproject)
  const unsubscribeProcessorHolds = deps.processorHolds.onHoldsChanged(reproject)
  const unsubscribeReplyWaits = deps.replyWaits.onChange((sessionId) => {
    replyWaitReads.delete(sessionId)
    reproject(sessionId)
  })
  const childRunFacts = installedChildSessionHistory().factTypes
  // A cut, resume, or child pause can land after the runner last changed.
  // A runner can also run and rest before its store update projects. Any
  // continuation evidence it still has must be invalidated by those facts.
  const unsubscribeStored = deps.onStored((facts) => {
    const changed = new Set<string>()
    for (const fact of facts) {
      const { sessionId, type } = fact
      if (changed.has(sessionId)) continue
      const entry = deps.sessionStore.get(sessionId)
      if (entry === undefined ? continuation.get(sessionId) !== true : !continuation.has(sessionId) && !readsContinuation(entryActivity(entry))) continue
      if (type === "session.created" || type === "session.lifecycle.changed" || type === "session.deleted"
        || fact.aggregateId === `workflow:${sessionId}` || childRunFacts.includes(type) || changesConversationContinuation(fact)) changed.add(sessionId)
    }
    for (const sessionId of changed) refresh(sessionId)
  })
  return {
    snapshot(sessionId) {
      // A snapshot delivers status too. Order it with updates and publish
      // differences so all clients retain the same settlement barrier.
      return projection.run(sessionId, async () => {
        const entry = deps.sessionStore.get(sessionId)
        // A snapshot also sees a capacity cell written without a companion fact.
        if (entry) continuation.delete(sessionId)
        const status = entry ? await projection.project(sessionId, entry) : await unheld(sessionId)
        projection.set(sessionId, status)
        return status
      })
    },
    refresh,
    dispose() {
      unsubscribeCuts()
      unsubscribeHandedOver()
      unsubscribeProcessorHolds()
      unsubscribeReplyWaits()
      unsubscribeStored()
      continuation.clear()
      displayedStatus.clear()
      replyWaitReads.clear()
      projection.dispose()
    },
  }
}

/** A store entry's commands and, after them, each command the keeper holds
 *  for the session, with its Stop, until a runner takes it over: an entry
 *  whose runner could not attach, or whose runner has not taken it yet,
 *  shows it too. The id of a command that its taker shows already is the
 *  taker's, while the keeper's row of it retires. */
function withKept(own: StatusView["activeBackgroundCommands"], kept: StatusView["activeBackgroundCommands"]): StatusView["activeBackgroundCommands"] {
  const owned = new Set(own.map((command) => command.toolUseId))
  const added = kept.filter((command) => !owned.has(command.toolUseId))
  return added.length === 0 ? own : [...own, ...added]
}

/** The status of a session no runner holds: the turn it shows
 *  (`presentedTurn`), running only the commands handed to it, which
 *  processor admission can hold, with no settlement barrier. Its stored
 *  reply waits stay listed: its next run registers them again. */
function unheldStatus(turn: Pick<StatusView, "activity" | "waitingOnBackgroundWork">, accumulatedActiveMs: number, handedOver: StatusView["activeBackgroundCommands"], processorHeldToolCallIds: readonly string[], replyWaits: readonly OpenReplyWaitView[], activityStartedAt: number | null): StatusView {
  return {
    ...turn,
    activityStartedAt,
    settledOutputPosition: null,
    connectionState: "connected",
    workingChildCount: 0,
    activeBackgroundCommands: handedOver,
    activeForegroundBashToolCallIds: [],
    processorHeldToolCallIds,
    startedAt: 0,
    streamingStartedAt: null,
    accumulatedActiveMs,
    compactionStartedAt: null,
    replyWaits: toReplyWaitViews(replyWaits),
  }
}

function statusView(sessionId: string, entry: SessionEntry, outputPosition: StatusProjectionDeps["outputPosition"], turn: Pick<StatusView, "activity" | "waitingOnBackgroundWork">, replyWaits: readonly OpenReplyWaitView[], activityStartedAt: number | null, processorHeldToolCallIds: readonly string[]): StatusView {
  return {
    ...turn,
    activityStartedAt,
    settledOutputPosition: turn.activity === "idle" ? outputPosition(sessionId) : null,
    ...entryStatus(entry),
    processorHeldToolCallIds,
    replyWaits: toReplyWaitViews(replyWaits),
  }
}

// A streaming run reads its status for each token update, so the count is read once for each list.
const workingChildren = new WeakMap<SessionEntry["awaitedWork"], number>()

// The store keeps all work for settlement and replacement. Reuse the client list
// across token updates: statusInputs compares the array by identity.
const clientCommands = new WeakMap<SessionEntry["activeBackgroundCommands"], StatusView["activeBackgroundCommands"]>()

function entryStatus(entry: SessionEntry): Omit<StatusView, "activity" | "waitingOnBackgroundWork" | "activityStartedAt" | "settledOutputPosition" | "replyWaits" | "processorHeldToolCallIds"> {
  let commands = clientCommands.get(entry.activeBackgroundCommands)
  if (!commands) {
    commands = entry.activeBackgroundCommands.filter(command => !isBackgroundScript(command.id))
    clientCommands.set(entry.activeBackgroundCommands, commands)
  }
  let children = workingChildren.get(entry.awaitedWork)
  if (children === undefined) {
    children = entry.awaitedWork.filter(isWorkingChild).length
    workingChildren.set(entry.awaitedWork, children)
  }
  return {
    connectionState: entry.connectionState,
    workingChildCount: children,
    activeBackgroundCommands: commands,
    activeForegroundBashToolCallIds: entry.activeForegroundBashToolCallIds,
    startedAt: entry.startedAt,
    streamingStartedAt: entry.streamingStartedAt,
    accumulatedActiveMs: entry.accumulatedActiveMs,
    compactionStartedAt: entry.compactionStartedAt,
    ...agentEnvironmentReading(entry.notices),
  }
}

/** The entry values a status reads. A session at rest has none: its status
 *  also reads its settled output position and the continuation a successor
 *  owes it, which no store change shows. Reply waits and handed-over
 *  commands derive the status again through their own change signals. */
function statusInputs(entry: SessionEntry): readonly unknown[] | undefined {
  const activity = entryActivity(entry)
  if (activity === "idle" || activity === "absent") return undefined
  return [activity, entry.waitingOnBackgroundWork, entry.activityStartedAt, ...Object.values(entryStatus(entry))]
}

function sameStatus(a: StatusView, b: StatusView): boolean {
  return a.activity === b.activity
    && a.activityStartedAt === b.activityStartedAt
    && a.settledOutputPosition === b.settledOutputPosition
    && a.connectionState === b.connectionState
    && a.workingChildCount === b.workingChildCount
    && a.waitingOnBackgroundWork === b.waitingOnBackgroundWork
    && sameBackgroundCommands(a.activeBackgroundCommands, b.activeBackgroundCommands)
    && sameIds(a.activeForegroundBashToolCallIds, b.activeForegroundBashToolCallIds)
    && sameIds(a.processorHeldToolCallIds, b.processorHeldToolCallIds)
    && a.startedAt === b.startedAt
    && a.streamingStartedAt === b.streamingStartedAt
    && a.accumulatedActiveMs === b.accumulatedActiveMs
    && a.compactionStartedAt === b.compactionStartedAt
    && a.environmentWait === b.environmentWait
    && a.environmentLabel === b.environmentLabel
    && sameIds(a.replyWaits.map((wait) => wait.sessionId), b.replyWaits.map((wait) => wait.sessionId))
}

function sameBackgroundCommands(a: StatusView["activeBackgroundCommands"], b: StatusView["activeBackgroundCommands"]): boolean {
  // Descriptor fields are constant per id, so the id list is the identity.
  return a === b || (a.length === b.length && a.every((command, index) => command.id === b[index]?.id))
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((id, index) => id === b[index]))
}
