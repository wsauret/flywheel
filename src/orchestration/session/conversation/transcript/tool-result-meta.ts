import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { openProjectionPages, ProjectionPageError, type ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { ToolEntry, WatchCommand } from "../../../../infra/substrate/events/output-blocks.js"
import { recordedWatchCommand } from "../../../../infra/substrate/output/projector/structured-output-state.js"
import { extractDisplayMeta, LIVE_TOOL_BODY_BYTES, resultDisplayText, resultReadContract, resultStatusMessage, resultTargetName, resultTextDigest, type ToolResultIdentity } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"
import { elideToolContentFact, hydrateToolContentFact } from "../../../../infra/substrate/store/tool-content-hydration.js"
import { InvariantViolation } from "../../../../infra/guards/invariant.js"
import { NO_CONTENT, resolveToolContentReference, TOOL_TEXT_SITES, type ContentResolver, type ToolTextSite } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { sanitizeExternalText } from "../../../../infra/substrate/output/control-characters.js"
import { canonicalize } from "../../../../infra/providers/canonical-name.js"
import { installedRuntimeInvocationTool } from "../../../module-contract/module-catalog.js"
import { getToolDisplay, isHiddenFromTranscript } from "../../../../infra/substrate/output/tools/tool-display-registry.js"
import { memoizeSuccess } from "../../../../infra/async/success-memo.js"
import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import { createMicrotaskBatch } from "../../../../infra/async/microtask-batch.js"
import { parseSessionRuntimeFact, parseStoredSessionRuntimeFact, type SessionRuntimeFact, type ToolContentReferenceFact } from "../../runtime-facts/session-runtime-event-types.js"
import { loadToolExecutionTimelineFromEvents, TOOL_EXECUTION_FACT_TYPES } from "../../runtime-facts/tool-execution-projection.js"
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js"
import { projectHistoricalContainerChild, projectHistoricalExecuteChild } from "./tool-child-presentation.js"
import type { ResultBodyDigests, RowResultMeta, ToolResultDisplayMeta } from "./tool-result-display-meta.js"
import { insertTool, toolIdAt, toolSourceTable, visiblePrefix, type Branches, type ToolSpan } from "./tool-source-index.js"

const TOOL_RESULT_DISPLAY_META_FACT_TYPES = ["tool.result.recorded", "tool.execution_output.recorded", "tool.background_command.recorded"] as const

/** The facts a tool's display source holds: its execution facts, and the
 *  background index record of a command it left running, which states when
 *  that command ended. */
const TOOL_DISPLAY_SOURCE_FACT_TYPES = [...TOOL_EXECUTION_FACT_TYPES, "tool.background_command.recorded"] as const

export interface ToolResultDisplayMetaCatchUp {
  /** Latest tool-execution fact position read from this session, or zero. */
  readonly position: number
  readonly sources: ReadonlyMap<string, ToolDisplaySource>
  /** The `subagent` calls whose input names each session link, in the order
   *  of their first fact, so a reader of a child's cards never enumerates
   *  every call. */
  readonly subagentTargets: ReadonlyMap<string, readonly string[]>
  /** Command identities only. Reading a notice never resolves the command's output. */
  readonly watchCommands: ReadonlyMap<string, WatchCommand>
  readonly childrenByParent: ReadonlyMap<string, readonly ToolDisplaySource[]>
  readonly parentPositions: ReadonlyMap<string, number>
  /** Latest insertion of a nested call. A result never changes row order. */
  readonly childLayoutPosition: number
  changedParentsSince(position: number): Iterable<string>
  /** Latest fact about a runtime workflow invocation of this session. */
  readonly runtimeInvocationPosition: number
  /** The runtime workflow invocations of `conversationId` that follow
   *  `entryId`, in the order of their first fact. */
  runtimeInvocationsAt(conversationId: string, entryId: string): RuntimeWorkflowInvocationSource[]
  /** The runtime workflow invocations of `conversationId` that a fact after
   *  `position` changed, in the order of their first change. */
  runtimeInvocationsChangedSince(conversationId: string, position: number): RuntimeWorkflowInvocationSource[]
  readMeta(source: ToolDisplaySource | undefined): Promise<ToolResultDisplayMeta | undefined>
  /** The result meta of an ordinary call with each text that `source.bodies`
   *  measures as its digest, read without those texts. */
  readRowMeta(source: ToolDisplaySource): Promise<RowResultMeta | undefined>
  /** One call, its display meta, and the full result text its terminal
   *  result fact recorded, which only a nested call carries. */
  readChild(source: ToolDisplaySource): Promise<{ tool: ToolExecutionEntry; meta: ToolResultDisplayMeta | undefined; content?: string }>
  /** Captures this parent revision. Counts and identities do not resolve content;
   * selected rows share materialization with every reader using the same context. */
  children(parentToolUseId: string, context: ToolChildRenderContext): IndexedToolChildren
  /** Ordinary operations owned by this session, without parent attribution. */
  sessionChildren(context: ToolChildRenderContext): IndexedToolChildren
  /** The same operation count, but only the newest visible row, including a call inside Code. */
  sessionActivity(context: ToolChildRenderContext): IndexedGroupChildren
}

/** Rendering identity comes from the selected parent, not from a conversation lookup. */
export interface ToolChildRenderContext {
  readonly executionCwd: string
  readonly idSuffix: string
  readonly presentation: "container" | "execute"
  readonly settledCount?: number
}

/** The operations of a card, indexed in display order. */
export interface IndexedGroupChildren {
  readonly totalCount: number
  readonly settledCount?: number
  readonly blockCount: number
  readBlock(index: number): ToolEntry | Promise<ToolEntry>
}

interface IndexedToolChildren extends IndexedGroupChildren {
  blockId(index: number): string
}

export interface ToolDisplaySource {
  readonly toolUseId: string
  /** Canonical tool name from the call's input fact. */
  readonly toolName?: string
  /** Workspace positions of this tool's execution facts. A source keeps
   *  positions, not facts, because tool inputs and results can be megabytes
   *  and a held transcript keeps every source of its session. */
  readonly positions: readonly number[]
  readonly position: number
  readonly parentToolUseId?: string
  readonly order?: number
  readonly visible: boolean
  /** Measured when their facts fold, so a row that omits them reads none. */
  readonly bodies?: ResultBodyDigests
}

/** Where a runtime workflow invocation's card goes: after its anchor entry. */
interface RuntimeInvocationOrigin {
  readonly parentConversationId: string
  readonly parentEntryId: string
  /** The position of the fact that placed the card. */
  readonly invokedAt: number
}

export interface RuntimeWorkflowInvocationSource extends ToolDisplaySource, RuntimeInvocationOrigin {}

export interface ToolResultDisplayMetaCursorReader {
  replay(): Promise<ToolResultDisplayMetaCatchUp>
  current(): ToolResultDisplayMetaCatchUp
}

export function createToolResultDisplayMetaCursorReader(
  reader: AsyncEventStateReadSurface,
  sessionId: string,
): ToolResultDisplayMetaCursorReader {
  const owner = toolSourceOwner(reader)
  let empty: ToolResultDisplayMetaCatchUp | undefined
  const sources = createToolResultDisplayMetaSetReader(reader)
  return {
    current: () => owner.indexes.get(sessionId)?.current() ?? (empty ??= createToolSourceIndex(reader, sessionId).current()),
    replay: async () => {
      // SAFETY: The set reader returns every requested session or rejects.
      return (await sources.replay([sessionId])).get(sessionId)!
    },
  }
}

/** The tool sources of many sessions, such as every child session a
 *  transcript's cards link. */
export interface ToolResultDisplayMetaSetReader {
  /** The sources of each named session, caught up through one position
   *  captured after the call. Replays run one at a time. */
  replay(sessionIds: Iterable<string>): Promise<ReadonlyMap<string, ToolResultDisplayMetaCatchUp>>
}

/** Catches up through one workspace-owned cursor. Different child subsets
 * share the same committed boundary and never form separate read groups.
 * The cursor starts where the owner was built, and a session's index seeds
 * from that session's own tool facts the first time a reader names it, so no
 * read or retained index covers a session that no reader asked about. */
export function createToolResultDisplayMetaSetReader(reader: AsyncEventStateReadSurface): ToolResultDisplayMetaSetReader {
  const owner = toolSourceOwner(reader)
  const open = (id: string) => openProjectionPages(reader, `tool-display-sources:${id}`, TOOL_SOURCE_PAGES_VERSION, { aggregateId: `session:${id}`, types: TOOL_DISPLAY_SOURCE_FACT_TYPES })
  return { replay: (sessionIds) => owner.lane.run(async () => {
    const ids = [...new Set(sessionIds)]
    if (ids.length === 0) return new Map()
    // Pages open before the cursor reads, so they never read past it.
    const pages = new Map(await Promise.all(ids.filter((id) => !owner.indexes.has(id)).map(async (id) => [id, await open(id)] as const)))
    const { changed, errors } = await owner.replay()
    const through = owner.getReadPosition()
    // The cursor defers content, so only the texts an index measures are read.
    const referenced = [...changed].flatMap(([id, events]) => owner.indexes.has(id) ? events.filter((event) => { const site = measuredSite(event); return site !== undefined && typeof site.text !== "string" }) : [])
    const changedContent = referenced.length > 0 ? await reader.contentFor(referenced) : NO_CONTENT
    for (const [id, events] of changed) {
      if (errors.has(id)) continue
      try { owner.indexes.get(id)?.fold(events, through, changedContent) } catch (error) {
        if (!(error instanceof ProjectionPageError)) throw error
        owner.invalidate(id)
      }
    }
    changed.clear()
    function seedBatch(batch: readonly string[], { facts, toolContent }: { facts: readonly (StoredFact | CorruptEventRowError)[]; toolContent: ContentResolver }, failed: string[]) {
      const seeds = new Map<string, StoredFact[]>()
      for (const fact of facts) {
        if (fact instanceof CorruptEventRowError) errors.set(fact.row.aggregateId.slice("session:".length), fact)
        else {
          const seed = seeds.get(fact.aggregateId)
          if (seed) seed.push(fact)
          else seeds.set(fact.aggregateId, [fact])
        }
      }
      for (const id of batch) {
        if (errors.has(id)) continue
        try {
          const index = createToolSourceIndex(reader, id, pages.get(id), () => {
            if (owner.indexes.get(id) === index) owner.invalidate(id)
          })
          index.fold(seeds.get(`session:${id}`) ?? [], through, toolContent)
          owner.indexes.set(id, index)
        } catch (error) {
          if (!(error instanceof ProjectionPageError)) throw error
          failed.push(id)
        }
      }
    }
    // One read for each group of sessions whose pages end at one position.
    async function restore([afterPosition, batch]: [number, string[]], failed: string[]) {
      const slice = afterPosition === through ? { facts: [], toolContent: NO_CONTENT } : await reader.readSlice({
        aggregateIds: batch.map((id) => `session:${id}`), types: TOOL_DISPLAY_SOURCE_FACT_TYPES, afterPosition, beforePosition: through + 1,
      }, true)
      seedBatch(batch, slice, failed)
    }
    // A session whose pages failed seeds again from its facts into the pages
    // that replace them, since the failure unpublished the damaged ones; a
    // second failure seeds it in memory only.
    for (let attempt = 0; ; attempt += 1) {
      const missing = ids.filter((id) => !owner.indexes.has(id) && !errors.has(id))
      if (missing.length === 0) break
      await Promise.all(missing.filter((id) => !pages.has(id)).map(async (id) => {
        const reopened = attempt < 2 ? await open(id) : undefined
        // Pages that another owner saved past this cursor would fold its later facts twice.
        pages.set(id, reopened && reopened.readPosition <= through ? reopened : undefined)
      }))
      const unseeded: string[] = []
      const groups = new Map<number, string[]>()
      for (const id of missing) {
        const after = pages.get(id)?.readPosition ?? 0
        if (!after) unseeded.push(id)
        else {
          const group = groups.get(after) ?? []
          group.push(id)
          groups.set(after, group)
        }
      }
      const failed: string[] = []
      await Promise.all([...groups].map((group) => restore(group, failed)))
      if (unseeded.length > 0) {
        seedBatch(unseeded, await reader.readSlice({
          aggregateIds: unseeded.map((id) => `session:${id}`), types: TOOL_DISPLAY_SOURCE_FACT_TYPES, beforePosition: through + 1,
        }, true), failed)
      }
      for (const id of failed) pages.delete(id)
    }
    return new Map(ids.map((id) => {
      const error = errors.get(id)
      if (error) throw error
      // SAFETY: Every requested session has been seeded or has a recorded error.
      return [id, owner.indexes.get(id)!.current()]
    }))
  }) }
}

function toolSourceOwner(reader: AsyncEventStateReadSurface) {
  return heldProjection(reader, "tool-display-sources", () => {
    const indexes = new Map<string, ToolSourceIndex>()
    return Object.assign(createEventProjection<{ changed: Map<string, StoredFact[]>; errors: Map<string, CorruptEventRowError> }>(reader, {
      aggregatePrefix: "session:",
      factTypes: TOOL_DISPLAY_SOURCE_FACT_TYPES,
      initialState: () => ({ changed: new Map(), errors: new Map() }),
      seed: async () => ({ state: { changed: new Map(), errors: new Map() }, position: await reader.capturePosition() }),
      reduce: (state, event) => {
        const id = event.aggregateId.slice("session:".length)
        const events = state.changed.get(id) ?? []
        events.push(event)
        state.changed.set(id, events)
        return state
      },
      reduceCorruptRow: (state, error) => {
        state.errors.set(error.row.aggregateId.slice("session:".length), error)
        return state
      },
    }), {
      lane: createOrderedLane(),
      indexes,
      /** Drops a session whose snapshot failed a lazy page read. Its next
       *  replay seeds it again from its facts into new pages. */
      invalidate(sessionId: string) {
        indexes.delete(sessionId)
      },
    })
  })
}

/** One session's tool sources, folded from the facts its owner reads. */
interface ToolSourceIndex {
  current(): ToolResultDisplayMetaCatchUp
  /** Folds the new tool facts selected by the workspace cursor, with the
   *  content that measures their texts. */
  fold(events: readonly StoredFact[], through: number, toolContent: ContentResolver): void
}

/** The format of a session's persisted tool sources. It survives builds, so
 *  a change to what a source holds, to row order, or to how a call's
 *  visibility or canonical name derives from its input fact needs a new
 *  version. 6: the `subagent` calls that name each session are indexed. */
const TOOL_SOURCE_PAGES_VERSION = 6

interface ViewTables {
  readonly sources: Pick<ReadonlyMap<string, ToolDisplaySource>, "get">
  readonly branches: Branches
}

interface ParentViews {
  tables: ViewTables
  readonly views: Map<string, IndexedToolChildren>
}

interface SourceManifest {
  sessionRoot?: ToolSpan
  newestVisibleId?: string
  runtimeInvocationPosition: number
  childLayoutPosition: number
}

function createToolSourceIndex(reader: AsyncEventStateReadSurface, sessionId: string, pages?: ProjectionPages, invalidate = () => {}): ToolSourceIndex {
  const open = <T>(name: string) => toolSourceTable(pages?.map<T>(name), invalidate)
  const sources = open<ToolDisplaySource>("sources")
  const subagentTargets = open<readonly string[]>("agent-targets")
  const watchCommands = open<WatchCommand>("watches")
  const parents = open<ToolSpan>("parents")
  const branches = open<readonly ToolSpan[]>("branches")
  const changes = open<{ parent: string; previous: number }>("changes")
  const parentPositions = open<number>("positions")
  const invocations = open<RuntimeInvocationOrigin>("invocations")
  // The invocations that follow each anchor entry, and each fact about an
  // invocation linked to the one before, as `changes` links insertions.
  const anchors = open<readonly string[]>("invocation-anchors")
  const invocationChanges = open<{ toolUseId: string; previous: number }>("invocation-changes")
  const childBodies = new WeakMap<ToolDisplaySource, Map<string, ToolEntry | Promise<ToolEntry>>>()
  // The views of a parent in the newest snapshot stay the same objects until a
  // fact about one of its calls. Until then they read the live tables, so they
  // hold no revision; that fact binds them to the revision they showed.
  const live: ViewTables = { sources, branches }
  const parentViews = new WeakMap<ToolSpan, ParentViews>()
  let publications = 0
  let position = pages?.position ?? 0
  let { sessionRoot, newestVisibleId, runtimeInvocationPosition, childLayoutPosition } = pages?.manifest<SourceManifest>() ?? { runtimeInvocationPosition: 0, childLayoutPosition: 0 }

  const readEvents = createSourceFactReader(reader, sessionId, "eager")
  const readElidedEvents = createSourceFactReader(reader, sessionId, "deferred")
  const materializers = {
    async readMeta(source: ToolDisplaySource | undefined) {
      if (!source) return undefined
      const events = await readEvents(source)
      const meta = readToolResultDisplayMetaFromEvents(events.filter(isDisplayMetaEvent), NO_CONTENT).get(source.toolUseId)
      const input = events.find((event) => event.type === "tool.input.completed" || event.type === "tool.runtime_invocation.recorded")
      const inputFact = input ? salvageStoredDisplayFact(input) : undefined
      const workflowInput = inputFact?.type === "tool.runtime_invocation.recorded"
        || (inputFact?.type === "tool.input.completed" && canonicalize(inputFact.payload.toolName) === installedRuntimeInvocationTool().name)
      if (!workflowInput) return meta
      const result = events.findLast((event) => event.type === "tool.result.recorded")
      const fact = result ? salvageToolResultDisplayFact(result) : undefined
      if (fact?.type !== "tool.result.recorded") return meta
      const displayContent = resultDisplayText(fact.payload.details)
      return { ...meta, terminalOutcome: fact.payload.outcome, ...(displayContent !== undefined ? { displayContent: sanitizeExternalText(displayContent) } : {}) }
    },
    async readRowMeta(source: ToolDisplaySource): Promise<RowResultMeta | undefined> {
      const { display, output, unmeasured } = source.bodies ?? {}
      if (unmeasured || (!display && !output)) return materializers.readMeta(source)
      // Each stored text the meta shows has its digest, which stands for it.
      // A result whose only meta is its display text leaves no meta without that text.
      const meta = readToolResultDisplayMetaFromEvents((await readElidedEvents(source)).filter(isDisplayMetaEvent), NO_CONTENT).get(source.toolUseId)
      return { ...meta, ...(display ? { displayContent: display } : {}), ...(output ? { executionOutput: output } : {}) }
    },
    async readChild(source: ToolDisplaySource) {
      const events = await readEvents(source)
      const tool = loadToolExecutionTimelineFromEvents(events)[0]
      if (!tool) throw new Error(`Missing tool input for ${source.toolUseId}`)
      const meta = readToolResultDisplayMetaFromEvents(events.filter(isDisplayMetaEvent), NO_CONTENT).get(source.toolUseId)
      const result = events.find((event) => event.id === tool.resultEventId)
      const fact = result ? salvageToolResultDisplayFact(result) : undefined
      return { tool, meta, ...(fact?.type === "tool.result.recorded" && fact.payload.content !== undefined ? { content: fact.payload.content } : {}) }
    },
  }
  function snapshot(): ToolResultDisplayMetaCatchUp {
    const publication = ++publications
    const capturedParents = parents.publish()
    const capturedSources = sources.publish()
    const nodes = branches.publish()
    const layout = changes.publish()
    const capturedParentPositions = parentPositions.publish()
    const capturedInvocations = invocations.publish()
    const capturedAnchors = anchors.publish()
    const invocationLog = invocationChanges.publish()
    const layoutPosition = childLayoutPosition
    const invocationPosition = runtimeInvocationPosition
    // SAFETY: Every fact about an invocation registers its source, and the
    // placing fact its origin, before any snapshot names it.
    const invocationSource = (toolUseId: string): RuntimeWorkflowInvocationSource => ({ ...capturedSources.get(toolUseId)!, ...capturedInvocations.get(toolUseId)! })
    const root = sessionRoot
    const newest = newestVisibleId
    const own: ParentViews = { tables: { sources: capturedSources, branches: nodes }, views: new Map() }
    let lists: Map<string, readonly ToolDisplaySource[]> | undefined
    const indexChildren = (group: ToolSpan | undefined, context: ToolChildRenderContext, nestedHeader = false, limit?: number, holder = own): IndexedToolChildren => {
        const bodyKey = JSON.stringify([context.executionCwd, context.idSuffix, context.presentation, nestedHeader])
        const viewKey = JSON.stringify([group?.id, group?.count, bodyKey, context.settledCount, limit])
        const cached = holder.views.get(viewKey)
        if (cached) return cached
        const totalCount = group ? Math.min(group.count, limit ?? group.count) : 0
        const blockCount = group ? visiblePrefix(holder.tables.branches, group, totalCount) : 0
        const idAt = (index: number) => {
          if (!group || !Number.isInteger(index) || index < 0 || index >= blockCount) throw new Error("Group child index is out of bounds")
          return toolIdAt(holder.tables.branches, group, index, "visible")
        }
        const indexed: IndexedToolChildren = {
          totalCount, blockCount,
          ...(context.settledCount !== undefined ? { settledCount: context.settledCount } : {}),
          blockId: (index) => `tool:${idAt(index)}${context.idSuffix}`,
          readBlock(index) {
            // SAFETY: A call enters the order after its source is registered.
            const source = holder.tables.sources.get(idAt(index))!
            let bodies = childBodies.get(source)
            if (!bodies) {
              bodies = new Map()
              childBodies.set(source, bodies)
            }
            return memoizeSuccess(bodies, bodyKey, async () => {
              const { tool, meta, content } = await materializers.readChild(source)
              const child = context.presentation === "execute"
                ? projectHistoricalExecuteChild(tool, context.executionCwd, meta, content)
                : projectHistoricalContainerChild(tool, context.executionCwd, meta, nestedHeader)
              return context.idSuffix ? { ...child, id: `${child.id}${context.idSuffix}` } : child
            })
          },
        }
        holder.views.set(viewKey, indexed)
        return indexed
    }
    return {
      position,
      sources: capturedSources,
      subagentTargets: subagentTargets.publish(),
      watchCommands: watchCommands.publish(),
      get childrenByParent() {
        lists ??= new Map([...capturedParents].map(([parent, group]) => [parent, Array.from({ length: group.count }, (_, i) => {
          // SAFETY: The order contains only ids of registered sources.
          return capturedSources.get(toolIdAt(nodes, group, i, "count"))!
        })]))
        return lists
      },
      parentPositions: capturedParentPositions,
      childLayoutPosition: layoutPosition,
      changedParentsSince(after) {
        const changed = new Set<string>()
        for (let at = layoutPosition; at > after && at > 0;) {
          // SAFETY: Each insertion links to the prior insertion in this session.
          const { parent, previous } = layout.get(String(at))!
          changed.add(parent)
          at = previous
        }
        return changed
      },
      runtimeInvocationPosition: invocationPosition,
      runtimeInvocationsAt: (conversationId, entryId) => (capturedAnchors.get(entryId) ?? []).flatMap((toolUseId) => {
        const origin = capturedInvocations.get(toolUseId)
        return origin?.parentConversationId === conversationId && origin.parentEntryId === entryId ? [invocationSource(toolUseId)] : []
      }),
      runtimeInvocationsChangedSince(conversationId, after) {
        const changed: string[] = []
        for (let at = invocationPosition; at > after && at > 0;) {
          // SAFETY: Each change links to the prior change in this session.
          const { toolUseId, previous } = invocationLog.get(String(at))!
          changed.push(toolUseId)
          at = previous
        }
        return [...new Set(changed.toReversed())].map(invocationSource).filter((source) => source.parentConversationId === conversationId)
      },
      ...materializers,
      children: (parentToolUseId, context) => {
        const group = capturedParents.get(parentToolUseId)
        // An older snapshot no longer matches the live tables.
        if (!group || publication !== publications) return indexChildren(group, context)
        let holder = parentViews.get(group)
        if (!holder) {
          holder = { tables: live, views: new Map() }
          parentViews.set(group, holder)
        }
        return indexChildren(group, context, false, undefined, holder)
      },
      sessionActivity: (context) => ({
        ...indexChildren(newest === undefined ? undefined : { id: newest, count: 1, visible: 1, last: 0 }, context,
          newest !== undefined && capturedSources.get(newest)?.parentToolUseId !== undefined),
        totalCount: root?.count ?? 0,
      }),
      sessionChildren: (context) => indexChildren(root, context, false, context.settledCount),
    }
  }
  let current = snapshot()
  function fold(events: readonly StoredFact[], through: number, toolContent: ContentResolver): void {
      if (events.length === 0) return
      const shown: ViewTables = { sources: sources.published(), branches: branches.published() }
      for (const event of events) {
        position = event.position
        const fact = salvageStoredDisplayFact(event)
        if (!fact) continue
        const toolUseId = fact.payload.toolUseId
        if (fact.type === "tool.background_command.recorded" && fact.payload.watch) watchCommands.set(toolUseId, recordedWatchCommand(fact.payload))
        const previous = sources.get(toolUseId)
        const startsRuntimeInvocation = fact.type === "tool.runtime_invocation.recorded"
        const initial = previous?.order !== undefined
          ? {}
          : startsRuntimeInvocation
            ? { order: event.timestamp, toolName: installedRuntimeInvocationTool().name, visible: true }
            : fact.type === "tool.input.completed" || fact.type === "tool.validation.failed"
              ? {
                  order: event.timestamp,
                  toolName: canonicalize(fact.payload.toolName),
                  visible: !isHiddenFromTranscript(getToolDisplay(canonicalize(fact.payload.toolName)), "input" in fact.payload ? fact.payload.input : undefined),
                  ...(fact.payload.parentToolUseId ? { parentToolUseId: fact.payload.parentToolUseId } : {}),
                }
              : {}
        const bodies = measuredBodies(previous?.bodies, event, toolContent)
        const { bodies: _measured, ...kept } = previous ?? {}
        const source: ToolDisplaySource = {
          toolUseId, visible: false, ...kept, positions: [...(previous?.positions ?? []), event.position], position,
          ...initial, ...(bodies ? { bodies } : {}),
        }
        const viewed = source.parentToolUseId === undefined ? undefined : parents.get(source.parentToolUseId)
        const holder = viewed && parentViews.get(viewed)
        if (viewed && holder) {
          holder.tables = shown
          parentViews.delete(viewed)
        }
        sources.set(toolUseId, source)
        const target = "toolName" in initial && initial.toolName === "subagent" && "input" in fact.payload ? fact.payload.input?.session_id : undefined
        if (typeof target === "string") {
          const linkUri = `flywheel://session/${target}`
          subagentTargets.set(linkUri, [...subagentTargets.get(linkUri) ?? [], toolUseId])
        }
        // Only a newly placed call advances the header. A late result can
        // refine that row, but never moves an earlier call to the front.
        if (previous?.order === undefined && source.order !== undefined) {
          const parent = source.parentToolUseId
          // Nested calls use timestamp order. Session operations follow first
          // source registration, even when an output preceded the input.
          // SAFETY: A registered source has at least one position.
          const call = { id: toolUseId, count: 1, visible: Number(source.visible), last: parent ? source.order : source.positions[0]! }
          if (parent) {
            parents.set(parent, insertTool(branches, parents.get(parent), call, position))
            changes.set(String(position), { parent, previous: childLayoutPosition })
            childLayoutPosition = position
          } else sessionRoot = insertTool(branches, sessionRoot, call, position)
          if (source.visible && source.toolName !== "code" && (!parent || sources.get(parent)?.toolName === "code")) {
            newestVisibleId = toolUseId
          }
        }
        if (startsRuntimeInvocation) {
          const { parentConversationId, parentEntryId } = fact.payload
          const anchored = anchors.get(parentEntryId) ?? []
          if (!anchored.includes(toolUseId)) anchors.set(parentEntryId, [...anchored, toolUseId])
          invocations.set(toolUseId, { parentConversationId, parentEntryId, invokedAt: position })
        }
        if (startsRuntimeInvocation || invocations.get(toolUseId)) {
          invocationChanges.set(String(position), { toolUseId, previous: runtimeInvocationPosition })
          runtimeInvocationPosition = position
        }
        if (source.parentToolUseId) parentPositions.set(source.parentToolUseId, position)
      }
      current = snapshot()
      pages?.save(position, through, { sessionRoot, newestVisibleId, runtimeInvocationPosition, childLayoutPosition } satisfies SourceManifest)
  }
  return { current: () => current, fold }
}


/** The state Worker's row bound for one page. */
const SOURCE_READ_POSITIONS = 256

/** Reads the hydrated facts of tool sources. Every source requested in one
 *  synchronous pass shares one batch, so a transcript page that asks for its
 *  rows together costs one paged read for each 256 positions, not one state
 *  round trip for each row. */
function createSourceFactReader(reader: AsyncEventStateReadSurface, sessionId: string, content: "eager" | "deferred"): (source: ToolDisplaySource) => Promise<StoredFact[]> {
  const aggregateId = `session:${sessionId}`

  // A page bounds rows and bytes, so one batch of large tool facts never
  // exceeds the response budget of a single exact read.
  async function readPositions(positions: readonly number[], upperPosition: number): Promise<StoredFact[]> {
    const facts: StoredFact[] = []
    let afterPosition = 0
    while (true) {
      const page = await reader.readPage({ aggregateId, positions }, upperPosition, afterPosition, false, content)
      for (const fact of page.facts) {
        if (!(fact instanceof Error)) facts.push(content === "eager" ? hydrateToolContentFact(fact, page.toolContent) : elideToolContentFact(fact))
      }
      if (page.continuationPosition === null) return facts
      afterPosition = page.continuationPosition
    }
  }

  return createMicrotaskBatch(async (sources: readonly ToolDisplaySource[]) => {
    const positions = [...new Set(sources.flatMap((source) => source.positions))].sort((a, b) => a - b)
    const byPosition = new Map<number, StoredFact>()
    await Promise.all(Array.from({ length: Math.ceil(positions.length / SOURCE_READ_POSITIONS) }, async (_, page) => {
      const chunk = positions.slice(page * SOURCE_READ_POSITIONS, (page + 1) * SOURCE_READ_POSITIONS)
      // SAFETY: Math.ceil makes every chunk non-empty.
      for (const fact of await readPositions(chunk, chunk.at(-1)!)) byPosition.set(fact.position, fact)
    }))
    return new Map(sources.map((source) => [source, source.positions.flatMap((at) => byPosition.get(at) ?? [])]))
  })
}

type ToolDisplayFact = Extract<SessionRuntimeFact | ToolContentReferenceFact, { type: (typeof TOOL_DISPLAY_SOURCE_FACT_TYPES)[number] }>

function salvageStoredDisplayFact(event: StoredFact): ToolDisplayFact | undefined {
  try {
    return parseProjectionFact(event, (value) => parseStoredSessionRuntimeFact<ToolDisplayFact>(value))
  } catch {
    return undefined
  }
}

const DISPLAY_META_FACT_TYPE_SET: ReadonlySet<string> = new Set(TOOL_RESULT_DISPLAY_META_FACT_TYPES)

function isDisplayMetaEvent(event: StoredFact): boolean {
  return DISPLAY_META_FACT_TYPE_SET.has(event.type)
}

function readToolResultDisplayMetaFromEvents(events: readonly StoredFact[], toolContent: ContentResolver): Map<string, ToolResultDisplayMeta> {
  const meta = new Map<string, ToolResultDisplayMeta>()
  applyToolResultMetaEvents(events, toolContent, meta)
  return meta
}

export async function readToolResultDisplayMeta(reader: AsyncEventStateReadSurface, sessionId: string): Promise<Map<string, ToolResultDisplayMeta>> {
  const slice = await reader.readSlice({ aggregateId: `session:${sessionId}`, types: TOOL_RESULT_DISPLAY_META_FACT_TYPES })
  return readToolResultDisplayMetaFromEvents(
    slice.facts.filter((fact): fact is StoredFact => !(fact instanceof Error)),
    slice.toolContent,
  )
}

function applyToolResultMetaEvents(
  events: readonly StoredFact[],
  toolContent: ContentResolver,
  toolResultMeta: Map<string, ToolResultDisplayMeta>,
): void {
  for (const stored of events) {
    // Hydrate outside the salvage try/catch: a reference that cannot resolve
    // is a substrate invariant and must throw, never degrade to a skip.
    const event = hydrateToolContentFact(stored, toolContent)
    const fact = salvageToolResultDisplayFact(event)
    if (!fact) continue
    if (fact.type === "tool.execution_output.recorded") {
      const previous = toolResultMeta.get(fact.payload.toolUseId)
      toolResultMeta.set(fact.payload.toolUseId, {
        ...previous,
        executionOutput: fact.payload.output,
        ...(fact.version === 3 && fact.payload.mutationEvidence !== undefined ? { mutationEvidence: fact.payload.mutationEvidence } : {}),
      })
      continue
    }
    if (fact.type === "tool.background_command.recorded") {
      if (fact.payload.watch || fact.payload.state === "settled") toolResultMeta.set(fact.payload.toolUseId, {
        ...toolResultMeta.get(fact.payload.toolUseId),
        ...(fact.payload.watch ? { watchCommand: recordedWatchCommand(fact.payload) } : {}),
        ...(fact.payload.state === "settled" ? { endedAt: fact.payload.settledAtMs } : {}),
      })
      continue
    }
    if (fact.type !== "tool.result.recorded") continue
    const previous = toolResultMeta.get(fact.payload.toolUseId)
    const identity = { source: fact.type, toolUseId: fact.payload.toolUseId }
    const targetName = resultTargetName(fact.payload.details)
    const statusMessage = resultStatusMessage(fact.payload.details)
    const displayContent = resultDisplayText(fact.payload.details)
    const generic: ToolResultDisplayMeta = {
      ...(fact.payload.outcome === "ok"
        ? {
            ...extractDisplayMeta(fact.payload.details, identity),
            ...(displayContent !== undefined ? { displayContent } : {}),
            ...(statusMessage !== undefined ? { statusMessage } : {}),
            ...(resultReadContract(fact.payload.details) ? { contractRead: true as const } : {}),
          }
        : failedResultEvidence(fact.payload.details, identity)),
      ...(targetName !== undefined ? { targetName } : {}),
    }
    if (Object.keys(generic).length === 0) continue
    toolResultMeta.set(fact.payload.toolUseId, { ...previous, ...generic })
  }
}

/** What a failed result still proves: an agent's failure display, and the
 *  edits a shell command landed before it failed, since a timed-out `mutates`
 *  command still publishes its changes. A failed direct edit published
 *  nothing, so its details carry no mutation, conflict markers, or refused changes. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the recorded tool_result details of a stored fact, which `extractDisplayMeta` decodes
function failedResultEvidence(details: unknown, identity: ToolResultIdentity): ToolResultDisplayMeta {
  const { agentFailure, mutationEvidence } = extractDisplayMeta(details, identity)
  return {
    ...(agentFailure !== undefined ? { agentFailure } : {}),
    ...(mutationEvidence !== undefined ? { mutationEvidence } : {}),
  }
}

/** The digests a source holds after `event`, merged as its meta merges: the
 *  newest ok result with a display text, and the newest execution output. A
 *  text that a row shows at or under the live cap has no digest. A row reads
 *  without its stored texts, so a stored text that it shows within the cap
 *  leaves the source `unmeasured`. */
function measuredBodies(bodies: ResultBodyDigests | undefined, event: StoredFact, toolContent: ContentResolver): ResultBodyDigests | undefined {
  const site = measuredSite(event)
  if (!site) return bodies
  let text: string | undefined
  try {
    const fact = salvageToolResultDisplayFact(elideToolContentFact(event))
    const shown = fact?.type === "tool.execution_output.recorded" || (fact?.type === "tool.result.recorded" && fact.payload.outcome === "ok")
    const stored = !shown || typeof site.text === "string" ? undefined
      : site.replace(resolveToolContentReference(toolContent, event.sessionId, site.text, { eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId }))
    text = !shown ? undefined
      : fact.type === "tool.execution_output.recorded" ? typeof stored === "string" ? stored : fact.payload.output
      : resultDisplayText(stored ?? fact.payload.details)
  } catch (error) {
    // The row that shows the text reads it, and reports the damage itself.
    if (error instanceof InvariantViolation) return { ...bodies, unmeasured: true }
    throw error
  }
  if (text === undefined) return bodies
  const key = site.field === "output" ? "output" : "display"
  const { [key]: _replaced, ...others } = bodies ?? {}
  const digest = Buffer.byteLength(text, "utf8") > LIVE_TOOL_BODY_BYTES ? resultTextDigest(text) : undefined
  const next = digest && digest.bytes > LIVE_TOOL_BODY_BYTES ? { ...others, [key]: digest }
    : typeof site.text === "string" ? others : { ...others, unmeasured: true as const }
  return Object.keys(next).length > 0 ? next : undefined
}

/** The site of the one text of `event` that its result meta shows: a
 *  command's output or a result's display text. Only that text is read to
 *  measure it, never the full result text a nested call records. */
function measuredSite(event: StoredFact): ToolTextSite | undefined {
  if (event.type === "tool.execution_output.recorded") return TOOL_TEXT_SITES[event.type](event.payload).find(({ field }) => field === "output")
  return event.type === "tool.result.recorded" ? TOOL_TEXT_SITES[event.type](event.payload).find(({ field }) => field === "details") : undefined
}

function salvageToolResultDisplayFact(event: StoredFact): ReturnType<typeof parseSessionRuntimeFact> | undefined {
  try {
    return parseProjectionFact(event, parseSessionRuntimeFact)
  } catch {
    return undefined
  }
}
