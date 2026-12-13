import type { AnyBlock, QuestionAnswerRecord, QuestionBlock, QuestionEntry, SystemWatch, ToolEntry, UserMessageBlock, WatchCommand, WatchCommandSeed } from "../../events/output-blocks.js";
import { watchEventLineCount } from "../../events/output-blocks.js";
import type { BackgroundCommandRecord } from "../../runtime-facts/runtime-fact-types.js";
import { insertBlockBeforePinnedTail, rebuildBlockIndexes } from "./structured-output-helpers.js";

const CAP_EVICTION_HEADROOM = 512;

/** The command record is the only link between a call and its process.
 *  Held notices may arrive after settlement and add a more precise outcome. */
export function recordedWatchCommand(record: BackgroundCommandRecord): WatchCommand {
  return { processId: record.processId, lineCount: 0, ...(record.state === "settled" ? { outcome: record.status } : {}) };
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

  patchPrior(id: string, patch: Partial<ToolEntry>) {
    const prior = this.earlier.get(id);
    if (!prior) return;
    prior.block = applyToolPatch(prior.block, patch);
    if (prior.block.watchCommand && !this.origins.has(prior.block.watchCommand.processId)) this.earlier.delete(id);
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

export function enforceOutputBlockCap(state: OutputBuilderIndexes, blockCap: number): AnyBlock[] {
  if (state.blocks.length <= blockCap) return [];
  const overflow = state.blocks.length - blockCap;
  const evicted = overflow + Math.min(CAP_EVICTION_HEADROOM, blockCap);
  const removed = state.blocks.splice(0, evicted);
  rebuildBlockIndexes(state.blocks, state.agentIndexById, state.contentIndexById);
  return removed;
}

export function resolveUnresolvedChildren(children: ToolEntry[]): ToolEntry[] {
  return children.map((child) => (
    child.status === "completed" || child.status === "error" || child.status === "interrupted" || child.status === "blocked" ? child : { ...child, status: "completed" }
  ));
}

function applyToolPatch(tool: ToolEntry, patch: Partial<ToolEntry>): ToolEntry {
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
