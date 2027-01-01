import { ProjectionPageError, openProjectionPages, type ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { createHash } from "node:crypto"
import { isAgentInFlight, type AnyBlock } from "../../../../infra/substrate/events/output-blocks.js"
import { blockEntryKeys, blockIdentity, rawToolUseId } from "../../../../protocol/transcript/block-identity.js"
import { memoizeSuccess } from "../../../../infra/async/success-memo.js"
import { createReadQueue } from "../../../../infra/substrate/projection/read-queue.js"
import { createMicrotaskBatch } from "../../../../infra/async/microtask-batch.js"
import { createSessionToolSummaryReader } from "../../runtime-facts/module-tool-history.js"
import type { SessionToolHistoryReader, SessionToolHistorySnapshot, SessionToolSummarySnapshot, ToolHistorySummary } from "../../../module-contract/module-seams.js"
import { branchVisibleTranscriptEntries, createConversationTreeProjection, pinConversationTreeProjection, type ConversationTreeProjectionState, type ConversationTreeTranscriptEntry } from "../conversation-projection.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js"
import { ConversationTreeError } from "../tree/conversation-tree-storage.js"
import { walkBranchFromLeaf } from "../tree/conversation-tree-context.js"
import type { BlockReadOptions, IndexedTranscript } from "./branch-history-builder.js"
import { projectToolUse, TreeBlockProjection, type RenderScope } from "./conversation-block-projection.js"
import { createChildExecutionCwdReader } from "../../metadata/catalog/session-metadata-store.js"
import { DisplaySources, type DisplaySourceFrontier, type DisplaySourceView, type SlotSource, type ToolSource } from "./display-sources.js"
import { DisplayRanks, type DisplayRankFrontier, type DisplayRankView } from "./display-ranks.js"
import type { RowResultMeta, ToolResultDisplayMeta } from "./tool-result-display-meta.js"
import {
  createAgentInputCursorReader,
  type AgentInputCursorReader,
  type AgentInputEntry,
  type AgentInputSnapshot,
} from "../../agent-input/agent-input-projection.js"
import { nestedCallImages, withNestedImages } from "../../../../infra/substrate/output/tools/row-images.js"
import {
  createToolResultDisplayMetaCursorReader,
  createToolResultDisplayMetaSetReader,
  type IndexedGroupChildren,
  type RuntimeWorkflowInvocationSource,
  type ToolDisplaySource,
  type ToolResultDisplayMetaCatchUp,
  type ToolResultDisplayMetaCursorReader,
  type ToolResultDisplayMetaSetReader,
} from "./tool-result-meta.js"

export interface TranscriptAuxiliarySnapshot {
  readonly agentInput: AgentInputSnapshot
  readonly toolMeta: ToolResultDisplayMetaCatchUp
  readonly toolSummaries: SessionToolHistorySnapshot
}

/** Both accessors share the auxiliary snapshot captured by the first read.
 * Read failures reject the accessor promise; creating the view starts no work. */
export interface SessionTranscriptReadView {
  readAgentInput(): Promise<AgentInputSnapshot>
  readConversation(conversationId: string): Promise<IndexedTranscript | null>
}

export interface SessionTranscriptProjectionOptions {
  readonly conversationId: string
  readonly sessionId: string
  readonly store: AsyncEventStateReadSurface
  readonly projectionReader?: AsyncEventStateReadSurface
  readonly executionCwd: string
  readonly auxiliarySource?: "external"
  /** Primary history includes unanchored session facts; worker conversations never do. */
  readonly historyScope?: "session" | "conversation"
}

/** The page format of the display index. A change to a collection, the
 *  manifest, or what a stored value means takes a new version. 5: a
 *  collapsed result measures the text as its contract formats it. 6: a call
 *  source holds its subagent card fields, and the calls that name each
 *  session are indexed. 7: a result with images is collapsed and states
 *  what names each. 8: settled completion notices render as system rows.
 *  9: a user message renders without a recovery notice row. 10: the error
 *  line of a failed script states its error, not its first output. 11: the
 *  changes of the directory in effect are kept. 12: subagent calls have no ordinal. */
const DISPLAY_PAGES_VERSION = 12

/** The inputs a display index has folded. A later read continues the index
 *  only from inputs that extend these. */
interface FoldedInputs {
  readonly leafId: string | null
  readonly corrections: number
  readonly degraded: number
  /** The rows of unreadable questions, which the fold places. */
  readonly unreadable: string
  readonly runtimeInvocationPosition: number
  readonly agentInputPosition: number
  readonly metaPosition: number
  readonly layoutPosition: number
}

interface DisplayManifest {
  readonly identity: string
  readonly folded: FoldedInputs
  readonly sources: DisplaySourceFrontier
  readonly ranks: DisplayRankFrontier
}

/** The display index of one branch: the base fold, the rank of each row,
 *  and the inputs both have folded. */
interface DisplayIndex {
  /** Names the fold that began this index, so equal positions over two
   *  different folds never share a consistency token. */
  readonly identity: string
  readonly projection: TreeBlockProjection
  /** The fold that `projection` advances. */
  readonly sources: DisplaySources
  readonly ranks: DisplayRanks
  folded: FoldedInputs
  /** The entries that `projection` renders from: those of the tree state
   *  that the index last advanced to. A fold that begins again makes a new
   *  index, so a history that an earlier index published keeps reading the
   *  entries it folded, also after a correction restates them. */
  entries: ConversationTreeProjectionState["entriesById"]
}

/** How an index continues to a newer tree state and snapshots. */
interface Continuation {
  readonly index: DisplayIndex
  /** The entries after the folded leaf, which fold with the runtime invocations that follow them. */
  readonly suffix: readonly ConversationTreeTranscriptEntry[]
  /** New runtime invocations that follow the entry folded last. */
  readonly follow: readonly RuntimeWorkflowInvocationSource[]
  /** Folded runtime invocations whose evidence changed, such as with a result. */
  readonly restate: readonly RuntimeWorkflowInvocationSource[]
}

export class SessionTranscriptProjection {
  private readonly projectionReader: AsyncEventStateReadSurface
  private readonly tree: ReturnType<typeof createConversationTreeProjection>
  /** Releases the hold that keeps `tree` the registry's tree until dispose. */
  private readonly releaseTree: () => void
  private readonly toolResultMetaReader: ToolResultDisplayMetaCursorReader | null
  private readonly toolSummariesReader: SessionToolHistoryReader | null
  private readonly agentInputReader: AgentInputCursorReader | null
  private pages: ProjectionPages | undefined
  private pagesOpened = false
  private index: DisplayIndex | undefined
  private state: ConversationTreeProjectionState | null = null
  private toolMetaPosition = 0
  private toolSummariesPosition = 0
  private agentInputPosition = 0
  private runtimeInvocationPosition = 0
  private history: IndexedTranscript | null = null
  private agentInput: { readonly snapshot: AgentInputSnapshot; readonly entries: ReadonlyMap<string, AgentInputEntry> } | undefined
  /** The tool sources of the child sessions the cards link: those of the
   *  running cards at each refresh, and a settled card's when it is read. */
  private readonly linkedChildren: ToolResultDisplayMetaSetReader
  /** One settled card's child, read with the other cards' children that a
   *  reader asks for together. */
  private readonly readSettledChild: (childSessionId: string) => Promise<ToolResultDisplayMetaCatchUp>
  /** The directory of each linked child. */
  private readonly childDirectory: ReturnType<typeof createChildExecutionCwdReader>
  private runningChildIds: readonly string[] = []
  private childPosition = ""
  /** Result meta of each tool source revision, read once for every row that shows it. */
  private readonly metaReads = new WeakMap<ToolDisplaySource, { readonly meta: ToolResultDisplayMeta | undefined } | Promise<{ readonly meta: ToolResultDisplayMeta | undefined }>>()
  /** The same for the tool rows of ranges, which state long texts as digests. */
  private readonly rowMetaReads = new WeakMap<ToolDisplaySource, { readonly meta: RowResultMeta | undefined } | Promise<{ readonly meta: RowResultMeta | undefined }>>()
  /** Reads fold and commit one at a time, in arrival order. */
  private readonly reads = createReadQueue(() => this.readOnce())
  private disposed = false

  constructor(private readonly options: SessionTranscriptProjectionOptions) {
    this.projectionReader = options.projectionReader ?? options.store
    this.releaseTree = pinConversationTreeProjection(this.projectionReader, options.conversationId)
    this.tree = createConversationTreeProjection(
      this.projectionReader,
      options.conversationId,
    )
    this.linkedChildren = createToolResultDisplayMetaSetReader(this.projectionReader)
    this.childDirectory = createChildExecutionCwdReader(this.projectionReader)
    this.readSettledChild = createMicrotaskBatch((childSessionIds: readonly string[]) => this.linkedChildren.replay(childSessionIds))
    this.toolResultMetaReader = options.auxiliarySource === "external"
      ? null
      : createToolResultDisplayMetaCursorReader(this.projectionReader, options.sessionId)
    this.toolSummariesReader = options.auxiliarySource === "external"
      ? null
      : createSessionToolSummaryReader(this.projectionReader, options.sessionId)
    this.agentInputReader = options.auxiliarySource === "external"
      ? null
      : createAgentInputCursorReader(this.projectionReader, options.sessionId)
  }

  /** Each read captures the tree state after the previous read committed. A
   *  read awaits state reads after it starts to write the fold, so two
   *  interleaved reads could commit an older history under a newer state, and
   *  the unchanged-read check would then return that history until the tree
   *  changes again. A read without a snapshot joins a queued read that has not
   *  started, because that read captures the state after this call. */
  read(auxiliarySnapshot?: TranscriptAuxiliarySnapshot): Promise<IndexedTranscript | null> {
    if (this.disposed) return Promise.reject(new Error("Session transcript projection is disposed"))
    return auxiliarySnapshot === undefined ? this.reads.read() : this.reads.run(() => this.readOnce(auxiliarySnapshot))
  }

  /** A page that fails its check invalidates the saved index, so the read
   *  starts again once from the tree and fresh auxiliary snapshots. A caller
   *  that supplied the snapshot retries with a fresh one itself. */
  private async readOnce(auxiliarySnapshot?: TranscriptAuxiliarySnapshot): Promise<IndexedTranscript | null> {
    try {
      return await this.fold(auxiliarySnapshot)
    } catch (error) {
      if (!(error instanceof ProjectionPageError)) throw error
      this.discard()
      return this.fold(auxiliarySnapshot)
    }
  }

  private async fold(auxiliarySnapshot?: TranscriptAuxiliarySnapshot): Promise<IndexedTranscript | null> {
    if (this.disposed) throw new Error("Session transcript projection is disposed")
    const state = await this.tree.replay()
    const auxiliary = auxiliarySnapshot ?? await this.replayAuxiliary()
    const gaps = this.options.historyScope === "session" ? auxiliary.agentInput.gaps : []
    const childPosition = linkedChildPosition(await this.linkedChildren.replay(this.runningChildIds))
    if (!state.created && gaps.length === 0) return null
    if (this.history && state === this.state
      && auxiliary.agentInput.position === this.agentInputPosition
      && auxiliary.toolMeta.position === this.toolMetaPosition
      && auxiliary.toolSummaries.position === this.toolSummariesPosition
      && auxiliary.toolMeta.runtimeInvocationPosition === this.runtimeInvocationPosition
      && childPosition === this.childPosition) return this.history
    const index = await this.advance(state, auxiliary)
    this.state = state
    const scope = index.projection.scope()
    const runningMetas = await this.replayRunningChildren(scope, auxiliary.toolMeta, auxiliary.toolSummaries.inFlight)
    this.childPosition = linkedChildPosition(runningMetas)
    this.history = this.publish(index, scope, state, auxiliary, gaps, runningMetas)
    this.toolMetaPosition = auxiliary.toolMeta.position
    this.toolSummariesPosition = auxiliary.toolSummaries.position
    this.agentInputPosition = auxiliary.agentInput.position
    this.runtimeInvocationPosition = auxiliary.toolMeta.runtimeInvocationPosition
    return this.history
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.releaseTree()
    this.toolSummariesReader?.dispose()
  }

  /** Drops the index and its pages. The next read opens the pages again and
   *  folds from the tree when they hold nothing. */
  private discard(): void {
    this.index = undefined
    this.pages = undefined
    this.pagesOpened = false
    this.history = null
    this.state = null
  }

  private async replayAuxiliary(): Promise<TranscriptAuxiliarySnapshot> {
    if (!this.toolResultMetaReader || !this.toolSummariesReader || !this.agentInputReader) {
      throw new Error("Externally refreshed transcript projection requires an auxiliary snapshot")
    }
    return {
      agentInput: await this.agentInputReader.replay(),
      toolMeta: await this.toolResultMetaReader.replay(),
      toolSummaries: await this.toolSummariesReader.replay(),
    }
  }

  /** Brings the index to the tree state and snapshots. An index continues
   *  when the branch only grew and no input it folded was replaced: it folds
   *  the new entries, places and restates the runtime invocations that
   *  changed, and reflows the Code calls whose operations changed. Any other
   *  change folds the branch again, as a correction does
   *  (ARCH-SUBSTRATE-048). */
  private async advance(state: ConversationTreeProjectionState, auxiliary: TranscriptAuxiliarySnapshot): Promise<DisplayIndex> {
    const { agentInput, toolMeta, toolSummaries } = auxiliary
    if (!this.pagesOpened) {
      this.pages = await openProjectionPages(this.projectionReader, this.pagesKey(), DISPLAY_PAGES_VERSION, {
        aggregateIds: [`session:${this.options.sessionId}`, `conversation:${this.options.conversationId}`],
      })
      this.pagesOpened = true
    }
    const questions = this.conversationAgentInput(agentInput)
    const unreadable = JSON.stringify([...questions].flatMap(([id, entry]) => entry.kind === "unreadable" ? [[id, entry.gaps.map((gap) => gap.id)]] : []))
    const restored = this.index ?? this.restore(state)
    const continued = restored && continues(restored.folded, state, auxiliary, unreadable) ? continuation(restored, state, toolMeta, this.options.conversationId) : undefined
    const index = continued?.index ?? await this.rebuild(state, toolMeta, questions)
    const { projection, sources } = index
    index.entries = state.entriesById
    projection.useAuxiliary(toolSummaries.summaries, questions)
    const known = continued ? index.ranks.slotCount : 0
    if (continued) {
      await continueFold(continued, toolMeta, this.options.conversationId)
      for (const parent of toolMeta.changedParentsSince(index.folded.layoutPosition)) this.reflow(index, toolMeta, parent, known)
    }
    const frontier = sources.frontier()
    for (let slot = index.ranks.slotCount; slot < frontier.slots; slot += 1) {
      const source = callOf(sources.slot(slot))
      index.ranks.append(source?.inline ? inlineChildren(toolMeta, source).blockCount : 0)
    }
    const folded: FoldedInputs = {
      leafId: state.leafId, corrections: state.corrections, degraded: state.degraded.length, unreadable,
      runtimeInvocationPosition: toolMeta.runtimeInvocationPosition, agentInputPosition: agentInput.position,
      metaPosition: toolMeta.position, layoutPosition: toolMeta.childLayoutPosition,
    }
    if (!continued || continued.suffix.length > 0 || known !== index.ranks.slotCount || JSON.stringify(folded) !== JSON.stringify(index.folded)) {
      index.folded = folded
      const position = Math.max(this.tree.getPosition(), agentInput.position, toolMeta.position)
      const manifest: DisplayManifest = { identity: index.identity, folded, sources: frontier, ranks: index.ranks.frontier() }
      this.pages?.save(position, position, manifest)
    }
    this.index = index
    return index
  }

  private restore(state: ConversationTreeProjectionState): DisplayIndex | undefined {
    const manifest = this.pages?.manifest<DisplayManifest>()
    if (!manifest) return undefined
    const invalidate = () => this.discard()
    return this.createIndex(manifest.identity, state, {
      sources: new DisplaySources(this.options.executionCwd, this.pages, manifest.sources, invalidate),
      ranks: new DisplayRanks(this.pages, manifest.ranks, invalidate),
      folded: manifest.folded,
    })
  }

  /** Folds the whole branch into new collections, which replace the saved
   *  ones while every history published before keeps reading its own. */
  private async rebuild(state: ConversationTreeProjectionState, meta: ToolResultDisplayMetaCatchUp, agentInput: ReadonlyMap<string, AgentInputEntry>): Promise<DisplayIndex> {
    const branch = branchVisibleTranscriptEntries(branchFromState(state, this.options.conversationId), state.degraded)
    const invocations = await anchoredInvocations(meta, this.options.conversationId, branch)
    const identity = createHash("sha256")
      .update(JSON.stringify([this.options.conversationId, this.tree.getPosition(), state.leafId, state.corrections, meta.position, meta.runtimeInvocationPosition]))
      .digest("hex").slice(0, 24)
    const invalidate = () => this.discard()
    const index = this.createIndex(identity, state, {
      sources: new DisplaySources(this.options.executionCwd, this.pages, undefined, invalidate),
      ranks: new DisplayRanks(this.pages, undefined, invalidate),
      folded: emptyInputs,
      agentInput,
    })
    for (const entry of branch) index.projection.add(entry, entry.kind === "degraded" ? undefined : invocations.get(entry.id))
    return index
  }

  private createIndex(
    identity: string,
    state: ConversationTreeProjectionState,
    fold: Pick<DisplayIndex, "sources" | "ranks" | "folded"> & { readonly agentInput?: ReadonlyMap<string, AgentInputEntry> },
  ): DisplayIndex {
    const { sources, ranks, folded, agentInput } = fold
    const index: DisplayIndex = {
      identity, sources, ranks, folded, entries: state.entriesById,
      projection: new TreeBlockProjection({ executionCwd: this.options.executionCwd, sources, entry: (id) => index.entries[id], ...(agentInput ? { agentInput } : {}) }),
    }
    return index
  }

  /** Recounts the operations that every Code occurrence of `parent` shows. */
  private reflow(index: DisplayIndex, meta: ToolResultDisplayMetaCatchUp, parent: string, known: number): void {
    for (const source of index.sources.toolOccurrences(parent)) {
      if (source.inline && source.slot !== undefined && source.slot < known) index.ranks.update(source.slot, inlineChildren(meta, source).blockCount)
    }
  }

  private conversationAgentInput(snapshot: AgentInputSnapshot): ReadonlyMap<string, AgentInputEntry> {
    if (this.agentInput?.snapshot !== snapshot) {
      this.agentInput = { snapshot, entries: new Map([...snapshot.entries].filter(([, entry]) => entry.conversationId === this.options.conversationId)) }
    }
    return this.agentInput.entries
  }

  private pagesKey(): string {
    const cwd = createHash("sha256").update(this.options.executionCwd).digest("hex").slice(0, 16)
    return `transcript-sources:${this.options.sessionId}:${this.options.conversationId}:${this.options.historyScope ?? "conversation"}:${cwd}`
  }

  private publish(
    index: DisplayIndex,
    scope: RenderScope,
    state: ConversationTreeProjectionState,
    auxiliary: TranscriptAuxiliarySnapshot,
    gaps: readonly AnyBlock[],
    runningMetas: ReadonlyMap<string, ToolResultDisplayMetaCatchUp>,
  ): IndexedTranscript {
    const { projection } = index
    const { view } = scope
    const { toolMeta: meta, toolSummaries } = auxiliary
    const ranks = index.ranks.publish()
    const rows = ranks.rows + gaps.length
    const consistencyToken = `chat-tree:v2:${createHash("sha256").update(JSON.stringify([
      index.identity, this.tree.getPosition(), state.leafId, state.corrections, auxiliary.agentInput.position,
      meta.runtimeInvocationPosition, meta.position, toolSummaries.position, this.childPosition,
    ])).digest("hex").slice(0, 24)}`
    // A read of this history can meet a damaged page after the fold
    // returned, also a page of the result meta it read, so it discards the
    // index itself: the next read folds again from the tree and fresh snapshots.
    const { guard, settled, fail } = pageErrorGuard(() => this.discard())
    const indexOf = guard((id: string): number => {
      const slot = view.ids.get(id)
      if (slot !== undefined) return ranks.start(slot)
      const gap = gaps.findIndex((block) => blockIdentity(block) === id)
      return gap >= 0 ? ranks.rows + gap : inlineRow(view, ranks, meta, id)
    })
    const watches = index.sources.watches().snapshot(meta.watchCommands, (id) => indexOf(`tool:${id}`) >= 0)
    // An unchanged read returns this history, so each row renders once for it.
    const read = new Map<number, AnyBlock | Promise<AnyBlock>>()
    const collapsedRead = new Map<number, AnyBlock | Promise<AnyBlock>>()
    return {
      pendingWatchIds: [...watches.pending, ...meta.pendingPersonShellIds],
      blockCount: rows,
      visibleMessageCount: view.frontier.visibleMessages,
      consistencyToken,
      tipEntryId: state.leafId,
      indexOf,
      indexOfEntry: guard((entryId: string) => {
        const slot = view.entries.get(entryId)
        if (slot !== undefined) return ranks.start(slot)
        const gap = gaps.findIndex((block) => blockEntryKeys(blockIdentity(block)).includes(entryId))
        return gap >= 0 ? ranks.rows + gap : inlineRow(view, ranks, meta, `tool:${entryId}`)
      }),
      readBlock: guard((row: number, options?: BlockReadOptions) => {
        if (!Number.isInteger(row) || row < 0 || row >= rows) throw new Error("Transcript block index is out of bounds")
        const collapsed = options?.omitLargeBodies === true
        return settled(memoizeSuccess(collapsed ? collapsedRead : read, row, async () => {
          if (row >= ranks.rows) return watches.decorate(required(gaps[row - ranks.rows]))
          const { slot, offset } = ranks.locate(row)
          const block = await (offset === 0
            ? this.materialize(projection, scope, slot, meta, toolSummaries, collapsed)
            : this.readInlineChild(required(callOf(view.slot(slot))), meta, toolSummaries, offset - 1))
          return meta.watchCommands.size ? watches.decorate(block) : block
        }))
      }),
      readImages: guard((id: string) => {
        const row = indexOf(id)
        if (row < 0 || row >= ranks.rows) return []
        const { slot, offset } = ranks.locate(row)
        const call = callOf(view.slot(slot))
        if (!call) return []
        const images = projection.resultImages(call)
        if (offset === 0) return images
        return settled(this.imageCalls(meta, call).then((calls) => nestedCallImages(inlineCallId(call, id.slice("tool:".length)), calls, images)))
      }),
      executionCwdOf: guard((id: string) => {
        const slot = view.ids.get(id)
        return slot === undefined ? undefined : view.executionCwdAt(slot)
      }),
      groupChildren: (id) => this.groupChildren(projection, scope, meta, toolSummaries, runningMetas, id).catch(fail),
    }
  }

  /** A row states its run summary as the summary's owner measured it. The
   *  rows a window reads together share one read of their runs' histories.
   *  A `collapsed` tool row states each text over the live cap as its line
   *  count and reads none of them. */
  private materialize(projection: TreeBlockProjection, scope: RenderScope, slot: number, meta: ToolResultDisplayMetaCatchUp, toolSummaries: SessionToolSummarySnapshot, collapsed: boolean): AnyBlock | Promise<AnyBlock> {
    const base = projection.render(scope, slot, collapsed)
    if (base.kind !== "tool" && base.kind !== "agentGroup") return base
    const call = callOf(scope.view.slot(slot))
    const source = meta.sources.get(rawToolUseId(base.id))
    return collapsed && base.kind === "tool"
      ? settleRead(projection.toolRowReader(base, scope, call), source && this.readRowMeta(meta, source), toolSummaries)
      : settleRead(projection.toolBlockReader(base, scope, call), source && memoizeSuccess(this.metaReads, source, async () => ({ meta: await meta.readMeta(source) })), toolSummaries)
  }

  private readRowMeta(meta: ToolResultDisplayMetaCatchUp, source: ToolDisplaySource) {
    return memoizeSuccess(this.rowMetaReads, source, async () => ({ meta: await meta.readRowMeta(source) }))
  }

  /** The nested call that made each image of a script's result. */
  private async imageCalls(meta: ToolResultDisplayMetaCatchUp, script: ToolSource): Promise<readonly string[] | undefined> {
    const source = meta.sources.get(rawToolUseId(script.blockId))
    return source && (await this.readRowMeta(meta, source)).meta?.imageCalls
  }

  /** One operation of a script. The script's result carries the images that the operation made. */
  private async readInlineChild(script: ToolSource, meta: ToolResultDisplayMetaCatchUp, toolSummaries: SessionToolSummarySnapshot, index: number): Promise<AnyBlock> {
    const children = inlineChildren(meta, script)
    const id = children.blockId(index).slice("tool:".length)
    const agent = inlineAgent(script, meta, toolSummaries, id)
    if (agent) {
      const [{ tool }, measured] = await Promise.all([meta.readChild(agent.source), toolSummaries.measure(agent.run)])
      const part = { type: "tool_use" as const, id: tool.toolUseId, name: tool.toolName, input: tool.input ?? {} }
      return projectToolUse(part, id, tool.calledAt ?? 0, script.executionCwd, measured, undefined, undefined)
    }
    const child = await children.readBlock(index)
    const images = script.collapsedResult?.images
    return images ? withNestedImages(child, nestedCallImages(inlineCallId(script, child.id), await this.imageCalls(meta, script), images)) : child
  }

  /** The operations of a card. A settled card's are its run's operations,
   *  counted by the run's measured figures, so they resolve when read. */
  private async groupChildren(
    projection: TreeBlockProjection,
    scope: RenderScope,
    meta: ToolResultDisplayMetaCatchUp,
    toolSummaries: SessionToolSummarySnapshot,
    runningMetas: ReadonlyMap<string, ToolResultDisplayMetaCatchUp>,
    id: string,
  ): Promise<IndexedGroupChildren> {
    const { view } = scope
    const slot = view.ids.get(id)
    const script = slot === undefined ? inlineScript(view, meta, id) : undefined
    const direct = slot === undefined ? undefined : projection.render(scope, slot)
    const blockId = id.slice("tool:".length)
    const base = direct?.kind === "agentGroup" ? direct : script && inlineAgent(script, meta, toolSummaries, blockId)?.run
    if (!base) throw new Error(`Missing output group ${id}`)
    const childSessionId = sessionOfLink(base.linkUri)
    const settled = !isAgentInFlight(base.status)
    // A card's operations ran in its child's own directory, read only for a
    // card whose operations are read.
    const callCwd = script?.executionCwd ?? view.tool(blockId)?.executionCwd ?? view.frontier.executionCwd
    const context = {
      executionCwd: callCwd,
      // A continuation row lists operations that another row lists too, so
      // its child ids carry the row's own id to stay unique in the transcript.
      idSuffix: childSessionId ? `#${blockId}` : blockId.slice(base.toolUseId.length),
      presentation: "container" as const,
    }
    if (childSessionId && settled) {
      // A settled card lists its run's operations, so the run the card
      // states keys them. The child can still record a fact about those
      // operations, such as the interrupted result of an orphaned call that
      // its runner repairs when it attaches, so each read catches up the
      // child. A catch-up with no new fact reads no fact.
      const run = "kind" in base ? projection.toolBlockReader(base, scope).run : base
      const [childMeta, measured, executionCwd] = await Promise.all([this.readSettledChild(childSessionId), run ? toolSummaries.measure(run) : undefined, this.childDirectory(childSessionId, callCwd)])
      return childMeta.sessionChildren({ ...context, executionCwd, settledCount: measured?.totalToolCount ?? base.totalToolCount })
    }
    const childMeta = childSessionId ? runningMetas.get(childSessionId) : undefined
    const parentContext = settled ? { ...context, settledCount: base.totalToolCount } : context
    return childMeta && childSessionId
      ? childMeta.sessionChildren({ ...parentContext, executionCwd: await this.childDirectory(childSessionId, callCwd) })
      : meta.children(base.toolUseId, parentContext)
  }

  /** Replays the tool sources of every child session a running card links,
   *  all in one read. A running card's operations grow with its child, so
   *  the child's position keys the transcript. A card states the run of its
   *  own call, or of an earlier call that its Resume continues, so a child
   *  runs here when the call of its in-flight run is a displayed call of this
   *  branch. Only the in-flight summaries are read, which the merged summary
   *  reader advances with its changes: a settled card costs nothing. */
  private async replayRunningChildren({ view }: RenderScope, meta: ToolResultDisplayMetaCatchUp, inFlight: ReadonlyMap<string, ToolHistorySummary>): Promise<ReadonlyMap<string, ToolResultDisplayMetaCatchUp>> {
    const running = new Set<string>()
    for (const [toolUseId, summary] of inFlight) {
      const childSessionId = sessionOfLink(summary.linkUri)
      if (childSessionId === undefined) continue
      const blockId = view.latest.get(toolUseId)
      const call = blockId === undefined ? inlineScript(view, meta, `tool:${toolUseId}`) : view.tool(blockId)
      if (call?.slot !== undefined) running.add(childSessionId)
    }
    this.runningChildIds = [...running]
    return await this.linkedChildren.replay(this.runningChildIds)
  }
}

const emptyInputs: FoldedInputs = {
  leafId: null, corrections: 0, degraded: 0, unreadable: "[]", runtimeInvocationPosition: 0, agentInputPosition: 0, metaPosition: 0, layoutPosition: 0,
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Transcript display source is missing")
  return value
}

function continues(folded: FoldedInputs, state: ConversationTreeProjectionState, auxiliary: TranscriptAuxiliarySnapshot, unreadable: string): boolean {
  const { agentInput, toolMeta } = auxiliary
  return folded.corrections === state.corrections
    && folded.degraded === state.degraded.length
    && folded.unreadable === unreadable
    && toolMeta.runtimeInvocationPosition >= folded.runtimeInvocationPosition
    && agentInput.position >= folded.agentInputPosition
    && toolMeta.position >= folded.metaPosition
    && toolMeta.childLayoutPosition >= folded.layoutPosition
}

/** The entries after `leafId` on the selected branch, oldest first, with the
 *  degraded records they anchor. Undefined when the branch does not extend
 *  `leafId`, so the caller folds the branch again. */
function branchSuffix(state: ConversationTreeProjectionState, leafId: string | null): ConversationTreeTranscriptEntry[] | undefined {
  const suffix: ConversationEntry[] = []
  for (let id = state.leafId; id !== leafId;) {
    const entry = id === null ? undefined : state.entriesById[id]
    if (!entry) return undefined
    suffix.push(entry)
    id = entry.parentId
  }
  suffix.reverse()
  if (state.degraded.length === 0) return suffix
  const ids = new Set(suffix.map((entry) => entry.id))
  const anchored = new Map<string, ConversationTreeTranscriptEntry[]>()
  for (const record of state.degraded.materialize()) {
    if (record.anchorLeafId === null || !ids.has(record.anchorLeafId)) continue
    anchored.set(record.anchorLeafId, [...(anchored.get(record.anchorLeafId) ?? []), record])
  }
  return suffix.flatMap((entry) => [entry, ...(anchored.get(entry.id) ?? [])])
}

/** The row a reader settles from its result meta and measured run. */
async function settleRead<M>(
  reader: { readonly run?: ToolHistorySummary; read(meta: M | undefined, run?: ToolHistorySummary): AnyBlock },
  meta: { readonly meta: M | undefined } | Promise<{ readonly meta: M | undefined }> | undefined,
  toolSummaries: SessionToolSummarySnapshot,
): Promise<AnyBlock> {
  const [read, run] = await Promise.all([meta, reader.run ? toolSummaries.measure(reader.run) : undefined])
  return reader.read(read?.meta, run)
}

/** Guards reads of a published history: a `ProjectionPageError` that a
 *  read throws (`guard`), that its result rejects with (`settled`), or that
 *  `fail` receives calls `discard` before it propagates. */
function pageErrorGuard(discard: () => void) {
  const fail = (error: unknown): never => {
    if (error instanceof ProjectionPageError) discard()
    throw error
  }
  const guard = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A): R => {
    try {
      return read(...args)
    } catch (error) {
      return fail(error)
    }
  }
  const settled = <V>(value: V | Promise<V>): V | Promise<V> => value instanceof Promise ? value.catch(fail) : value
  return { guard, settled, fail }
}

function callOf(slot: SlotSource): ToolSource | undefined {
  return slot.kind === "tool" ? slot.source : undefined
}

/** The operations a Code call shows after it. They ran where the call ran,
 *  and a repeated call's ids carry its own suffix to stay unique. */
function inlineChildren(meta: ToolResultDisplayMetaCatchUp, source: ToolSource): ReturnType<ToolResultDisplayMetaCatchUp["children"]> {
  const parent = rawToolUseId(source.blockId)
  return meta.children(parent, { executionCwd: source.executionCwd, idSuffix: source.blockId.slice(parent.length), presentation: "execute" })
}

/** The call that the row `id` of an operation of `script` names: the row adds the repeat suffix of the script's occurrence. */
function inlineCallId(script: ToolSource, id: string): string {
  return id.slice(0, id.length - (script.blockId.length - rawToolUseId(script.blockId).length))
}

/** The nested call id includes its sequence number. Only the script's repeat suffix is not part of the run key. */
function inlineAgent(script: ToolSource, meta: ToolResultDisplayMetaCatchUp, toolSummaries: SessionToolSummarySnapshot, id: string) {
  const callId = inlineCallId(script, id)
  const source = meta.sources.get(callId)
  if (source?.toolName !== "subagent") return undefined
  const run = toolSummaries.summaries.get(callId)
  return run && { source, run }
}

/** The script that shows an operation. A nested call is named
 *  `<parent call>#<sequence>`, and its row adds the repeat suffix of its
 *  parent's occurrence, so an id can hold several `#` cuts. The longest cut
 *  whose source names a parent call is the call; the rest is the suffix that
 *  selects the parent's occurrence. The lookup reads only that occurrence's
 *  operations. */
function inlineScript(view: DisplaySourceView, meta: ToolResultDisplayMetaCatchUp, identity: string): ToolSource | undefined {
  if (!identity.startsWith("tool:")) return undefined
  const id = identity.slice("tool:".length)
  for (let cut = id.length; cut > 0; cut = id.lastIndexOf("#", cut - 1)) {
    const parent = meta.sources.get(id.slice(0, cut))?.parentToolUseId
    const source = parent === undefined ? undefined : view.tool(`${parent}${id.slice(cut)}`)
    if (source?.inline && source.slot !== undefined) return source
  }
  return undefined
}

function inlineRow(view: DisplaySourceView, ranks: DisplayRankView, meta: ToolResultDisplayMetaCatchUp, identity: string): number {
  const source = inlineScript(view, meta, identity)
  if (source?.slot === undefined) return -1
  const children = inlineChildren(meta, source)
  for (let index = 0; index < children.blockCount; index += 1) {
    if (children.blockId(index) === identity) return ranks.start(source.slot) + 1 + index
  }
  return -1
}

function linkedChildPosition(children: ReadonlyMap<string, ToolResultDisplayMetaCatchUp>): string {
  return [...children.values()].map((snapshot) => snapshot.position).join(":")
}

function sessionOfLink(linkUri: string | undefined): string | undefined {
  return linkUri?.startsWith("flywheel://session/") ? linkUri.slice("flywheel://session/".length) : undefined
}

function branchFromState(state: ConversationTreeProjectionState, conversationId: string): ConversationEntry[] {
  return walkBranchFromLeaf(state.entriesById, state.leafId, (gap) => {
    if (gap.kind === "leaf") {
      throw new ConversationTreeError("unknown_target", `Chat tree ${conversationId} has no entry ${gap.leafEntryId}`)
    }
    throw new ConversationTreeError(
      "missing_parent",
      `Chat tree ${conversationId} entry ${gap.childId} references missing parent ${gap.parentId}`,
    )
  })
}

/** How `index` continues to `state`. Undefined when the branch does not
 *  extend the folded one, or when only a new fold can place a runtime
 *  invocation: after an entry that other rows already follow, or after an
 *  entry of the tree that the folded branch can hold without a row. A new
 *  invocation whose anchor the suffix adds folds with that entry, and one
 *  whose anchor the tree does not hold yet waits for it. An invocation that
 *  the fold did not place when its placing fact was folded is on another
 *  branch, so a later fact about it changes nothing here. */
function continuation(index: DisplayIndex, state: ConversationTreeProjectionState, meta: ToolResultDisplayMetaCatchUp, conversationId: string): Continuation | undefined {
  const suffix = branchSuffix(state, index.folded.leafId)
  if (!suffix) return undefined
  const added = new Set(suffix.flatMap((entry) => entry.kind === "degraded" ? [] : [entry.id]))
  const follow: RuntimeWorkflowInvocationSource[] = []
  const restate: RuntimeWorkflowInvocationSource[] = []
  for (const source of meta.runtimeInvocationsChangedSince(conversationId, index.folded.runtimeInvocationPosition)) {
    const anchor = source.parentEntryId
    if (index.sources.hasCall(source.toolUseId)) restate.push(source)
    else if (source.invokedAt <= index.folded.runtimeInvocationPosition || added.has(anchor) || !state.entriesById[anchor]) continue
    else if (index.sources.endsWith(anchor)) follow.push(source)
    else return undefined
  }
  return { index, suffix, follow, restate }
}

/** Restates the changed invocations, places the ones that follow the tip,
 *  then folds the suffix with the invocations that follow its entries. One
 *  batched source read serves every invocation. */
async function continueFold({ index, suffix, follow, restate }: Continuation, meta: ToolResultDisplayMetaCatchUp, conversationId: string): Promise<void> {
  const [restated, followers, anchored] = await Promise.all([readInvocations(meta, restate), readInvocations(meta, follow), anchoredInvocations(meta, conversationId, suffix)])
  for (const tool of restated) index.projection.restate(tool)
  const tip = follow[0]?.parentEntryId
  if (tip !== undefined) index.projection.follow(tip, followers)
  for (const entry of suffix) index.projection.add(entry, entry.kind === "degraded" ? undefined : anchored.get(entry.id))
}

/** The runtime invocations that follow each of `entries`, by entry id. */
async function anchoredInvocations(
  meta: ToolResultDisplayMetaCatchUp,
  conversationId: string,
  entries: readonly ConversationTreeTranscriptEntry[],
): Promise<ReadonlyMap<string, readonly ToolExecutionEntry[]>> {
  const sources = entries.flatMap((entry) => entry.kind === "degraded" ? [] : meta.runtimeInvocationsAt(conversationId, entry.id))
  const tools = await readInvocations(meta, sources)
  const invocations = new Map<string, ToolExecutionEntry[]>()
  for (const [ordinal, source] of sources.entries()) {
    invocations.set(source.parentEntryId, [...invocations.get(source.parentEntryId) ?? [], required(tools[ordinal])])
  }
  return invocations
}

/** Requested together, so every invocation shares one batched source read. */
function readInvocations(meta: ToolResultDisplayMetaCatchUp, sources: readonly RuntimeWorkflowInvocationSource[]): Promise<ToolExecutionEntry[]> {
  return Promise.all(sources.map(async (source) => (await meta.readChild(source)).tool))
}
