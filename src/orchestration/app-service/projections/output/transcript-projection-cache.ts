import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { workflowRunOwner } from "../../../module-contract/module-catalog.js"
import { createSessionToolSummaryReader, settledCardDuration } from "../../../session/runtime-facts/module-tool-history.js"
import type { SessionToolHistorySnapshot, ToolHistorySummary } from "../../../module-contract/module-seams.js"
import {
  SessionTranscriptProjection,
  type SessionTranscriptProjectionOptions,
  type TranscriptAuxiliarySnapshot,
  type SessionTranscriptReadView,
} from "../../../session/conversation/transcript/transcript-projection.js"
import type { IndexedTranscript } from "../../../session/conversation/transcript/branch-history-builder.js"
import { createToolResultDisplayMetaCursorReader, type IndexedGroupChildren, type ToolDisplaySource, type ToolResultDisplayMetaCatchUp, type ToolChildRenderContext } from "../../../session/conversation/transcript/tool-result-meta.js"
import type { SessionEntry } from "../../../session-store/types.js"
import { runsWorkflowClock } from "../../../session-store/activity.js"
import { createAgentInputCursorReader } from "../../../session/agent-input/agent-input-projection.js"
import { isAgentInFlight, type AgentGroupBlock, type AnyBlock, type PausedBy, type ToolEntry } from "../../../../infra/substrate/events/output-blocks.js"
import { singleLine } from "../../../../infra/substrate/output/tools/detail-helpers.js"
import { sessionDisplayName, type Session } from "../../../session/metadata/schemas.js"
import { createChildExecutionCwdReader, readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import { projectToolUse, runFigures } from "../../../session/conversation/transcript/conversation-block-projection.js"
import { resumeTarget } from "../../../../infra/substrate/output/tools/displays/process.js"
import { subagentCardAssignment, ownSubagentCard } from "../../../session/conversation/transcript/subagent-card-ownership.js"
import { newestCall } from "../../../../infra/substrate/output/newest-call.js"
import { readSessionDurationsFromReader } from "../../../session/runtime-facts/session-duration-projection.js"
import { createMicrotaskBatch } from "../../../../infra/async/microtask-batch.js"
import { releaseConversationTreeProjection } from "../../../session/conversation/conversation-projection.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { memoizeSuccess } from "../../../../infra/async/success-memo.js"
import { createReadQueue } from "../../../../infra/substrate/projection/read-queue.js"
import { ProjectionPageError } from "../../../../infra/substrate/projection/projection-pages.js"
import { parseSessionLink, parseWorkflowLink } from "../../../../protocol/client/session/session-links.js"
import { liveChildRun, liveWorkflowControl } from "../../../session/control/live-session-control.js"
import { messageSessionLabel } from "../../../../protocol/client/chat/message-sender.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"

/** Formats a proven session type for a message row. */
function messageSessionTypeLabel(type: string): string {
  return type.charAt(0).toUpperCase() + type.slice(1)
}

const MAX_CARD_INPUTS = 512
const MAX_CARD_INPUT_BYTES = 4096
const MAX_ENTRIES = 8
const IDLE_TTL_MS = 20 * 60 * 1000
const log = Log.create({ service: "transcript-projection-cache" })


/** Projects blocks as a client shows them, for one unit of projection work. */
type BlockProjector = (block: AnyBlock) => Promise<AnyBlock>

/** A session reader whose projector reads the snapshot its reads share. */
interface TranscriptReadView extends SessionTranscriptReadView {
  readonly projectBlock: BlockProjector
}

/** The state that the cards of one unit of projection work read. */
interface CardSnapshot {
  readonly resident: ResidentSession
  readonly toolMeta: ToolResultDisplayMetaCatchUp
  readonly toolSummaries: SessionToolHistorySnapshot
}

/** The session names of one unit of projection work: each named session's
 *  metadata, and the tool summaries of each session that launched one, read
 *  once for the unit. The summaries of the unit's own session are the ones
 *  its cards read. */
interface SessionNames {
  readonly metadata: Map<string, NamedSession | Promise<NamedSession>>
  toolSummaries(sessionId: string): SessionToolHistorySnapshot | Promise<SessionToolHistorySnapshot>
}

/** A unit reads its rows' names once and takes one snapshot at its first card. */
interface ProjectionUnit extends SessionNames {
  snapshot(): Promise<CardSnapshot>
}

interface NamedSession {
  readonly session: Session | null
}

interface TranscriptProjection {
  read(auxiliary?: TranscriptAuxiliarySnapshot): Promise<IndexedTranscript | null>
  dispose(): Promise<void>
}

interface TranscriptProjectionCacheDeps {
  readonly sessionStore: { get(sessionId: string): SessionEntry | undefined }
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly projectRoot: string
  readonly now?: () => number
  readonly maxEntries?: number
  readonly idleTtlMs?: number
  readonly createProjection?: (options: SessionTranscriptProjectionOptions) => TranscriptProjection
}

/** A block as the store states it, with what an interrupt would leave the
 *  card of a workflow run to state. */
interface StoredBlock {
  readonly block: AnyBlock
  readonly atInterrupt?: ToolHistorySummary["atInterrupt"]
}

/** A child's card as last projected while its run was in flight, the base of a cut. */
interface RunningCard extends Pick<StoredBlock, "atInterrupt"> {
  readonly card: AgentGroupBlock
  /** The card of the workflow's interrupt last shown. Every save of an
   *  interrupted agent asks for it again, so it folds once per interrupt. */
  cut?: { readonly by: PausedBy; readonly timestamp: number; readonly card: AgentGroupBlock }
}

interface SharedSnapshot extends TranscriptAuxiliarySnapshot {
  readonly queued: Map<string, Promise<IndexedTranscript | null>>
}

interface ResidentSession {
  readonly sessionId: string
  /** The execution directory resolved for the access that created this resident. */
  readonly executionCwd: string
  readonly auxiliaryReaders: {
    snapshot(): Promise<SharedSnapshot>
    duration(childSessionId: string): Promise<number>
    toolMeta(): Promise<ToolResultDisplayMetaCatchUp>
    toolSummaries(): Promise<SessionToolHistorySnapshot>
    dispose(): void
  }
  /** Keyed by history scope and conversation id. */
  readonly projections: Map<string, { readonly conversationId: string; readonly projection: TranscriptProjection }>
  /** The subagent children whose residents this session's live cards keep. */
  readonly children: Set<string>
  /** By row identity: a cut that still saves shows on it without a store read. */
  readonly runningCards: Map<string, RunningCard>
  lastAccess: number
  /** The reads building this resident now. */
  reads: number
}

export interface TranscriptProjectionCache {
  /** The shared live and retained row projection for one unit of work, such
   *  as one publish pass. Child operations and metrics come from the linked
   *  session, never parent-attributed copies. A row that names another
   *  session names it by that session's current display name. Every card of
   *  the unit reads one snapshot of the session's tool summaries and tool
   *  results, taken when the first card needs it, and the unit reads each
   *  named session once. A later unit takes a new projector, which reads
   *  what committed since. */
  projector(sessionId: string): BlockProjector
  /** The card of the session's row `identity` while a cut that still saves
   *  holds its child, else undefined. It reads live state alone, because the
   *  saved run reads as active until the save: the pause goes over the
   *  running card as last projected, and states what the saved interrupt
   *  states later. */
  cutCard(sessionId: string, identity: string): AgentGroupBlock | undefined
  /** The operations of a card, each named as a projector names a row. */
  projectGroupChildren(children: IndexedGroupChildren): IndexedGroupChildren
  read(sessionId: string, conversationId: string, executionCwd: string): Promise<IndexedTranscript | null>
  /** A reader whose conversations and projector share one resident and one
   *  auxiliary snapshot. The `session` scope reads the history that `read`
   *  reads; the default reads one conversation's own history. */
  createSessionReader(sessionId: string, executionCwd: string, historyScope?: "session" | "conversation"): TranscriptReadView
  children(sessionId: string, parentToolUseId: string, context: ToolChildRenderContext): Promise<IndexedGroupChildren>
  /** Drops the session's resident, the conversation trees it read, and the
   *  residents of the subagent children its cards kept, unless a child is
   *  itself in the session store. The owner of a runner calls it when the
   *  runner closes. A later read builds the session again. */
  release(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

/** A session in the session store keeps its resident until it leaves the
 * store and its owner releases it. Eight other residents bound retained
 * transcript block arrays, and the idle window avoids replay churn while a
 * user switches between recent sessions. A resident that a read builds is
 * kept until the read ends, and the end of a read counts as its access: a
 * cold read of a large session under load can pass a client's deadline, the
 * runtime finishes that read regardless, and the client's retry then finds
 * what the read built rather than starting it again. An unref'd timer ends
 * the idle window even when no read comes, so an idle resident never
 * outlives it by more than the timer's delay and never keeps the process
 * alive. Dropping a resident drops the conversation trees it read and its
 * children's residents with it. */
export function createTranscriptProjectionCache(deps: TranscriptProjectionCacheDeps): TranscriptProjectionCache {
  const projectionReader = deps.projectionReader
  const now = deps.now ?? (() => Date.now())
  const maxEntries = deps.maxEntries ?? MAX_ENTRIES
  const idleTtlMs = deps.idleTtlMs ?? IDLE_TTL_MS
  const createProjection = deps.createProjection ?? ((options) => new SessionTranscriptProjection(options))
  const residents = new Map<string, ResidentSession>()
  let disposePromise: Promise<void> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  // A source gets a new identity on every change or index rebuild. Keep only
  // the input used to draw its card, never the hydrated result. Across all
  // sessions this holds at most 2 MiB of serialized keys and inputs.
  const inputs = new Map<ToolDisplaySource, { [key: string]: unknown }>()
  async function cardInput(meta: ToolResultDisplayMetaCatchUp, source: ToolDisplaySource) {
    const known = inputs.get(source)
    if (known) return known
    const { tool } = await meta.readChild(source)
    const { input } = tool
    if (input && tool.inputBytes !== undefined && tool.inputBytes <= MAX_CARD_INPUT_BYTES && Buffer.byteLength(JSON.stringify([source, input])) <= MAX_CARD_INPUT_BYTES) {
      inputs.set(source, input)
      // SAFETY: A map over the limit has a first key.
      if (inputs.size > MAX_CARD_INPUTS) inputs.delete(inputs.keys().next().value!)
    }
    return input
  }

  /** Arms the one idle timer for the earliest resident that can expire. A
   *  resident in the session store is exempt, and it can leave the store
   *  without a call here, so while only such residents remain the timer
   *  looks again one idle window later. */
  function scheduleIdleSweep(): void {
    if (idleTimer !== undefined || disposePromise || residents.size === 0) return
    const at = now()
    let expiresAt = at + idleTtlMs
    for (const resident of residents.values()) {
      if (deps.sessionStore.get(resident.sessionId) === undefined) expiresAt = Math.min(expiresAt, resident.lastAccess + idleTtlMs)
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      const before = residents.size
      void evict().then(
        () => { if (residents.size < before) log.debug("idle transcript residents released", { released: before - residents.size, remaining: residents.size }) },
        (error: unknown) => { log.warn("idle transcript resident release failed", { error: errorMessage(error) }) },
      ).finally(scheduleIdleSweep)
    }, Math.max(0, expiresAt - at))
    idleTimer.unref?.()
  }

  async function read(sessionId: string, conversationId: string, executionCwd: string): Promise<IndexedTranscript | null> {
    return createSessionReader(sessionId, executionCwd, "session").readConversation(conversationId)
  }

  /** Every conversation the returned reader reads shares one resident and one
   *  auxiliary snapshot, taken at its first call. Nothing starts before that
   *  call, so a failure always reaches a caller that awaits it. */
  function createSessionReader(sessionId: string, executionCwd: string, historyScope: "session" | "conversation" = "conversation"): TranscriptReadView {
    if (disposePromise) throw new Error("Transcript projection cache is disposed")
    let query: Promise<{ resident: ResidentSession; auxiliary: SharedSnapshot }> | undefined
    function readSnapshot() {
      query ??= getResident(sessionId, executionCwd).then(async (resident) => ({
        resident, auxiliary: await building(resident, resident.auxiliaryReaders.snapshot),
      }))
      return query
    }
    /** A persisted page that fails its check discards the snapshot that
     *  read it, so the read runs once more on fresh snapshots. */
    async function readConversation(conversationId: string): Promise<IndexedTranscript | null> {
      try {
        return await readConversationOnce(conversationId)
      } catch (error) {
        if (!(error instanceof ProjectionPageError)) throw error
        query = undefined
        return readConversationOnce(conversationId)
      }
    }
    async function readConversationOnce(conversationId: string): Promise<IndexedTranscript | null> {
      const { resident, auxiliary } = await readSnapshot()
      const key = `${historyScope}:${conversationId}`
      // Match the exact snapshot, conversation and scope. Stop accepting
      // callers before the tree read starts, even on a failed read.
      let queued = auxiliary.queued.get(key)
      if (!queued) {
        queued = Promise.resolve().then(() => {
          auxiliary.queued.delete(key)
          return readTree(resident, auxiliary, conversationId, key)
        })
        auxiliary.queued.set(key, queued)
      }
      return queued
    }
    async function readTree(resident: ResidentSession, auxiliary: TranscriptAuxiliarySnapshot, conversationId: string, key: string) {
      if (disposePromise) throw new Error("Transcript projection cache is disposed")
      let held = resident.projections.get(key)
      if (!held) {
        held = { conversationId, projection: createProjection({ conversationId, sessionId, store: deps.reader, projectionReader, executionCwd: resident.executionCwd, auxiliarySource: "external", historyScope }) }
        resident.projections.set(key, held)
      }
      const projection = held.projection
      const history = await building(resident, () => projection.read(auxiliary))
      if (history === null) {
        try {
          await held.projection.dispose()
        } finally {
          if (resident.projections.get(key) === held) resident.projections.delete(key)
          releaseConversationTreeProjection(projectionReader, conversationId)
        }
      }
      await evict()
      return history
    }
    return {
      readAgentInput: async () => (await readSnapshot()).auxiliary.agentInput,
      readConversation,
      projectBlock: createProjector(sessionId, async () => {
        const { resident, auxiliary } = await readSnapshot()
        return { resident, toolMeta: auxiliary.toolMeta, toolSummaries: auxiliary.toolSummaries }
      }),
    }
  }

  function projector(sessionId: string): BlockProjector {
    if (disposePromise) throw new Error("Transcript projection cache is disposed")
    return createProjector(sessionId, async () => {
      const resident = ensureResident(sessionId, deps.projectRoot)
      const [toolSummaries, toolMeta] = await Promise.all([
        resident.auxiliaryReaders.toolSummaries(),
        resident.auxiliaryReaders.toolMeta(),
      ])
      return { resident, toolMeta, toolSummaries }
    })
  }

  /** Takes the snapshot when the first card needs it, so a unit of plain
   *  rows reads none. */
  function createProjector(sessionId: string, snapshot: () => Promise<CardSnapshot>): BlockProjector {
    let taken: Promise<CardSnapshot> | undefined
    const unitSnapshot = () => {
      taken ??= snapshot()
      return taken
    }
    const unit: ProjectionUnit = {
      ...sessionNames({ sessionId, snapshot: unitSnapshot }),
      snapshot: unitSnapshot,
    }
    return (block) => projectBlock(sessionId, block, unit)
  }

  async function getResident(sessionId: string, executionCwd: string): Promise<ResidentSession> {
    const existing = residents.get(sessionId)
    if (existing && existing.executionCwd !== executionCwd) await removeResident(existing)
    return ensureResident(sessionId, executionCwd)
  }

  /** The directory of each running child. */
  const childDirectory = createChildExecutionCwdReader(projectionReader)

  function ensureResident(sessionId: string, executionCwd: string): ResidentSession {
    let resident = residents.get(sessionId)
    if (!resident) {
      // These consumers read snapshots, not per-replay deltas. Share only
      // queued reads, never a capture that began before a caller asked.
      const input = createAgentInputCursorReader(projectionReader, sessionId)
      const meta = createToolResultDisplayMetaCursorReader(deps.reader, sessionId)
      const summaries = createSessionToolSummaryReader(projectionReader, sessionId)
      const results = createReadQueue(meta.replay).read
      const replay = createReadQueue(summaries.replay).read
      const durations = createMicrotaskBatch((ids: readonly string[]) => readSessionDurationsFromReader(projectionReader, ids))
      resident = {
        sessionId,
        executionCwd,
        auxiliaryReaders: {
          snapshot: createReadQueue(async (): Promise<SharedSnapshot> => {
            const [agentInput, toolMeta, toolSummaries] = await Promise.all([input.replay(), results(), replay()])
            return { agentInput, toolMeta, toolSummaries, queued: new Map() }
          }).read,
          toolMeta: results,
          toolSummaries: replay,
          duration: async (id) => (await durations(id)).accumulatedActiveMs,
          dispose: summaries.dispose,
        },
        projections: new Map(),
        children: new Set(),
        runningCards: new Map(),
        lastAccess: now(),
        reads: 0,
      }
      residents.set(sessionId, resident)
      scheduleIdleSweep()
    } else {
      touch(resident)
    }
    return resident
  }

  /** Marks the access of a resident the cache still holds. A read that ends
   *  after its resident was released never brings that resident back. */
  function touch(resident: ResidentSession): void {
    if (residents.get(resident.sessionId) !== resident) return
    resident.lastAccess = now()
    residents.delete(resident.sessionId)
    residents.set(resident.sessionId, resident)
  }

  /** Runs one read that builds `resident`, which eviction keeps until the
   *  read ends. The end of the read is the resident's access. */
  async function building<T>(resident: ResidentSession, work: () => Promise<T>): Promise<T> {
    touch(resident)
    resident.reads += 1
    try {
      return await work()
    } finally {
      resident.reads -= 1
      touch(resident)
    }
  }

  async function evict(): Promise<void> {
    const at = now()
    for (const [sessionId, resident] of residents) {
      const overCapacity = residents.size > maxEntries
      const idle = resident.lastAccess + idleTtlMs <= at
      if (!overCapacity && !idle) break
      if (resident.reads > 0 || deps.sessionStore.get(sessionId) !== undefined) continue
      await removeResident(resident)
    }
  }

  async function release(sessionId: string): Promise<void> {
    const resident = residents.get(sessionId)
    if (resident) await removeResident(resident)
  }

  /** Removes the resident before its projections settle, so a read that
   *  starts meanwhile builds a new one rather than reusing a disposed one. */
  async function removeResident(resident: ResidentSession): Promise<void> {
    if (residents.get(resident.sessionId) === resident) residents.delete(resident.sessionId)
    resident.auxiliaryReaders.dispose()
    const held = [...resident.projections.values()]
    resident.projections.clear()
    for (const { conversationId } of held) releaseConversationTreeProjection(projectionReader, conversationId)
    const finishedChildren = [...resident.children].flatMap((childSessionId) => {
      const child = residents.get(childSessionId)
      return child && deps.sessionStore.get(childSessionId) === undefined ? [child] : []
    })
    const results = await Promise.allSettled([
      ...held.map(({ projection }) => projection.dispose()),
      ...finishedChildren.map(removeResident),
    ])
    const rejected = results.find((result) => result.status === "rejected")
    if (rejected) throw rejected.reason
  }

  async function dispose(): Promise<void> {
    clearTimeout(idleTimer)
    idleTimer = undefined
    disposePromise ??= disposeResidents()
    return disposePromise
  }

  async function disposeResidents(): Promise<void> {
    const results = await Promise.allSettled([...residents.values()].map(removeResident))
    residents.clear()
    inputs.clear()
    const rejected = results.find((result) => result.status === "rejected")
    if (rejected) throw rejected.reason
  }

  async function children(sessionId: string, parentToolUseId: string, context: ToolChildRenderContext): Promise<IndexedGroupChildren> {
    if (disposePromise) throw new Error("Transcript projection cache is disposed")
    const resident = await getResident(sessionId, context.executionCwd)
    const source = await building(resident, resident.auxiliaryReaders.toolMeta)
    const indexed = source.children(parentToolUseId, context)
    await evict()
    return indexed
  }

  /** A row that names another session, a message by its sender or a message
   *  call by its recipient, names it by the session's title now, the name
   *  every other surface shows. The row was built with the name recorded at
   *  sending, which the model read, and which a quick title or a later rename
   *  can since have replaced. That name stands only when the session's
   *  metadata is gone, as for a deleted session. */
  async function currentSessionLabel(names: SessionNames, namedSessionId: string, recorded: string): Promise<{ readonly name: string; readonly typeLabel?: string }> {
    const { session } = await memoizeSuccess(names.metadata, namedSessionId, async () => ({ session: await readSessionMetadata(projectionReader, namedSessionId) }))
    if (!session) return { name: recorded }
    const name = sessionDisplayName({ id: namedSessionId, session })
    if (session.kind === "chat") return { name, typeLabel: "Session" }
    if (session.kind === "workflow-agent") return { name }
    const { parentSessionId, toolUseId } = session.launchedFrom
    if (toolUseId === undefined) return { name: recorded }
    const summary = (await names.toolSummaries(parentSessionId)).summaries.get(toolUseId)
    return summary?.agentType ? { name, typeLabel: messageSessionTypeLabel(summary.agentType) } : { name: recorded }
  }

  function sessionNames(own?: { readonly sessionId: string; readonly snapshot: () => Promise<CardSnapshot> }): SessionNames {
    const launchers = new Map<string, SessionToolHistorySnapshot | Promise<SessionToolHistorySnapshot>>()
    return {
      metadata: new Map(),
      toolSummaries: (sessionId) => memoizeSuccess(launchers, sessionId, async () => {
        if (sessionId === own?.sessionId) return (await own.snapshot()).toolSummaries
        const resident = ensureResident(sessionId, deps.projectRoot)
        return building(resident, resident.auxiliaryReaders.toolSummaries)
      }),
    }
  }

  async function nameTarget(names: SessionNames, row: ToolEntry): Promise<ToolEntry> {
    if (row.targetSessionId === undefined) return row
    const label = await currentSessionLabel(names, row.targetSessionId, row.presentation.detail)
    const detail = singleLine(messageSessionLabel(label.name, label.typeLabel)) || row.presentation.detail
    return detail === row.presentation.detail ? row : { ...row, presentation: { ...row.presentation, detail } }
  }

  async function nameSessions(names: SessionNames, block: AnyBlock): Promise<AnyBlock> {
    if (block.kind === "userMessage" && block.from) {
      const label = await currentSessionLabel(names, block.from.sessionId, block.from.name)
      return label.name === block.from.name && label.typeLabel === block.from.typeLabel ? block : { ...block, from: { ...block.from, ...label } }
    }
    if (block.kind === "tool") return nameTarget(names, block)
    if (block.kind === "agentGroup" && block.children.some((child) => child.targetSessionId !== undefined)) {
      return { ...block, children: await Promise.all(block.children.map((child) => nameTarget(names, child))) }
    }
    return block
  }

  /** The rows of one read of a card's operations name their sessions from
   *  one read of each. */
  function projectGroupChildren(indexed: IndexedGroupChildren): IndexedGroupChildren {
    const names = sessionNames()
    return { ...indexed, readBlock: async (index) => nameTarget(names, await indexed.readBlock(index)) }
  }

  function cutCard(sessionId: string, identity: string): AgentGroupBlock | undefined {
    const running = residents.get(sessionId)?.runningCards.get(identity)
    return running && (running.card.containerKind === "workflow" ? workflowCut(running) : subagentCut(running.card))
  }

  function subagentCut(shown: AgentGroupBlock): AgentGroupBlock | undefined {
    const childSessionId = parseSessionLink(shown.linkUri)?.sessionId
    const run = childSessionId === undefined ? undefined : liveChildRun(deps.reader, childSessionId)?.child
    if (childSessionId === undefined || run?.interruptedBy === undefined || run.parentToolCallId !== shown.toolUseId) return undefined
    return pausedCard(shown, run.interruptedBy, { duration: deps.sessionStore.get(childSessionId)?.accumulatedActiveMs })
  }

  /** A run's time, and the time of its phases, runs to the cut of its last
   *  agent. The run can show its interrupt before each agent's own clock
   *  stops, so an open clock counts to that cut too. */
  function workflowCut(running: RunningCard): AgentGroupBlock | undefined {
    const workflowId = parseWorkflowLink(running.card.linkUri)?.workflowId
    const interrupt = workflowId === undefined ? undefined : liveWorkflowControl(deps.reader, workflowId)?.unsavedInterrupt
    if (interrupt === undefined) return undefined
    const { by, timestamp } = interrupt
    if (running.cut?.by === by && running.cut.timestamp === timestamp) return running.cut.card
    const figures = running.atInterrupt?.(timestamp, (memberId) => {
      const entry = deps.sessionStore.get(memberId)
      return entry && Math.round(entry.accumulatedActiveMs + (entry.streamingStartedAt === null ? 0 : Math.max(0, timestamp - entry.streamingStartedAt)))
    })
    const card = pausedCard(running.card, by, figures ?? running.card)
    running.cut = { by, timestamp, card }
    return card
  }

  /** The block as a client shows it. A cut that still saves decides a child's
   *  card with no store read, so a client that opens the session meanwhile
   *  reads it too. */
  async function projectBlock(sessionId: string, block: AnyBlock, unit: ProjectionUnit): Promise<AnyBlock> {
    const cut = block.kind === "agentGroup" ? cutCard(sessionId, blockIdentity(block)) : undefined
    return cut ?? keepRunning(sessionId, await projectStoredBlock(sessionId, block, unit))
  }

  /** Keeps a child's card while its run is in flight, as the base of a cut.
   *  A read that a cut overtook can state the run between the two, so the
   *  card kept before the cut stays the base until the cut ends. */
  function keepRunning(sessionId: string, { block, atInterrupt }: StoredBlock): AnyBlock {
    if (block.kind !== "agentGroup") return block
    const identity = blockIdentity(block)
    const runningCards = residents.get(sessionId)?.runningCards
    if (!isAgentInFlight(block.status)) {
      runningCards?.delete(identity)
      return block
    }
    if (cutCard(sessionId, identity) === undefined) runningCards?.set(identity, { card: block, ...(atInterrupt === undefined ? {} : { atInterrupt }) })
    return cutCard(sessionId, identity) ?? block
  }

  /** The block as the store states it: a card states its run, and every row
   *  names the sessions it reads by their titles. A running subagent card
   *  names its newest call as it reads it, so each name is read once. */
  async function projectStoredBlock(sessionId: string, block: AnyBlock, unit: ProjectionUnit): Promise<StoredBlock> {
    if (block.kind !== "agentGroup" && !(block.kind === "tool" && resumeTarget(block))) return { block: await nameSessions(unit, block) }
    const { resident, toolSummaries: toolSummarySnapshot, toolMeta: meta } = await unit.snapshot()
    const summaries = toolSummarySnapshot.summaries
    const target = block.kind === "tool" ? block.targetSessionId : parseSessionLink(block.linkUri)?.sessionId
    const toolUseId = block.kind === "tool" ? block.id : block.toolUseId
    let group: AnyBlock = block
    let atInterrupt: StoredBlock["atInterrupt"]
    const workflow = block.kind === "agentGroup" && block.containerKind === "workflow"
    const callRun = workflow ? undefined : block.kind === "agentGroup" ? summaries.get(toolUseId)
      : summaries.linking(`flywheel://session/${target}`).first
    const assignment = callRun && subagentCardAssignment(callRun, block.id)
    const subagentRun = assignment?.run
    const source = subagentRun && meta.sources.get(subagentRun.toolUseId)
    const resume = subagentRun && block.id !== subagentRun.toolUseId
    const input = resume ? { action: "resume", process_id: target } : source && await cardInput(meta, source)
    // A workflow's launch is acknowledged at once, and no runtime event tells
    // the parent's builder what the workflow does next. The card states the
    // workflow's own state from its summary whatever state its stored copy
    // holds: a Resume continues a run whose copy settled as failed or
    // stopped, and only the summary reads the run as it is now.
    const workflowRun = workflow ? summaries.get(toolUseId) : undefined
    const run = subagentRun ?? workflowRun
    if (subagentRun && input) {
      // The card states the figures its run's history measures.
      const measured = await toolSummarySnapshot.measure(subagentRun)
      group = projectToolUse({ type: "tool_use", id: block.id, name: resume ? "process" : "subagent", input }, block.id, block.timestamp, resident.executionCwd, measured, undefined, undefined)
      if (group.kind === "agentGroup") group = ownSubagentCard(group, assignment)
    } else if (workflowRun && block.kind === "agentGroup") {
      const live = workflowRun.memberSessionIds?.some(id => {
        const entry = deps.sessionStore.get(id)
        return entry !== undefined && runsWorkflowClock(entry)
      }) ?? false
      const measured = await toolSummarySnapshot.measure(workflowRun, live)
      group = stateWorkflowCard(block, measured, live)
      atInterrupt = measured.atInterrupt
    }
    if (group.kind === "agentGroup" && group.copied) return { block: await copiedCard(group) }
    if (group.kind !== "agentGroup" || !group.linkUri?.startsWith("flywheel://session/")) return { block: await nameSessions(unit, group), ...(atInterrupt === undefined ? {} : { atInterrupt }) }
    const childSessionId = group.linkUri.slice("flywheel://session/".length)
    if (!isAgentInFlight(group.status)) {
      const duration = run && await settledCardDuration(run, summaries, resident.auxiliaryReaders.duration)
      return { block: await nameSessions(unit, duration ? { ...group, duration } : group) }
    }
    const child = deps.sessionStore.get(childSessionId)
    resident.children.add(childSessionId)
    // The builder's and the history's figures are wall time or an earlier
    // run's time, so the card drops them and states only the child's clock.
    const { duration: _claimed, ...card } = group
    const live = { ...(await childActiveTime(resident, childSessionId, child)), ...(child ? { totalTokens: child.tokens } : {}) }
    // A workflow card draws its plan from its outline, never the tool calls
    // inside the workflow, so it reads no tool rows of the child.
    if (card.containerKind === "workflow") return { block: { ...card, children: [], ...live } }
    const childCwd = await childDirectory(childSessionId, resident.executionCwd)
    const indexed = (await ensureResident(childSessionId, childCwd).auxiliaryReaders.toolMeta()).sessionActivity({
      executionCwd: childCwd, idSuffix: `#${group.id}`, presentation: "container",
    })
    const newest = indexed.blockCount > 0 ? await nameTarget(unit, await indexed.readBlock(0)) : undefined
    const activity = newest === undefined ? undefined : newestCall([newest])
    return { block: {
      ...card,
      totalToolCount: indexed.totalCount,
      // The publisher indexes the newest call's named-session dependency here.
      // The wire projection removes this row; the card carries the activity selected above.
      children: newest === undefined ? [] : [newest],
      ...(activity === undefined ? {} : { activity }),
      ...live,
    } }
  }

  /** A forked chat's copy of a card states its record, and adds nothing of the
   *  run as it is now but whether the link still opens it (ARCH-SESSIONS-057). */
  async function copiedCard(card: AgentGroupBlock): Promise<AgentGroupBlock> {
    const { linkUri, ...unlinked } = card
    const childSessionId = parseSessionLink(linkUri)?.sessionId
    const workflowId = parseWorkflowLink(linkUri)?.workflowId
    const exists = childSessionId !== undefined ? await readSessionMetadata(projectionReader, childSessionId) !== null
      : workflowId !== undefined && !await workflowRunOwner().deleted(projectionReader, workflowId)
    return exists ? card : unlinked
  }

  /** A running card's time, from the child's own clock: the settled active
   *  time, and the start of the open episode only while the child streams.
   *  The child's header timer reads the same two figures, so the card and the
   *  child's own view agree. A child no runner holds has no open episode: its
   *  recorded active time is all there is, so the card never ticks from a
   *  start it does not know. */
  async function childActiveTime(resident: ResidentSession, childSessionId: string, child: { readonly accumulatedActiveMs: number; readonly streamingStartedAt: number | null } | undefined): Promise<{ duration?: number; activeStartedAt?: number }> {
    const duration = child?.accumulatedActiveMs ?? await resident.auxiliaryReaders.duration(childSessionId)
    return {
      ...(duration > 0 ? { duration } : {}),
      ...(child !== undefined && child.streamingStartedAt !== null ? { activeStartedAt: child.streamingStartedAt } : {}),
    }
  }

  return { read, createSessionReader, children, projector, cutCard, projectGroupChildren, release, dispose }
}

/** A workflow card with the state and the counts its workflow's summary
 *  states. The summary reads only durable evidence, so a live turn of the
 *  workflow wins over a summary that still reads interrupted: a Resume
 *  records its continuation before the agent's first reply, and the card must
 *  not show the resumed agent as paused while it runs. The parent's builder
 *  never sees the workflow's own operations and tokens, so the card takes
 *  them from the summary in every state; a running card replaces them with
 *  the live run's. The stored copy can hold any state, also a card this
 *  projection stated before, so the card drops the pause, the failure, and
 *  the open episode's start it carried and states only the summary's. */
function stateWorkflowCard(card: AgentGroupBlock, run: ToolHistorySummary, live: boolean): AgentGroupBlock {
  const base = withoutState({ ...card, ...runFigures(run) })
  if (run.status === "error") return { ...base, status: "error", failure: run.failure }
  // A step can run while its workflow has no open episode, such as after a
  // Resume before the running commit. The card then states no start: the
  // wire schema rejects a start key that holds undefined.
  if (live && (run.status === "active" || run.status === "paused")) {
    return { ...base, status: "active", duration: run.duration ?? 0, ...(run.activeStartedAt === undefined ? {} : { activeStartedAt: run.activeStartedAt }) }
  }
  if (run.status === "paused") return { ...base, status: "paused", pausedBy: run.pausedBy }
  return { ...base, status: run.status }
}

/** The card of a child that `pausedBy` interrupted, with the figures of the cut. */
function pausedCard(shown: AgentGroupBlock, pausedBy: PausedBy, { duration, card }: Pick<AgentGroupBlock, "duration" | "card">): AgentGroupBlock {
  const { activity: _activity, duration: _running, ...held } = withoutState(shown)
  return { ...held, ...(duration ? { duration } : {}), ...(card === undefined ? {} : { card }), status: "paused", pausedBy }
}

/** The card without the details of its own state: who paused it, its
 *  failure, or the start of its open episode. */
function withoutState(stated: AgentGroupBlock): AgentGroupBlock {
  const { activeStartedAt: _activeStartedAt, ...card } = stated
  if (card.status === "paused") {
    const { pausedBy: _pausedBy, ...unpaused } = card
    return { ...unpaused, status: "pending" }
  }
  if (card.status === "error") {
    const { failure: _failure, ...unfailed } = card
    return { ...unfailed, status: "pending" }
  }
  return card
}
