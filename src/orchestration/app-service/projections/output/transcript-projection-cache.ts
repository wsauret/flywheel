import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { createSessionToolSummaryReader } from "../../../session/runtime-facts/module-tool-history.js"
import type { SessionToolHistoryReader, SessionToolHistorySnapshot, ToolHistorySummaries, ToolHistorySummary } from "../../../module-contract/module-seams.js"
import {
  SessionTranscriptProjection,
  type SessionTranscriptProjectionOptions,
  type TranscriptAuxiliarySnapshot,
  type SessionTranscriptReadView,
} from "../../../session/conversation/transcript/transcript-projection.js"
import type { IndexedTranscript } from "../../../session/conversation/transcript/branch-history-builder.js"
import { createToolResultDisplayMetaCursorReader, type IndexedGroupChildren, type ToolDisplaySource, type ToolResultDisplayMetaCatchUp, type ToolResultDisplayMetaCursorReader, type ToolChildRenderContext } from "../../../session/conversation/transcript/tool-result-meta.js"
import type { SessionEntry } from "../../../session-store/types.js"
import { runsWorkflowClock } from "../../../session-store/activity.js"
import { createAgentInputCursorReader, type AgentInputCursorReader } from "../../../session/agent-input/agent-input-projection.js"
import { isAgentInFlight, type AgentGroupBlock, type AnyBlock, type ToolEntry } from "../../../../infra/substrate/events/output-blocks.js"
import { singleLine } from "../../../../infra/substrate/output/tools/detail-helpers.js"
import { sessionDisplayName, type ReplayedSession } from "../../../session/metadata/schemas.js"
import { createChildExecutionCwdReader, readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import { projectToolUse, runFigures } from "../../../session/conversation/transcript/conversation-block-projection.js"
import { rawToolUseId } from "../../../../protocol/transcript/block-identity.js"
import { newestCall } from "../../../../infra/substrate/output/newest-call.js"
import { readSessionDurationsFromReader, type SessionDurationProjectionState } from "../../../session/runtime-facts/session-duration-projection.js"
import { createMicrotaskBatch, type MicrotaskBatch } from "../../../../infra/async/microtask-batch.js"
import { assignSubagentCard, ownSubagentCard, type OrderedSubagentCall, type SubagentCardAssignment, type SubagentCardCall } from "../../../session/conversation/transcript/subagent-card-ownership.js"
import { releaseConversationTreeProjection } from "../../../session/conversation/conversation-projection.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { memoizeSuccess } from "../../../../infra/async/success-memo.js"
import { ProjectionPageError } from "../../../../infra/substrate/projection/projection-pages.js"
import { WORKFLOW_GLYPH } from "../../../../protocol/client/work/glyphs.js"
import { messageSessionLabel } from "../../../../protocol/client/chat/message-sender.js"

/** Formats a proven session type for a message row. Workflow types carry the shared workflow marker. */
function messageSessionTypeLabel(type: string, workflow = false): string {
  const label = type.charAt(0).toUpperCase() + type.slice(1)
  return workflow ? `${WORKFLOW_GLYPH} ${label}` : label
}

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

/** What one unit of projection work reads once for all its blocks: the
 *  snapshot its cards read, taken when the first card needs it, the names
 *  of its rows, and the recorded active time of its cards' children in one
 *  read for the cards that ask together. */
interface ProjectionUnit extends SessionNames {
  snapshot(): Promise<CardSnapshot>
  readonly durations: MicrotaskBatch<string, SessionDurationProjectionState>
}

interface NamedSession {
  readonly session: ReplayedSession | null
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

interface ResidentSession {
  readonly sessionId: string
  /** The execution directory resolved for the access that created this resident. */
  readonly executionCwd: string
  readonly auxiliaryReaders: {
    readonly agentInput: AgentInputCursorReader
    readonly toolMeta: ToolResultDisplayMetaCursorReader
    readonly toolSummaries: SessionToolHistoryReader
  }
  /** Keyed by history scope and conversation id. */
  readonly projections: Map<string, { readonly conversationId: string; readonly projection: TranscriptProjection }>
  /** The subagent children whose residents this session's live cards keep. */
  readonly children: Set<string>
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
  /** The card fields of each subagent call, keyed by its source. A replay
   *  replaces the source of every tool that gained a fact, so an unchanged
   *  call is read from the store once, not on every live update. */
  const subagentCalls = new WeakMap<ToolDisplaySource, SubagentCardCall | Promise<SubagentCardCall>>()
  let disposePromise: Promise<void> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | undefined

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
    let query: Promise<{ resident: ResidentSession; auxiliary: TranscriptAuxiliarySnapshot }> | undefined
    function readSnapshot(): Promise<{ resident: ResidentSession; auxiliary: TranscriptAuxiliarySnapshot }> {
      query ??= getResident(sessionId, executionCwd).then((resident) => building(resident, async () => {
        const [agentInput, toolMeta, toolSummaries] = await Promise.all([
          resident.auxiliaryReaders.agentInput.replay(),
          resident.auxiliaryReaders.toolMeta.replay(),
          resident.auxiliaryReaders.toolSummaries.replay(),
        ])
        return { resident, auxiliary: { agentInput, toolMeta, toolSummaries } }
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
      if (disposePromise) throw new Error("Transcript projection cache is disposed")
      const key = `${historyScope}:${conversationId}`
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
        resident.auxiliaryReaders.toolSummaries.replay(),
        resident.auxiliaryReaders.toolMeta.replay(),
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
      durations: createMicrotaskBatch((childSessionIds) => readSessionDurationsFromReader(projectionReader, childSessionIds)),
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
      resident = {
        sessionId,
        executionCwd,
        auxiliaryReaders: {
          agentInput: createAgentInputCursorReader(projectionReader, sessionId),
          toolMeta: createToolResultDisplayMetaCursorReader(deps.reader, sessionId),
          toolSummaries: createSessionToolSummaryReader(projectionReader, sessionId),
        },
        projections: new Map(),
        children: new Set(),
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
    resident.auxiliaryReaders.toolSummaries.dispose()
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
    const rejected = results.find((result) => result.status === "rejected")
    if (rejected) throw rejected.reason
  }

  async function children(sessionId: string, parentToolUseId: string, context: ToolChildRenderContext): Promise<IndexedGroupChildren> {
    if (disposePromise) throw new Error("Transcript projection cache is disposed")
    const resident = await getResident(sessionId, context.executionCwd)
    const source = await building(resident, () => resident.auxiliaryReaders.toolMeta.replay())
    const indexed = source.children(parentToolUseId, context)
    await evict()
    return indexed
  }

  /** The card fields of a `subagent` call, read from the store once per source. */
  function subagentCall(meta: ToolResultDisplayMetaCatchUp, source: ToolDisplaySource): Promise<SubagentCardCall> | SubagentCardCall {
    return memoizeSuccess(subagentCalls, source, async () => {
      const tool = (await meta.readChild(source)).tool
      return {
        cardId: source.toolUseId,
        toolUseId: source.toolUseId,
        kind: tool.input?.kind,
        ...(typeof tool.input?.session_id === "string" ? { target: `flywheel://session/${tool.input.session_id}` } : {}),
        accepted: tool.status === "completed",
      }
    })
  }

  /** The assignment of the card of `subagent` call `toolUseId`. It reads that
   *  call and the calls of the session that its run or its input names,
   *  never another card's. Calls are in the order of their first fact: a
   *  call that names a session follows the dispatch that began it. */
  async function subagentAssignment(meta: ToolResultDisplayMetaCatchUp, summaries: ToolHistorySummaries, toolUseId: string): Promise<SubagentCardAssignment | undefined> {
    const subagentSource = (id: string) => {
      const source = meta.sources.get(id)
      return source?.toolName === "subagent" ? source : undefined
    }
    const own = subagentSource(toolUseId)
    if (!own) return undefined
    const { target } = await subagentCall(meta, own)
    const linkUri = summaries.get(toolUseId)?.linkUri ?? target
    const ids = new Set([toolUseId])
    if (linkUri !== undefined) {
      for (const id of meta.subagentTargets.get(linkUri) ?? []) ids.add(id)
      // The dispatch that began the session links it without naming it.
      const dispatch = target === undefined ? undefined : summaries.linking(linkUri).first
      if (dispatch) ids.add(dispatch.toolUseId)
    }
    const calls = new Map(await Promise.all([...ids].flatMap((id) => {
      const source = subagentSource(id)
      // SAFETY: a registered source has at least one position.
      return source ? [Promise.resolve(subagentCall(meta, source)).then((call): [string, OrderedSubagentCall] => [id, { ...call, order: source.positions[0]! }])] : []
    })))
    const cardsOf = (id: string) => {
      const call = calls.get(id)
      return call ? [call] : []
    }
    const [call] = cardsOf(toolUseId)
    return call && assignSubagentCard(call, { cardsOf, targeting: (link) => (meta.subagentTargets.get(link) ?? []).flatMap(cardsOf) }, summaries)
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
    if (session.kind === "chat") return { name, typeLabel: messageSessionTypeLabel("chat") }
    if (session.kind === "workflow-agent") return { name }
    if (session.kind === "workflow") return { name, typeLabel: messageSessionTypeLabel(session.workflowDefinitionId, true) }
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
        return building(resident, () => resident.auxiliaryReaders.toolSummaries.replay())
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

  /** The block as a client shows it: a card states its run, and every row
   *  names the sessions it reads by their titles. A running subagent card
   *  names its newest call as it reads it, so each name is read once. */
  async function projectBlock(sessionId: string, block: AnyBlock, unit: ProjectionUnit): Promise<AnyBlock> {
    if (block.kind !== "agentGroup" && !(block.kind === "tool" && block.name === "subagent")) return nameSessions(unit, block)
    const { resident, toolSummaries: toolSummarySnapshot, toolMeta: meta } = await unit.snapshot()
    const summaries = toolSummarySnapshot.summaries
    const toolUseId = block.kind === "agentGroup" ? block.toolUseId : rawToolUseId(block.id)
    let group: AnyBlock = block
    const source = meta.sources.get(toolUseId)
    const [tool, assignment] = await Promise.all([
      source ? meta.readChild(source).then((child) => child.tool) : undefined,
      subagentAssignment(meta, toolSummarySnapshot.summaries, toolUseId),
    ])
    const input = tool?.input
    // A workflow's launch is acknowledged at once, and no runtime event tells
    // the parent's builder what the workflow does next. The card states the
    // workflow's own state from its summary whatever state its stored copy
    // holds: a Resume continues a run whose copy settled as failed or
    // stopped, and only the summary reads the run as it is now.
    const workflowRun = block.kind === "agentGroup" && block.containerKind === "workflow" ? summaries.get(toolUseId) : undefined
    const run = assignment?.run ?? workflowRun
    if (block.kind === "tool" && (!assignment || !input)) return nameSessions(unit, block)
    if (assignment && input) {
      // The card states the figures its run's history measures.
      const measured = await toolSummarySnapshot.measure(assignment.run)
      const projected = projectToolUse({ type: "tool_use", id: toolUseId, name: "subagent", input }, block.id, block.timestamp, resident.executionCwd, measured, undefined, undefined)
      group = projected.kind === "agentGroup" ? ownSubagentCard(projected, assignment) : projected
    } else if (block.kind === "agentGroup" && workflowRun) {
      const live = workflowRun.memberSessionIds?.some(id => {
        const entry = deps.sessionStore.get(id)
        return entry !== undefined && runsWorkflowClock(entry)
      }) ?? false
      group = stateWorkflowCard(block, await toolSummarySnapshot.measure(workflowRun, live), live)
    }
    if (group.kind !== "agentGroup" || !group.linkUri?.startsWith("flywheel://session/")) return nameSessions(unit, group)
    const childSessionId = group.linkUri.slice("flywheel://session/".length)
    if (!isAgentInFlight(group.status)) {
      const linkUri = group.linkUri
      if (summaries.linking(linkUri).latest !== run) return nameSessions(unit, group)
      const duration = (await unit.durations(childSessionId)).accumulatedActiveMs
      return nameSessions(unit, duration > 0 ? { ...group, duration } : group)
    }
    const child = deps.sessionStore.get(childSessionId)
    resident.children.add(childSessionId)
    // The builder's and the history's figures are wall time or an earlier
    // run's time, so the card drops them and states only the child's clock.
    const { duration: _claimed, ...card } = group
    const live = { ...(await childActiveTime(unit, childSessionId, child)), ...(child ? { totalTokens: child.tokens } : {}) }
    // A workflow card draws its plan from its outline, never the tool calls
    // inside the workflow, so it reads no tool rows of the child.
    if (card.containerKind === "workflow") return { ...card, children: [], ...live }
    const childCwd = await childDirectory(childSessionId, resident.executionCwd)
    const indexed = (await ensureResident(childSessionId, childCwd).auxiliaryReaders.toolMeta.replay()).sessionActivity({
      executionCwd: childCwd, idSuffix: `#${group.id}`, presentation: "container",
    })
    const newest = indexed.blockCount > 0 ? await nameTarget(unit, await indexed.readBlock(0)) : undefined
    const activity = newest === undefined ? undefined : newestCall([newest])
    return {
      ...card,
      totalToolCount: indexed.totalCount,
      // The publisher indexes the newest call's named-session dependency here.
      // The wire projection removes this row; the card carries the activity selected above.
      children: newest === undefined ? [] : [newest],
      ...(activity === undefined ? {} : { activity }),
      ...live,
    }
  }

  /** A running card's time, from the child's own clock: the settled active
   *  time, and the start of the open episode only while the child streams.
   *  The child's header timer reads the same two figures, so the card and the
   *  child's own view agree. A child no runner holds has no open episode: its
   *  recorded active time is all there is, so the card never ticks from a
   *  start it does not know. */
  async function childActiveTime(unit: ProjectionUnit, childSessionId: string, child: { readonly accumulatedActiveMs: number; readonly streamingStartedAt: number | null } | undefined): Promise<{ duration?: number; activeStartedAt?: number }> {
    const duration = child?.accumulatedActiveMs ?? (await unit.durations(childSessionId)).accumulatedActiveMs
    return {
      ...(duration > 0 ? { duration } : {}),
      ...(child !== undefined && child.streamingStartedAt !== null ? { activeStartedAt: child.streamingStartedAt } : {}),
    }
  }

  return { read, createSessionReader, children, projector, projectGroupChildren, release, dispose }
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
