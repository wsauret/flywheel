import type { AgentGroupBlock, AnyBlock, QuestionAnswerRecord, QuestionBlock, QuestionEntry, SystemWatch, ToolEntry, UserMessageBlock, WatchCommand, WatchCommandSeed } from "../../events/output-blocks.js";
import { INITIALIZING_DESCRIPTION, watchEventLineCount } from "../../events/output-blocks.js";
import { endWasSeen, rowEndedAt, type BackgroundCommandRecord } from "../../runtime-facts/runtime-fact-types.js";
import type { ProjectShell } from "../../person-shell.js";
import { intentLine, sanitizePresentationBody } from "../control-characters.js";
import { getToolDisplay } from "../tools/tool-display-registry.js";
import { contentKey, insertBlockBeforePinnedTail, rebuildBlockIndexes } from "./structured-output-helpers.js";

const CAP_EVICTION_HEADROOM = 512;

/** A person's command is a completed launch, not a pending agent call.
 *  The process, keyed by this same id, owns the remaining work. */
export function personShellRow(id: string, command: string, timing: ReturnType<typeof personShellTiming>, shell: ProjectShell, projectRoot: string): ToolEntry {
  return {
    kind: "tool", id, name: "bash", action: "shell_exec",
    presentation: { name: `You · ${shell}`, detail: sanitizePresentationBody(command) },
    executionCwd: projectRoot, status: "completed", background: true,
    ...personShellFields(shell, timing),
  };
}

/** Both live events and recorded history refine the anchor with these fields. */
export function personShellFields(shell: ProjectShell, { outcome, ...timing }: ReturnType<typeof personShellTiming>) {
  return { ...timing, personShell: { shell, ...(outcome ? { outcome } : {}) } };
}

/** The process clock, not a deferred conversation commit, times this row. */
export function personShellTiming(record: BackgroundCommandRecord) {
  return {
    timestamp: record.startedAtMs,
    ...(record.state === "settled" ? {
      ...(endWasSeen(record) ? { outcome: record.status } : {}), endedAt: rowEndedAt(record),
      ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    } : {}),
  };
}

/** What the row of an agent's background launch states once its command
 *  settled. A command that ended by itself has no `endedAs`. */
export function commandEnd(record: Extract<BackgroundCommandRecord, { state: "settled" }>): Pick<ToolEntry, "endedAt" | "endedAs"> {
  const { status } = record;
  return { endedAt: rowEndedAt(record), ...(status === "stopped" || status === "cancelled" ? { endedAs: status } : {}) };
}

/** The command record is the only link between a call and its process.
 *  Held notices may arrive after settlement and add a more precise outcome. */
export function recordedWatchCommand(record: BackgroundCommandRecord): WatchCommand {
  return { processId: record.processId, lineCount: 0, ...(record.state === "settled" ? { outcome: endWasSeen(record) ? record.status : "ended" } : {}) };
}

/** Advance once per delivered key. Each notice reports drops since the last
 *  delivery. An end carries a summary and possibly an unfinished line. */
export function advanceWatchCommand(previous: WatchCommand, watch: SystemWatch, message: string): WatchCommand {
  const dropped = (previous.dropped ?? 0) + (watch.dropped ?? 0);
  return {
    ...previous,
    ...(dropped ? { dropped } : {}),
    ...(watch.kind === "event" ? { lineCount: previous.lineCount + watchEventLineCount(message) } : { outcome: message.split("\n", 1)[0] }),
  };
}

/** A watch may outlive its call's place in the resident display tail. Keep
 *  only delivery progress here, never a second copy of the shell output. */
export class LiveWatchCommands {
  private readonly origins = new Map<string, { toolUseId: string; command: WatchCommand }>();

  private readonly earlier = new Map<string, { index: number; block: ToolEntry }>();

  seed(prior: readonly AnyBlock[], commands: WatchCommandSeed = []): void {
    this.origins.clear();
    this.earlier.clear();
    for (const { index, block } of commands) {
      this.earlier.set(block.id, { index, block });
      this.link(block);
    }
    for (const block of prior) if (block.kind === "tool") this.link(block);
  }

  private link(block: ToolEntry): void {
    if (block.watchCommand) this.origins.set(block.watchCommand.processId, { toolUseId: block.id, command: block.watchCommand });
  }

  priorBlock(id: string): ToolEntry | undefined {
    return this.earlier.get(id)?.block;
  }

  /** A command can leave the resident suffix between its exit and its last output. */
  evict(block: AnyBlock, index: number): void {
    if (block.kind === "tool" && block.personShell && block.content === undefined) this.earlier.set(block.id, { index, block });
  }

  patchPrior(id: string, patch: Partial<ToolEntry>) {
    const prior = this.earlier.get(id);
    if (!prior) return;
    prior.block = applyToolPatch(prior.block, patch);
    if (prior.block.watchCommand && !this.origins.has(prior.block.watchCommand.processId)) this.earlier.delete(id);
    // Even a lost process with no observed exit publishes a final tail.
    if (prior.block.personShell && prior.block.content !== undefined) this.earlier.delete(id);
    return { kind: "upsert" as const, index: prior.index, block: prior.block };
  }

  record(record: BackgroundCommandRecord): WatchCommand {
    const { processId, toolUseId } = record;
    const command = { ...recordedWatchCommand(record), ...this.origins.get(processId)?.command };
    this.origins.set(processId, { toolUseId, command });
    return command;
  }

  deliver(watch: SystemWatch, message: string) {
    const origin = this.origins.get(watch.processId);
    if (!origin) return;
    origin.command = advanceWatchCommand(origin.command, watch, message);
    if (watch.kind === "end") this.origins.delete(watch.processId);
    return origin;
  }
}

export interface OutputBuilderIndexes {
  blocks: AnyBlock[];
  agentIndexById: Map<string, number>;
  contentIndexById: Map<string, number>;
}

interface StepRow {
  readonly kind: "tool" | "text";
  readonly id: string;
  older?: StepRow;
  newer?: StepRow;
}

/** Whether a call's input still streams and has not said what the call does.
 *  Such a row holds only the tool's own name. Its status alone does not tell:
 *  a long body can stream for a minute after the row has its detail. */
function awaitsInput(block: ToolEntry | AgentGroupBlock): boolean {
  if (block.kind === "tool") return block.status === "streaming" && !block.presentation.summary && !block.presentation.detail;
  return block.status === "pending" && block.label === getToolDisplay(block.containerKind).displayName && !statedDescription(block);
}

function statedDescription({ description }: AgentGroupBlock): string | undefined {
  return description && description !== INITIALIZING_DESCRIPTION ? description : undefined;
}

/** Retractions discard the change batch. Link the current turn's resident
 *  identities so dropping any draft or preview costs one unlink, even when
 *  an entire response is abandoned. The builder still owns the content. */
export class LiveStepRows {
  private readonly rows = new Map<string, StepRow>();
  private newest?: StepRow;

  clear(): void {
    this.rows.clear();
    this.newest = undefined;
  }

  /** A draft can start with whitespace. Admit it with its first visible
   *  delta so a sync never has to walk back over empty rows. */
  track(block: AnyBlock | undefined, appended = false): void {
    if (block?.kind !== "tool" && block?.kind !== "text" && block?.kind !== "agentGroup") return;
    if (block.kind === "tool" && block.personShell) return;
    // Launch cards replace their provisional tool in the same position.
    const kind = block.kind === "agentGroup" ? "tool" : block.kind;
    const key = `${kind}:${block.id}`;
    const tracked = this.rows.has(key);
    if (tracked && appended) return;
    if (block.kind === "text" && !intentLine(block.content)) return this.remove(block);
    if (tracked) return;
    const row: StepRow = { kind, id: block.id, older: this.newest };
    if (this.newest) this.newest.newer = row;
    this.newest = row;
    this.rows.set(key, row);
  }

  remove(block: AnyBlock | undefined): void {
    if (block?.kind !== "tool" && block?.kind !== "text" && block?.kind !== "agentGroup") return;
    const key = `${block.kind === "agentGroup" ? "tool" : block.kind}:${block.id}`;
    const row = this.rows.get(key);
    if (!row) return;
    if (row.newer) row.newer.older = row.older;
    else this.newest = row.older;
    if (row.older) row.older.newer = row.newer;
    this.rows.delete(key);
  }

  /** The newest visible intent, never a tool's command detail or body. A call
   *  whose input has not arrived leaves the older intent in place, so the walk
   *  passes only the calls that stream now. */
  latest(state: OutputBuilderIndexes, tools: ReadonlyMap<string, number>): { key: string; line: string } | undefined {
    for (let row = this.newest; row; row = row.older) {
      const index = row.kind === "tool" ? tools.get(row.id) ?? state.agentIndexById.get(row.id) : state.contentIndexById.get(contentKey("text", row.id));
      const block = index === undefined ? undefined : state.blocks[index];
      if ((block?.kind === "tool" || block?.kind === "agentGroup") && awaitsInput(block)) continue;
      let intent: string;
      switch (block?.kind) {
        case "agentGroup": intent = statedDescription(block) ?? block.label; break;
        case "text": intent = block.content; break;
        case "tool": intent = block.presentation.summary || block.presentation.name; break;
        default: return undefined;
      }
      return { key: `${row.kind}:${row.id}`, line: intentLine(intent) };
    }
    return undefined;
  }
}

export function insertOutputBlock(state: OutputBuilderIndexes, block: AnyBlock): number {
  if (block.kind === "userMessage" && block.pending) {
    state.blocks.push(block);
    return state.blocks.length - 1;
  }
  return insertBlockBeforePinnedTail(state.blocks, block, state.agentIndexById, state.contentIndexById);
}

export function hasQueuedUserMessage(state: OutputBuilderIndexes): boolean {
  for (const block of state.blocks) if (block.kind === "userMessage" && block.pending) return true;
  return false;
}

export interface DrainedUserMessage {
  readonly text: string;
  readonly index: number;
  /** True for the person's row; false for a message from another session. */
  readonly person: boolean;
}

/** Marks queued rows sent, restricted to matching identities when supplied. */
export function drainQueuedUserMessages(state: OutputBuilderIndexes, identity?: Pick<UserMessageBlock, "submissionIds" | "dispatchIds">): DrainedUserMessage[] {
  const drained: DrainedUserMessage[] = [];
  for (const [i, block] of state.blocks.entries()) {
    if (block.kind === "userMessage" && block.pending) {
      if (identity !== undefined && !block.submissionIds?.some((id) => identity.submissionIds?.includes(id)) && !block.dispatchIds?.some((id) => identity.dispatchIds?.includes(id))) continue;
      state.blocks[i] = { ...block, pending: false };
      drained.push({ text: block.content, index: i, person: block.from === undefined });
    }
  }
  return drained;
}

export function updateQuestionBlock(
  blocks: AnyBlock[],
  toolUseId: string,
  patch: QuestionAnswerRecord | { cancelled: true },
): number | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block || block.kind !== "question" || block.toolUseId !== toolUseId) continue;
    if (block.answers !== undefined || block.cancelled) return null;
    blocks[i] = { ...block, ...patch } satisfies QuestionBlock;
    return i;
  }
  return null;
}

export function pushQuestionBlock(
  state: OutputBuilderIndexes,
  toolUseId: string,
  questions: QuestionEntry[],
  timestamp: number,
): number {
  return insertOutputBlock(state, {
    kind: "question",
    toolUseId,
    questions,
    timestamp,
  });
}

export function enforceOutputBlockCap(state: OutputBuilderIndexes, blockCap: number, tools?: Map<string, number>, systems?: Set<string>): AnyBlock[] {
  if (state.blocks.length <= blockCap) return [];
  const overflow = state.blocks.length - blockCap;
  const evicted = overflow + Math.min(CAP_EVICTION_HEADROOM, blockCap);
  const removed = state.blocks.splice(0, evicted);
  rebuildBlockIndexes(state.blocks, state.agentIndexById, state.contentIndexById, tools, systems);
  return removed;
}

export function resolveUnresolvedChildren(children: ToolEntry[]): ToolEntry[] {
  return children.map((child) => (
    child.status === "completed" || child.status === "error" || child.status === "interrupted" || child.status === "blocked" ? child : { ...child, status: "completed" }
  ));
}

/** Return a new row, removing fields that the patch explicitly clears with undefined. */
export function applyToolPatch(tool: ToolEntry, patch: Partial<ToolEntry>): ToolEntry {
  const updated = { ...tool };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) Reflect.deleteProperty(updated, key);
    else Object.assign(updated, { [key]: value });
  }
  return updated;
}

export function patchStandaloneTool(
  blocks: AnyBlock[],
  blockIndex: number,
  patch: Partial<ToolEntry>,
): number | null {
  const block = blocks[blockIndex];
  if (!block || block.kind !== "tool") return null;
  blocks[blockIndex] = applyToolPatch(block, patch);
  return blockIndex;
}
