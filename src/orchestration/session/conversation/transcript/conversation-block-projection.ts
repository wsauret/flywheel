import { resultImages } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import { canonicalize } from "../../../../infra/providers/canonical-name.js";
import { isAgentInFlight, isVisibleMessageBlock, type AgentGroupBlock, type AnyBlock, type DegradedBlock, type QuestionBlock, type ToolEntry, type UserMessageImage, type WatchCommand } from "../../../../infra/substrate/events/output-blocks.js";
import { isDeliveryConfirmationText } from "../../../../infra/substrate/output/notify/delivery-confirmation.js";
import { deferredAgentMeta } from "../../../../infra/substrate/output/projector/deferred-agent-meta.js";
import { personShellFields } from "../../../../infra/substrate/output/projector/structured-output-state.js";
import { blockedStatusLine, formatAgentFailureDisplay, launderToolError, resolveAgentFailureDisplay } from "../../../../infra/substrate/output/output-formatter.js";
import { extractFilePath } from "../../../../infra/substrate/output/projector/structured-event-tool-materializer.js";
import { agentResultSummary, LIVE_TOOL_BODY_BYTES, resultTextDigest, selectToolResultBody } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js";
import { imageRowFields } from "../../../../infra/substrate/output/tools/row-images.js";
import { toFileUri } from "../../../../infra/platform/files/paths.js";
import { contractReadRow, declaredMutationField, getToolDisplay, isHiddenFromTranscript, resolveToolRowPresentation, targetSessionField } from "../../../../infra/substrate/output/tools/tool-display-registry.js";
import type { ConversationEntry } from "../conversation-entry-types.js";
import type { ConversationTreeTranscriptEntry } from "../conversation-projection.js";
import type { RowResultMeta, ToolResultDisplayMeta, WatchDeliveries } from "./tool-result-display-meta.js";
import type { ToolHistorySummaries, ToolHistorySummary } from "../../../module-contract/module-seams.js";
import { installedRuntimeInvocationTool } from "../../../module-contract/module-catalog.js";
import { createProvisionalDiffInput } from "../../../../infra/substrate/output/streaming/provisional-diff-input.js";
import { mutationEvidenceSummaryDisplayPaths, provisionalDiffDisplayPaths } from "../../../../infra/substrate/output/display-paths.js";
import { resetFailedFileChange } from "../../../../infra/substrate/output/projector/file-change-settlement.js";
import { questionRows, type AgentInputEntry } from "../../agent-input/agent-input-projection.js";
import { questionAnswerRecord } from "../../../../protocol/session/question-protocol-types.js";
import { CANCELED_LABEL, interruptedLabel, PARENT_CANCELED_LABEL } from "../../../../infra/substrate/output/run-labels.js";
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js";
import { assignSubagentCard, childCall, ownsSubagentCard, ownSubagentCard, type SubagentCardAssignment } from "./subagent-card-ownership.js";
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js";
import { invocationBodyField } from "../../../../infra/substrate/output/tools/invocation-body.js";
import { DisplaySources, type CollapsedResult, type DisplaySourceView, type RuntimeCall, type SlotSource, type ToolResultMessage, type ToolSource, type ToolUsePart } from "./display-sources.js";
import { entryTimestamp, projectEntry, type EntryProjection } from "./entry-rows.js";

export interface TreeBlockProjectionOptions {
  /** Workspace root for tool detail/diff/link rendering, matching the live
   *  output projector's execution directory so synthesized rows format paths
   *  identically. A given `sources` keeps the start directory it was made with. */
  executionCwd: string;
  /** Recorded tool-result display meta keyed by toolUseId (`tool.result.recorded`
   *  facts). Diffs and filetypes live in the result details, not the persisted
   *  tool_use input, so settled tools re-attach them from here. */
  toolResultMeta?: ReadonlyMap<string, ToolResultDisplayMeta>;
  /** Durable tool summaries keyed by their parent toolUseId. Historical
   *  blocks use these header fields without folding nested tool facts; children
   *  are projected only by the expansion query. */
  toolSummaries?: ToolHistorySummaries;
  /** Canonical question state keyed by the provider tool-use identity. */
  agentInput?: ReadonlyMap<string, AgentInputEntry>;
  /** The fold to continue, such as one restored from pages. Without it the fold lives in memory. */
  sources?: DisplaySources;
  /** Reads a folded entry by id. Without it the projection keeps each entry it folds. */
  entry?: (id: string) => ConversationEntry | undefined;
}

/** The inputs one render reads: a published revision of the fold and the
 *  run summaries, question state, and result meta current when it was
 *  taken. A reader keeps reading its scope while later folds advance. */
export interface RenderScope {
  readonly view: DisplaySourceView;
  readonly summaries: ToolHistorySummaries;
  readonly agentInput: ReadonlyMap<string, AgentInputEntry>;
  readonly metaEpoch: number;
  /** The assignment of each card this scope rendered. */
  readonly assignments: Map<string, SubagentCardAssignment | undefined>;
}

/** A rendered call, reused while every input of its render is unchanged. */
interface RenderedTool {
  readonly summaries: ToolHistorySummaries;
  readonly agentInput: ReadonlyMap<string, AgentInputEntry>;
  readonly run: ToolHistorySummary | undefined;
  readonly ownsRun: boolean | undefined;
  readonly metaEpoch: number;
  readonly block: AnyBlock;
}

/** Per-entry tree fold. The fold records the sources of its rows
 *  (`DisplaySources`), and a row renders from its sources and the current
 *  run summaries, question state, and result meta. So a later summary or
 *  result changes the rows it settles without a second fold, and a restored
 *  fold renders any row without reading the rest of the branch. */
export class TreeBlockProjection {
  private readonly sources: DisplaySources;
  private readonly watchDeliveries: WatchDeliveries;
  private readonly kept = new Map<string, ConversationEntry>();
  private readonly readEntry: (id: string) => ConversationEntry | undefined;
  private readonly keepsEntries: boolean;
  private readonly toolResultMeta: Map<string, ToolResultDisplayMeta>;
  private summaries: ToolHistorySummaries;
  private agentInput: ReadonlyMap<string, AgentInputEntry>;
  private current?: RenderScope;
  private metaEpoch = 0;
  private readonly rendered = new WeakMap<ToolSource, RenderedTool>();
  private readonly collapsedRendered = new WeakMap<ToolSource, RenderedTool>();
  private readonly entryProjections = new WeakMap<ConversationEntry, Map<boolean, EntryProjection>>();

  constructor(opts: TreeBlockProjectionOptions) {
    this.sources = opts.sources ?? new DisplaySources(opts.executionCwd);
    this.watchDeliveries = this.sources.watches();
    this.keepsEntries = opts.entry === undefined;
    this.readEntry = opts.entry ?? ((id) => this.kept.get(id));
    this.toolResultMeta = new Map(opts.toolResultMeta);
    this.summaries = opts.toolSummaries ?? NO_SUMMARIES;
    this.agentInput = opts.agentInput ?? new Map();
  }

  /** Folds an entry, then the runtime workflow invocations that follow it. */
  add(entry: ConversationTreeTranscriptEntry, runtimeInvocations: readonly ToolExecutionEntry[] = []): void {
    if (entry.kind === "degraded") {
      this.pushSlot({ kind: "block", identity: blockIdentity(entry.block), block: entry.block }, entry.block);
      return;
    }
    const sources = this.sources;
    if (this.keepsEntries) this.kept.set(entry.id, entry);
    const resumed = sources.awaitingResume;
    const projection = projectEntry(entry, resumed);
    if (projection.launch) sources.launch();
    const timestamp = entry.kind === "message" ? entryTimestamp(entry) : 0;
    for (const item of projection.items) {
      if (item.kind === "block") {
        const { block } = item;
        if (block.kind === "system" && block.watch) this.watchDeliveries.add(block.id, block.watch, block.message);
        this.pushSlot({ kind: "entry", identity: blockIdentity(block), entryId: entry.id, ...(resumed ? { resumed: true as const } : {}) }, block);
      } else if (item.kind === "tool") {
        this.registerTool(item.part, { entryId: entry.id, part: item.index }, timestamp);
      } else {
        this.settle(entry.id, item.message, timestamp);
      }
    }
    for (const invocation of runtimeInvocations) this.addRuntimeWorkflowInvocation(invocation);
    sources.finishEntry(entry.id, projection.awaitingResume);
  }

  /** Folds runtime workflow invocations after the ones that already follow
   *  `entryId`. The caller proves with `DisplaySources.endsWith` that
   *  `entryId` is the entry folded last and that no other row follows it. */
  follow(entryId: string, runtimeInvocations: readonly ToolExecutionEntry[]): void {
    for (const invocation of runtimeInvocations) this.addRuntimeWorkflowInvocation(invocation);
    this.sources.finishEntry(entryId, this.sources.awaitingResume);
  }

  /** Restates a folded runtime workflow invocation, such as with its result.
   *  Its call input fixes where its row is, so the row keeps its place. */
  restate(invocation: ToolExecutionEntry): void {
    this.sources.restateRuntimeCall(runtimeCall(invocation));
  }

  updateToolResultMeta(toolUseId: string, meta: ToolResultDisplayMeta): void {
    if (!this.sources.hasCall(toolUseId)) return;
    this.toolResultMeta.set(toolUseId, { ...this.toolResultMeta.get(toolUseId), ...meta });
    this.metaEpoch += 1;
  }

  /** Renders from these summaries and this question state from now on. The
   *  question state also decides how calls folded after this call render. */
  useAuxiliary(summaries: ToolHistorySummaries, agentInput: ReadonlyMap<string, AgentInputEntry>): void {
    this.summaries = summaries;
    this.agentInput = agentInput;
  }

  /** Projects runtime-origin evidence through the ordinary workflow card path.
   * The projection-only result marker is never conversation or provider history. */
  private addRuntimeWorkflowInvocation(tool: ToolExecutionEntry): void {
    const runtime = runtimeCall(tool);
    this.registerTool(runtime.part, { runtime }, runtime.timestamp);
  }

  /** The directory that a projected call ran in, for a reader that resolves what the call names. */
  toolExecutionCwd(block: ToolEntry | AgentGroupBlock): string {
    if (block.kind === "tool" && block.personShell && block.executionCwd) return block.executionCwd;
    return this.sources.tool(block.id)?.executionCwd ?? this.sources.executionCwd;
  }

  snapshot(): AnyBlock[] {
    const view = this.sources.publish();
    const scope = this.scope(view);
    const blocks = Array.from({ length: view.frontier.slots }, (_, index) => this.render(scope, index));
    if (!this.toolResultMeta.size) return blocks;
    const records = new Map<string, WatchCommand>();
    for (const [id, meta] of this.toolResultMeta) if (meta.watchCommand) records.set(id, meta.watchCommand);
    return records.size ? blocks.map(this.watchDeliveries.snapshot(records, id => view.latest.get(id) !== undefined).decorate) : blocks;
  }

  /** The scope of a render of `view` with the current summaries, question state, and result meta. */
  scope(view: DisplaySourceView = this.sources.publish()): RenderScope {
    const current = this.current;
    if (current?.view === view && current.summaries === this.summaries && current.agentInput === this.agentInput && current.metaEpoch === this.metaEpoch) return current;
    this.current = { view, summaries: this.summaries, agentInput: this.agentInput, metaEpoch: this.metaEpoch, assignments: new Map() };
    return this.current;
  }

  /** The base row of one slot of a published revision: the row before its
   *  result meta, with the run summary the fold states. A `collapsed` row is
   *  read for a range: a tool row whose result text is over the live cap
   *  states its line count and reads no result entry. */
  render(scope: RenderScope, index: number, collapsed = false): AnyBlock {
    const { view } = scope;
    const slot = view.slot(index);
    switch (slot.kind) {
      case "block": return slot.block;
      case "tool": return this.renderTool(scope, slot.source, collapsed && slot.source.collapsedResult !== undefined);
      case "blocked": {
        const entry = this.entryOf(slot.entryId);
        return blockedRow(entry.id, resultMessageOf(entry), entryTimestamp(entry));
      }
      case "entry": {
        const entry = this.entryOf(slot.entryId);
        const row = this.projectionOf(entry, slot.resumed === true).items.find((item) => item.kind === "block" && blockIdentity(item.block) === slot.identity);
        if (row?.kind !== "block") throw new Error(`Transcript entry ${entry.id} has no row ${slot.identity}`);
        return row.block.kind === "tool" && row.block.personShell
          ? personShellResult(row.block, this.toolResultMeta.get(row.block.id)) : row.block;
      }
    }
  }

  /** Decorate one selected tool occurrence without retaining its result body
   *  in the base fold. The reader names the run summary the row states, and
   *  takes that summary as its owner measured it, so a card states the
   *  figures its run's history measures while the fold reads none. */
  toolBlockReader(block: ToolEntry | AgentGroupBlock, scope: RenderScope = this.scope(), source: ToolSource | undefined = scope.view.tool(block.id)): ToolBlockReader {
    if (block.kind === "tool" && block.personShell) return { read: (meta) => personShellResult(block, meta) };
    if (!source) return { read: () => block };
    const { part, timestamp } = this.callOf(source);
    // The reader keeps the result this revision of the fold saw.
    const settledBy = this.resultOf(source, timestamp);
    const assignment = this.assignment(scope, source);
    const run = this.runOf(scope, part, assignment);
    return {
      ...(run ? { run } : {}),
      read: (meta, measured = run) => {
        const counted = block.kind === "agentGroup" && measured !== run ? { ...block, ...runFigures(measured) } : block;
        if (!settledBy) return counted;
        if (counted.kind !== "tool") return ownSubagentCard(settleContainerGroup(counted, settledBy.result, settledBy.timestamp, measured, meta, part.name), assignment);
        return settleRow(counted, part, source, settledBy.result, meta, measured);
      },
    };
  }

  /** Decorate a tool row of a range as `toolBlockReader` does. A result text
   *  over the live cap states its line count, so neither it nor its result
   *  entry is read, and result meta can state its texts as digests. */
  toolRowReader(block: ToolEntry, scope: RenderScope, source: ToolSource | undefined = scope.view.tool(block.id)): ToolRowReader {
    if (block.personShell) return { read: (meta) => personShellResult(block, meta) };
    if (!source) return { read: () => block };
    const { part, timestamp } = this.callOf(source);
    const result = source.collapsedResult ?? this.resultOf(source, timestamp)?.result;
    const run = this.runOf(scope, part, this.assignment(scope, source));
    return {
      ...(run ? { run } : {}),
      read: (meta, measured = run) => result ? settleRow(block, part, source, result, meta, measured) : block,
    };
  }

  /** The image bytes of a call's result, read from its result entry. */
  resultImages(source: ToolSource): UserMessageImage[] {
    return resultImages(this.resultOf(source, 0)?.result.content).map(({ mediaType, data }) => ({ mediaType, data }));
  }

  private entryOf(id: string): ConversationEntry {
    const entry = this.readEntry(id);
    if (!entry) throw new Error(`Transcript source entry ${id} is missing`);
    return entry;
  }

  /** Entries are immutable, so one entry renders its rows once per resume state. */
  private projectionOf(entry: ConversationEntry, resumed: boolean): EntryProjection {
    let projections = this.entryProjections.get(entry);
    if (!projections) {
      projections = new Map();
      this.entryProjections.set(entry, projections);
    }
    const cached = projections.get(resumed);
    if (cached) return cached;
    const projection = projectEntry(entry, resumed);
    projections.set(resumed, projection);
    return projection;
  }

  /** Text from separate entries never joins: two replies stay two rows even
   *  when a hidden entry, such as a runtime notice, is all that separates them. */
  private pushSlot(slot: SlotSource, block: AnyBlock): void {
    this.sources.appendRow(slot, isVisibleMessageBlock(block));
  }

  private registerTool(part: ToolUsePart, call: ToolSource["call"], timestamp: number): void {
    const sources = this.sources;
    const blockId = sources.addOccurrence(part.id);
    const child = childCall(part);
    const interaction = this.agentInput.get(part.id);
    // The row before any run summary decides visibility: only a tool row
    // can be plumbing, and a continuation that a summary turns into a card
    // is a control that shows.
    const unsettled = projectToolUse(part, blockId, timestamp, sources.executionCwd, undefined, interaction, undefined);
    const hidden = unsettled.kind === "tool" && isHiddenFromTranscript(getToolDisplay(unsettled.name), part.input);
    sources.registerTool({
      blockId, call, row: unsettled.kind === "tool",
      ...(hidden ? {} : { identity: blockIdentity(unsettled) }),
      inline: unsettled.kind === "tool" && unsettled.name === "code",
      card: unsettled.kind === "agentGroup" || child?.kind === "retry" || child?.kind === "resume",
      ...(ownsSubagentCard(child) ? { subagent: { cardId: blockId, toolUseId: part.id, kind: child?.kind, ...(child?.target ? { target: child.target } : {}) } } : {}),
    });
    if (hidden) return;
    if (unsettled.kind === "degraded" && interaction?.kind === "unreadable") {
      for (const gap of interaction.gaps.slice(1)) {
        const row = { ...gap, id: `${gap.id}:${blockId}` };
        this.pushSlot({ kind: "block", identity: blockIdentity(row), block: row }, row);
      }
    }
  }

  private settle(entryId: string, message: ToolResultMessage, timestamp: number): void {
    const source = this.sources.recordResult(entryId, message, (call) => collapseResult(message, () => this.callOf(call).part.name));
    if (source.row && source.slot !== undefined && message.blocked === true) {
      const row = blockedRow(entryId, message, timestamp);
      this.pushSlot({ kind: "blocked", identity: blockIdentity(row), entryId }, row);
    }
  }

  private callOf(source: ToolSource) {
    if ("runtime" in source.call) return source.call.runtime;
    const entry = this.entryOf(source.call.entryId);
    const message = entry.kind === "message" ? entry.message : undefined;
    const part = message?.kind === "assistant" && typeof message.content !== "string" ? message.content[source.call.part] : undefined;
    if (part?.type !== "tool_use") throw new Error(`Transcript source ${source.blockId} names no tool call`);
    return { part, timestamp: entryTimestamp(entry) };
  }

  /** The result of a call and its time, which is the call's time when the result states none. */
  private resultOf(source: ToolSource, callTimestamp: number): { readonly result: ToolResultMessage; readonly timestamp: number } | undefined {
    if ("runtime" in source.call) return { result: source.call.runtime.result, timestamp: source.call.runtime.resultTimestamp ?? callTimestamp };
    if (source.resultEntryId === undefined) return undefined;
    const entry = this.entryOf(source.resultEntryId);
    return { result: resultMessageOf(entry), timestamp: entryTimestamp(entry) };
  }

  private renderTool(scope: RenderScope, source: ToolSource, collapsed: boolean): AnyBlock {
    const { summaries, agentInput, metaEpoch } = scope;
    // A new call can reassign cards, so a card keys on the run it is assigned.
    const assignment = this.assignment(scope, source);
    const run = assignment?.run;
    const ownsRun = assignment?.ownsRun;
    const rendered = collapsed ? this.collapsedRendered : this.rendered;
    const cached = rendered.get(source);
    if (cached?.summaries === summaries && cached.agentInput === agentInput && cached.metaEpoch === metaEpoch && cached.run === run && cached.ownsRun === ownsRun) return cached.block;
    const block = this.projectTool(scope, source, assignment, collapsed);
    rendered.set(source, { summaries, agentInput, metaEpoch, run, ownsRun, block });
    return block;
  }

  private projectTool(scope: RenderScope, source: ToolSource, assignment: SubagentCardAssignment | undefined, collapsed: boolean): AnyBlock {
    const { part, timestamp } = this.callOf(source);
    const run = this.runOf(scope, part, assignment);
    const meta = this.toolResultMeta.get(part.id);
    const projected = projectToolUse(part, source.blockId, timestamp, source.executionCwd, run, scope.agentInput.get(part.id), this.targetDescription(scope, part));
    if (projected.kind === "question" || projected.kind === "degraded") return projected;
    const collapsedResult = collapsed && projected.kind === "tool" ? source.collapsedResult : undefined;
    if (projected.kind === "tool" && collapsedResult) return settleToolEntry(projected, collapsedResult, meta, source.executionCwd, run);
    const settledBy = this.resultOf(source, timestamp);
    const settled = !settledBy
      ? projected
      : projected.kind === "tool"
        ? settleToolEntry(projected, settledBy.result, meta, source.executionCwd, run)
        : settleContainerGroup(projected, settledBy.result, settledBy.timestamp, run, meta, part.name);
    return settled.kind === "agentGroup" ? ownSubagentCard(settled, assignment) : settled;
  }

  /** The run a subagent call's card states and whether it owns that run.
   *  Only subagent calls carry run summaries, so other tools have none. */
  private assignment(scope: RenderScope, source: ToolSource): SubagentCardAssignment | undefined {
    if (source.subagent === undefined) return undefined;
    const { assignments } = scope;
    if (!assignments.has(source.blockId)) assignments.set(source.blockId, assignSubagentCard(source.subagent, scope.view.subagentCalls, scope.summaries));
    return assignments.get(source.blockId);
  }

  private runOf(scope: RenderScope, part: ToolUsePart, assignment: SubagentCardAssignment | undefined): ToolHistorySummary | undefined {
    return canonicalize(part.name) === installedRuntimeInvocationTool().name ? scope.summaries.get(part.id) : assignment?.run;
  }

  /** The name of the session a call addressed: the name its result states,
   *  or else the goal of the child session it names, when the transcript
   *  knows it. */
  private targetDescription(scope: RenderScope, part: ToolUsePart): string | undefined {
    const stated = this.toolResultMeta.get(part.id)?.targetName;
    if (stated !== undefined) return stated;
    const target = childCall(part)?.target ?? targetSessionField(part.name, part.input).targetSessionId;
    if (target === undefined) return undefined;
    // The first summary that links a session describes it.
    return scope.summaries.linking(target.startsWith("flywheel://") ? target : `flywheel://session/${target}`).first?.description;
  }
}

/** The summaries of a projection that has read none. */
const NO_SUMMARIES: ToolHistorySummaries = Object.assign(new Map<string, ToolHistorySummary>(), { linking: () => ({}) });

/** The call and result a runtime workflow invocation's evidence states. */
function runtimeCall(tool: ToolExecutionEntry): RuntimeCall {
  if (!tool.runtimeOrigin || tool.toolName !== installedRuntimeInvocationTool().name || !tool.input) {
    throw new Error(`Runtime workflow invocation ${tool.toolUseId} is incomplete`);
  }
  const part: ToolUsePart = { type: "tool_use", id: tool.toolUseId, name: tool.toolName, input: tool.input };
  const result: ToolResultMessage = {
    kind: "toolResult",
    toolUseId: tool.toolUseId,
    // A Flywheel-made invocation has no parent call, and only a nested
    // result records its full text, so its result states its preview.
    content: [{ type: "text", text: tool.contentPreview ?? "" }],
    ...(tool.resultOutcome !== undefined && tool.resultOutcome !== "ok" ? { isError: true } : {}),
    ...(tool.resultOutcome === "interrupted" ? { interrupted: true } : {}),
  };
  return { part, timestamp: tool.calledAt ?? 0, result, ...(tool.completedAt !== undefined ? { resultTimestamp: tool.completedAt } : {}) };
}

function required<T>(value: T | undefined, key: string): T {
  if (value === undefined) throw new Error(`Transcript source ${key} is missing`);
  return value;
}

function resultMessageOf(entry: ConversationEntry): ToolResultMessage {
  if (entry.kind !== "message" || entry.message.kind !== "toolResult") throw new Error(`Transcript source entry ${entry.id} is not a tool result`);
  return entry.message;
}

function blockedRow(entryId: string, message: ToolResultMessage, timestamp: number): AnyBlock {
  return { kind: "userMessage", id: `${entryId}:blocked`, content: resultText(message), timestamp, pending: false, injected: true };
}

/** The base fold names a call's target before it reads the result, so a
 *  name that only the result states is applied here. */
function settleRow(block: ToolEntry, part: ToolUsePart, source: ToolSource, result: ToolResultMessage | CollapsedResult, meta: RowResultMeta | undefined, run: ToolHistorySummary | undefined): ToolEntry {
  const named = meta?.targetName === undefined
    ? block
    : { ...block, ...resolveToolRowPresentation(block.name, part.input, source.executionCwd, { targetDescription: meta.targetName }) };
  return settleToolEntry(named, result, meta, source.executionCwd, run);
}

/** A result as a row read for a range states it, when the result holds images
 *  or the text the row shows is over the live cap. The row shows the text as
 *  the contract of the call `toolName` names formats it, so the fold measures
 *  the formatted text while it holds the result; only a result with images or
 *  over the cap reads that name. A secret mask can make a text longer, so
 *  without images only a text over the cap before it is masked is measured; a
 *  shorter one is read. */
function collapseResult(message: ToolResultMessage, toolName: () => string): CollapsedResult | undefined {
  const text = resultText(message);
  const images = resultImages(message.content).map(({ mediaType, source }) => ({ mediaType, ...(source === undefined ? {} : { source }) }));
  const fits = (value: string) => images.length === 0 && Buffer.byteLength(value, "utf8") <= LIVE_TOOL_BODY_BYTES;
  if (fits(text)) return undefined;
  const shown = getToolDisplay(toolName()).formatResult?.(text) ?? text;
  if (fits(shown)) return undefined;
  const digest = resultTextDigest(shown);
  if (images.length === 0 && digest.bytes <= LIVE_TOOL_BODY_BYTES) return undefined;
  const line = resultLine(message, text);
  return {
    digest,
    ...(images.length > 0 ? { images } : {}),
    ...(message.interrupted === true ? { interrupted: true as const } : {}),
    ...(message.blocked === true ? { blocked: true as const } : {}),
    ...(message.isError === true ? { isError: true as const } : {}),
    ...(line === undefined ? {} : { line }),
  };
}

/** The status line of a blocked result or the error line of a failed one. */
function resultLine(result: Pick<ToolResultMessage, "blocked" | "isError">, text: string): string | undefined {
  if (result.blocked === true) return blockedStatusLine(text);
  return result.isError === true ? launderToolError(text) : undefined;
}

/** One selected tool occurrence of the base fold. */
export interface ToolBlockReader {
  /** The run summary the row states, as the fold read it. */
  readonly run?: ToolHistorySummary;
  /** The row with its result meta and the given run summary. */
  read(meta: ToolResultDisplayMeta | undefined, run?: ToolHistorySummary): AnyBlock;
}

/** One tool row of a range, as `toolRowReader` reads it. */
interface ToolRowReader {
  readonly run?: ToolHistorySummary;
  read(meta: RowResultMeta | undefined, run?: ToolHistorySummary): ToolEntry;
}

/** The figures a card states from the run summary it is given: its
 *  operations, tokens, duration, handoff summary, workflow card, and workflow name. A
 *  settled card keeps them, so a completed run with incomplete coverage
 *  still names it. */
export const runFigures = (run: ToolHistorySummary | undefined): Partial<Pick<AgentGroupBlock, "label" | "summary">> & Pick<AgentGroupBlock, "totalToolCount" | "totalTokens" | "duration" | "card"> =>
  ({ totalToolCount: run?.totalToolCount ?? 0, ...(run?.totalTokens !== undefined ? { totalTokens: run.totalTokens } : {}), ...(run?.duration !== undefined ? { duration: run.duration } : {}), ...(run?.card !== undefined ? { card: run.card } : {}), ...(run?.label !== undefined ? { label: run.label } : {}), ...(run?.summary !== undefined ? { summary: run.summary } : {}) });

/** Projects one canonical tool input with its retained run evidence.
 * Does not settle tool results or load child operation bodies. */
export function projectToolUse(
  part: ToolUsePart,
  blockId: string,
  timestamp: number,
  executionCwd: string,
  run: ToolHistorySummary | undefined,
  agentInput: AgentInputEntry | undefined,
  targetDescription: string | undefined,
): ToolEntry | AgentGroupBlock | QuestionBlock | DegradedBlock {
  const name = canonicalize(part.name);
  if (name === "ask_user" && agentInput) {
    if (agentInput.kind === "unreadable") return { ...agentInput.gaps[0], id: `${agentInput.gaps[0].id}:${blockId}` };
    const base = {
      kind: "question" as const,
      toolUseId: blockId,
      questions: questionRows(agentInput.request),
      timestamp,
    };
    if (agentInput.kind === "answered") {
      return { ...base, ...questionAnswerRecord(agentInput.answers) };
    }
    if (agentInput.kind === "cancelled" || agentInput.kind === "withdrawn") return { ...base, cancelled: true };
    return base;
  }
  const contract = getToolDisplay(name);
  const call = childCall(part);
  const continuation = call?.kind === "retry" || call?.kind === "resume";
  const rendersAsAgentBlock = continuation
    ? run !== undefined
    : typeof contract.rendersAsAgentBlock === "function"
      ? contract.rendersAsAgentBlock(part.input)
      : contract.rendersAsAgentBlock === true;
  if (rendersAsAgentBlock) {
    const meta = continuation && run
      ? {
          // A `process` resume continues a subagent: its card is the child's.
          ...deferredAgentMeta("subagent", { ...part.input, ...(run.agentType ? { persona: run.agentType } : {}) }, getToolDisplay("subagent").displayName),
          description: run.description ?? "",
        }
      : deferredAgentMeta(name, part.input, contract.displayName);
    const model = run?.model;
    const base = {
      kind: "agentGroup" as const,
      id: blockId,
      ...meta,
      label: continuation ? `${meta.label} ${call.kind}` : meta.label,
      children: [],
      ...runFigures(run),
      timestamp,
      toolUseId: part.id,
      ...(model ? { model } : {}),
      ...(run?.linkUri ? { linkUri: run.linkUri } : {}),
    };
    // A run with no history summary has no owner and no result: it was
    // interrupted. A summary states the run's own settled state.
    if (!run) return { ...base, status: "interrupted" };
    if (run.status === "error") return { ...base, status: "error", failure: run.failure };
    if (run.status === "paused") return { ...base, status: "paused", pausedBy: run.pausedBy };
    return { ...base, status: run.status };
  }
  const diffInfo = contract.extractDiff?.(part.input, executionCwd);
  const rawPath = extractFilePath(part.input);
  const proposal = contract.fileChangeKind
    ? (() => {
        const fileChangeKind = typeof contract.fileChangeKind === "function" ? contract.fileChangeKind(part.input) : contract.fileChangeKind;
        const input = createProvisionalDiffInput(fileChangeKind);
        input.complete(part.input);
        return { fileChangeKind, proposedDiff: provisionalDiffDisplayPaths(input.snapshot(), executionCwd) };
      })()
    : {};
  return {
    kind: "tool",
    id: blockId,
    name,
    ...resolveToolRowPresentation(name, part.input, executionCwd, { targetDescription }),
    // The client folds reads into runs and abbreviates a linked read to its
    // file by this field; a reopened row without it rendered as a call of no
    // kind, apart from the live row it had been.
    action: contract.action,
    timestamp,
    executionCwd,
    ...(run?.linkUri ? { linkUri: run.linkUri } : {}),
    ...invocationBodyField(contract, part.input),
    status: "interrupted",
    ...(rawPath ? { linkUri: toFileUri(rawPath, executionCwd) } : {}),
    ...(!contract.fileChangeKind && diffInfo?.diff ? { diff: diffInfo.diff } : {}),
    ...(!contract.fileChangeKind && diffInfo?.content ? { content: diffInfo.content } : {}),
    ...(!contract.fileChangeKind && diffInfo?.filetype ? { filetype: diffInfo.filetype } : {}),
    ...proposal,
    ...declaredMutationField(name, part.input),
    ...targetSessionField(name, part.input),
  };
}

function settleContainerGroup(
  group: AgentGroupBlock,
  result: ToolResultMessage,
  timestamp: number,
  run: ToolHistorySummary | undefined,
  meta: ToolResultDisplayMeta | undefined,
  toolName: string,
): AgentGroupBlock {
  const duration = group.duration ?? Math.max(0, timestamp - group.timestamp);
  if (canonicalize(toolName) === installedRuntimeInvocationTool().name) {
    if (result.interrupted === true) return { ...group, status: "interrupted", duration };
    switch (meta?.terminalOutcome) {
      // A launch acknowledgement settles nothing: the card states the
      // workflow's own state and time from its summary. With no summary yet,
      // the launch is pending; the time since launch is not its active time.
      case undefined: return run === undefined ? { ...group, status: "pending" } : group;
      // An ok result delivered the run's completion, which can report a
      // failed run that a Resume continues: the summary states the run, and
      // only a run with no summary reads as the completion it delivered.
      case "ok":
        if (run === undefined) return { ...group, status: "completed", duration };
        return isAgentInFlight(group.status) ? group : { ...group, duration };
      case "cancelled": return { ...group, status: "cancelled", duration };
      case "stopped": return { ...group, status: "stopped", duration };
      case "interrupted": return { ...group, status: "interrupted", duration };
      case "error":
      case "blocked":
        return {
          ...group,
          status: "error",
          duration,
          failure: meta.agentFailure ?? formatAgentFailureDisplay(meta.displayContent ?? "Workflow failed"),
        };
    }
  }
  // A successful run projection owns terminal status and metrics. A failed run
  // still reads its exact tree result so the display never degrades to a preview.
  const summary = run === undefined ? agentResultSummary(meta?.displayContent ?? resultText(result)) : run.summary;
  const summarized = summary !== undefined && (group.status === "completed" || group.status === "partial")
    ? { ...group, summary } : group;
  if (run?.ownsSettlement) return summarized;
  if (result.interrupted === true) return { ...group, status: "interrupted", duration };
  if (result.isError === true) {
    return { ...group, status: "error", duration, failure: resolveAgentFailureDisplay(resultText(result), meta?.agentFailure) };
  }
  if (group.status === "completed" || group.status === "error") return summarized;
  return { ...group, status: "completed", duration, ...(summary === undefined ? {} : { summary }) };
}

/** A collapsed result or collapsed meta settles the row a full one settles,
 *  with each text over the live cap stated as its line count. */
function settleToolEntry(call: ToolEntry, result: ToolResultMessage | CollapsedResult, meta: RowResultMeta | undefined, executionCwd: string, run?: ToolHistorySummary): ToolEntry {
  // Only the result says that a call read its tool's contract (PI-AGENT-131), as on the live row.
  const { invocationBody, proposedDiff, ...stated } = call;
  const collapsed = "digest" in result;
  const rawResult = collapsed ? result.digest : resultText(result);
  const line = () => collapsed ? result.line : resultLine(result, resultText(result));
  const display = getToolDisplay(call.name);
  const ok = result.interrupted !== true && result.blocked !== true && result.isError !== true;
  const preserved = selectToolResultBody(display, meta?.contractRead ? undefined : invocationBody, ok,
    meta?.displayContent ?? rawResult, meta?.executionOutput, meta);
  // A collapsed row states a body as text or as its line count, never both.
  const { contentOmittedLines: _lines, ...withText } = stated;
  const { content: _text, ...withLines } = stated;
  const header = preserved.content !== undefined ? withText : preserved.contentOmittedLines !== undefined ? withLines : stated;
  const tool = {
    ...header,
    ...(meta?.contractRead ? contractReadRow(call.name) : {}),
    ...(!ok && !meta?.mutationEvidence && proposedDiff ? { proposedDiff } : {}),
    ...preserved,
    ...imageRowFields("digest" in result ? result.images ?? [] : resultImages(result.content)),
  };
  let settled: ToolEntry;
  if (run && (run.ownsSettlement || tool.name === "subagent")) {
    switch (run.status) {
      case "active":
      case "pending":
      case "queued":
        settled = { ...tool, status: "pending" };
        break;
      case "error":
        settled = { ...tool, status: "error", errorMessage: run.failure.message };
        break;
      case "interrupted":
        settled = { ...tool, status: "interrupted" };
        break;
      case "paused":
        settled = { ...tool, status: "blocked", statusMessage: interruptedLabel(run.pausedBy) };
        break;
      case "partial":
        settled = { ...tool, status: "blocked", statusMessage: "Partial" };
        break;
      case "completed":
        settled = { ...tool, status: "completed" };
        break;
      case "cancelled":
        settled = { ...tool, status: "error", errorMessage: PARENT_CANCELED_LABEL };
        break;
      case "stopped":
        settled = { ...tool, status: "error", errorMessage: CANCELED_LABEL };
        break;
    }
  } else if (result.interrupted === true) settled = { ...tool, status: "interrupted" };
  else if (result.blocked === true) settled = { ...tool, status: "blocked", statusMessage: required(line(), "status line") };
  else if (result.isError === true) settled = { ...tool, status: "error", errorMessage: required(line(), "error line") };
  else if (meta?.statusMessage !== undefined) settled = { ...tool, status: "blocked", statusMessage: meta.statusMessage };
  else settled = { ...tool, status: "completed" };
  if (display.resultContentFromExecutionOutput && preserved.content === undefined && preserved.contentOmittedLines === undefined) {
    const { content: _content, contentOmittedLines: _omitted, ...row } = settled;
    settled = row;
  }
  const projected = {
    ...settled,
    ...(meta?.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
    ...(meta?.diff !== undefined ? { diff: meta.diff } : {}),
    ...(meta?.filetype !== undefined ? { filetype: meta.filetype } : {}),
    ...(meta?.mutationEvidence !== undefined ? { mutationEvidence: mutationEvidenceSummaryDisplayPaths(meta.mutationEvidence, executionCwd) } : {}),
    ...(meta?.resultAction !== undefined ? { resultAction: meta.resultAction } : {}),
    ...(meta?.endedAt !== undefined ? { endedAt: meta.endedAt } : {}),
  };
  return result.isError === true && result.blocked !== true
    ? resetFailedFileChange(projected)
    : projected;
}

/** The anchor is an entry, not a model tool exchange. Only the managed
 *  process can supply its outcome and the separately recorded output. An
 *  output over the live cap shows its tail, as a live row does. */
function personShellResult(block: ToolEntry, meta: RowResultMeta | undefined): ToolEntry {
  if (!meta || !block.personShell) return block;
  const output = meta.executionOutput;
  // SAFETY: The tool source fold keeps the tail of every person's output that it digests.
  const shown = output === undefined ? {} : typeof output === "string" ? { content: output } : output.tail!;
  return {
    ...block,
    ...(meta.personShell ? personShellFields(block.personShell.shell, meta.personShell) : {}),
    ...shown,
  };
}

function resultText(result: ToolResultMessage): string {
  return result.content
    // The delivery receipt is turn metadata for the model, not tool output.
    .flatMap((part) => part.type === "text" && !isDeliveryConfirmationText(part.text) ? [part.text] : [])
    .join("\n");
}
