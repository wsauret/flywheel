import type { AnyBlock, ToolEntry } from "../../events/output-blocks.js";

// Index of the first block in the pinned tail. New timeline content inserts at
// this index, landing above queued user messages.
function pinnedTailIndex(blocks: AnyBlock[]): number {
  let idx = blocks.length;
  while (idx > 0) {
    const block = blocks[idx - 1];
    if (block?.kind === "userMessage" && block.pending) {
      idx--;
      continue;
    }
    break;
  }
  return idx;
}

export function insertBlockBeforePinnedTail(
  blocks: AnyBlock[],
  block: AnyBlock,
  agentIndexById: Map<string, number>,
  contentIndexById: Map<string, number>,
): number {
  const idx = pinnedTailIndex(blocks);
  if (idx < blocks.length) {
    blocks.splice(idx, 0, block);
    for (const [id, agentIdx] of agentIndexById) {
      if (agentIdx >= idx) agentIndexById.set(id, agentIdx + 1);
    }
    for (const [id, contentIdx] of contentIndexById) {
      if (contentIdx >= idx) contentIndexById.set(id, contentIdx + 1);
    }
    return idx;
  }
  blocks.push(block);
  return blocks.length - 1;
}

/** Drop undefined values so a spread patches only the fields the caller provided. */
export function definedProps<T extends object>(props: T): Partial<T> {
  // SAFETY: The filter removes only undefined values, while Object.fromEntries erases the generic key correlation.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: Object.fromEntries erases generic key and value correlation
  return Object.fromEntries(Object.entries(props).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** The key of a text or thinking row in the content index: the row's kind and
 *  id, the identity every client keys it by. A thought that streamed under a
 *  coordinate that a text run later took is a different row from that run. */
export function contentKey(kind: "text" | "thinking", id: string): string {
  return `${kind}:${id}`;
}

/** Inserts one block at `place` and corrects the entry of each later block. It adds no entry, because a finished turn
 *  drops the entries of its rows. */
export function insertBlockAt(blocks: AnyBlock[], place: number, inserted: AnyBlock, agentIndexById: Map<string, number>, contentIndexById: Map<string, number>, toolIndexById: Map<string, number>): void {
  const move = (index: Map<string, number>, key: string, at: number): void => { if (index.has(key)) index.set(key, at); };
  blocks.splice(place, 0, inserted);
  for (let at = place + 1; at < blocks.length; at++) {
    const block = blocks[at];
    if (block?.kind === "agentGroup") move(agentIndexById, block.id, at);
    else if (block?.kind === "text" || block?.kind === "thinking") move(contentIndexById, contentKey(block.kind, block.id), at);
    else if (block?.kind === "tool") move(toolIndexById, block.id, at);
  }
}

export function rebuildBlockIndexes(
  blocks: AnyBlock[],
  agentIndexById: Map<string, number>,
  contentIndexById: Map<string, number>,
  toolIndexById?: Map<string, number>,
  systemIds?: Set<string>,
): void {
  agentIndexById.clear();
  contentIndexById.clear();
  toolIndexById?.clear();
  systemIds?.clear();
  for (const [i, block] of blocks.entries()) {
    if (block.kind === "agentGroup") agentIndexById.set(block.id, i);
    if (block.kind === "text" || block.kind === "thinking") contentIndexById.set(contentKey(block.kind, block.id), i);
    if (block.kind === "tool") toolIndexById?.set(block.id, i);
    if (block.kind === "system") systemIds?.add(block.id);
  }
}

/** Where the calls of each script stand: directly after the script, in call order, as the stored transcript orders
 *  them, so both sides count the same index (ARCH-PROTOCOL-054). It remembers the last row of each script, so a script
 *  of many calls finds the place of its next row without a walk over the earlier ones. */
export class ScriptCallRows {
  private readonly last = new Map<string, { readonly id: string; readonly calls: number }>();
  /** Scripts that made a call and whose own row has not arrived. */
  private readonly early = new Set<string>();
  clear(): void {
    this.last.clear();
    this.early.clear();
  }
  /** Answers whether the row of `script` must now state that it made a call. A script whose row has not arrived is
   *  remembered for `arrive`. */
  noteCall(script: string, blocks: readonly AnyBlock[], toolIndexById: ReadonlyMap<string, number>): boolean {
    const at = toolIndexById.get(script);
    if (at === undefined) this.early.add(script);
    const row = at === undefined ? undefined : blocks[at];
    return row?.kind === "tool" && row.madeCalls !== true;
  }
  /** The row that enters the transcript, which states a call that the script made before it. */
  arrive(row: ToolEntry): ToolEntry { return this.early.delete(row.id) ? { ...row, madeCalls: true } : row; }
  /** Forgets each script whose last row left the transcript. */
  prune(toolIndexById: ReadonlyMap<string, number>): void {
    for (const [script, { id }] of this.last) if (!toolIndexById.has(id)) this.last.delete(script);
  }
  track(script: string, id: string): void {
    this.last.set(script, { id, calls: (this.last.get(script)?.calls ?? 0) + 1 });
  }
  /** The index that the next call of `script` takes among other rows, or nothing when it goes to the end. */
  place(script: string, blocks: readonly AnyBlock[], toolIndexById: ReadonlyMap<string, number>): number | undefined {
    const last = this.last.get(script);
    const at = toolIndexById.get(last?.id ?? script);
    if (at === undefined) return undefined;
    let end = at + 1;
    // The rows that history seeded name no script, so the first live call finds their end.
    if (last === undefined) while (isScriptCall(blocks[end])) end += 1;
    return end < blocks.length ? end : undefined;
  }
  /** Moves the calls that arrived before the row of their script to their place after it, and answers how many moved.
   *  They stand together, because each one was placed after the one before. */
  adopt(script: string, scriptIndex: number, blocks: AnyBlock[], toolIndexById: ReadonlyMap<string, number>): number {
    const last = this.last.get(script);
    const end = last === undefined ? undefined : toolIndexById.get(last.id);
    if (last === undefined || end === undefined) return 0;
    const calls = blocks.splice(Math.max(0, end - last.calls + 1), Math.min(last.calls, end + 1));
    blocks.splice(scriptIndex - calls.length + 1, 0, ...calls);
    return calls.length;
  }
}

function isScriptCall(block: AnyBlock | undefined): boolean {
  return block?.kind === "tool" && block.runCategoryOverride === "execute";
}
