import { Schema } from "effect"
import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import { resolveSessionContentReference, type ContentResolver } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { SESSION_CONTENT_STAGE_BYTES } from "../../../../infra/substrate/session-content.js"
import { ToolStateChangesSchema, type ToolStateChanges, type ToolStateReference, type ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import { MAX_STATE_PAGE_ROWS, type AsyncEventReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import { canChangeToolState, type ConversationTreeFact } from "../conversation-facts.js"

const decodeDelta = Schema.decodeUnknownSync(ToolStateChangesSchema)
type Changes = Extract<ConversationTreeFact, { type: "chat.tool_state.changed" }>["payload"]["changes"]
type Values = Map<string, Map<string, string>>

interface Revision {
  readonly parent: Revision | undefined
  readonly position: number
  readonly reference: ToolStateReference
}

function readDelta(content: ContentResolver, source: StoredFact, reference: ToolStateReference): ToolStateChanges {
  const text = resolveSessionContentReference(content, source.sessionId, reference.content, {
    eventType: source.type, eventPosition: source.position, aggregateId: source.aggregateId,
  })
  return decodeDelta(JSON.parse(text))
}

function applyDelta(values: Values, owner: string, delta: ToolStateChanges): void {
  const current = values.get(owner) ?? new Map<string, string>()
  for (const [key, value] of delta) {
    if (value === undefined) current.delete(key)
    else current.set(key, value)
  }
  values.set(owner, current)
}

/** Each entry points to the last accepted change on its ancestry, even
 *  across a context reset. Only the active branch holds expanded values.
 *  Old revisions keep one source reference per save, not one slot per key. */
export class ConversationToolState {
  readonly #branches = new Map<string, Revision>()
  #selected: Revision | undefined
  #values: Values | undefined = new Map()
  #batch?: { readonly seq: number; readonly entries: readonly ConversationEntry[] }

  readonly #reader: AsyncEventReadSurface

  constructor(reader: AsyncEventReadSurface) {
    this.#reader = reader
  }

  /** Only this batch can receive the next annotation. */
  append(seq: number, entries: readonly ConversationEntry[]): void {
    this.#batch = { seq, entries }
    for (const entry of entries) this.#inherit(entry)
  }

  /** Bind a sibling fact only to the results accepted in its own batch.
   *  An unreadable change becomes a gap, not a change to another result. */
  annotate(event: StoredFact, changes: Changes, content: ContentResolver, gap: (ordinal: number) => void): ConversationEntry[] {
    const batch = this.#batch
    if (!batch || batch.seq + 1 !== event.seq) {
      gap(0)
      return []
    }
    const pending = new Map(changes.map((change, ordinal) => [change.entryId, { ...change, ordinal }]))
    const annotated: ConversationEntry[] = []
    for (const entry of batch.entries) {
      const change = pending.get(entry.id)
      if (!change) {
        if (annotated.length > 0) this.#inherit(entry)
        continue
      }
      pending.delete(entry.id)
      const { toolState, toolUseId, ordinal } = change
      if (entry.kind !== "message" || entry.message.kind !== "toolResult" || entry.message.toolUseId !== toolUseId || !canChangeToolState(entry)) {
        gap(ordinal)
        this.#inherit(entry)
        continue
      }
      let delta: ToolStateChanges
      try {
        delta = readDelta(content, event, toolState)
      } catch {
        gap(ordinal)
        this.#inherit(entry)
        continue
      }
      const updated = { ...entry, message: { ...entry.message, toolState } }
      annotated.push(updated)
      this.#inherit(updated, { position: event.position, delta })
    }
    for (const { ordinal } of pending.values()) gap(ordinal)
    return annotated
  }

  /** A correction can change a parent. Relink descendants without changing
   *  earlier captures or opening any old value trees during the fold. */
  corrected(descendants: readonly ConversationEntry[], leafId: string | null): ConversationToolState {
    const next = new ConversationToolState(this.#reader)
    for (const [id, branch] of this.#branches) next.#branches.set(id, branch)
    for (const entry of descendants) next.#inherit(entry)
    next.#select(next.#branch(leafId))
    return next
  }

  #branch(id: string | null): Revision | undefined {
    return id === null ? undefined : this.#branches.get(id)
  }

  #select(branch: Revision | undefined): void {
    if (branch === this.#selected) return
    this.#selected = branch
    this.#values = branch ? undefined : new Map()
  }

  #inherit(entry: ConversationEntry, change?: { position: number; delta: ToolStateChanges }): void {
    const parent = this.#branch(entry.parentId)
    const reference = entry.kind === "message" && entry.message.kind === "toolResult" ? entry.message.toolState : undefined
    let branch = parent
    if (reference) {
      // A restatement keeps the annotation's original source position.
      const position = change?.position ?? this.#branches.get(entry.id)?.position
      if (position === undefined) throw new Error("Missing tool state source")
      branch = { parent, position, reference }
      if (change && parent === this.#selected && this.#values) {
        applyDelta(this.#values, reference.owner, change.delta)
        this.#selected = branch
      }
    }
    if (branch) this.#branches.set(entry.id, branch)
    else this.#branches.delete(entry.id)
    this.#select(entry.kind === "leaf" ? this.#branch(entry.targetId) : branch)
  }

  /** Read the captured branch, not the current provider context. A rewind
   *  or correction alone needs reconstruction. A missing source fails the
   *  read rather than returning an incomplete snapshot. */
  async snapshot(leafId: string | null, owner: string): Promise<ToolStateSnapshot> {
    const branch = this.#branch(leafId)
    if (!branch) return []
    let values = branch === this.#selected ? this.#values : undefined
    if (!values) {
      values = await this.#reconstruct(branch)
      // A newer selection can land while the source pages load.
      if (branch === this.#selected) this.#values = values
    }
    return Array.from(values.get(owner) ?? [])
  }

  async #reconstruct(branch: Revision): Promise<Values> {
    const path: Revision[] = []
    for (let current: Revision | undefined = branch; current; current = current.parent) path.push(current)
    const values: Values = new Map()
    while (path.length > 0) {
      const batch: Revision[] = []
      const positions = new Set<number>()
      let bytes = 0
      // A single fact can hold several changes. Hydrate it only once.
      while (path.length > 0) {
        // SAFETY: the loop condition proves a last revision.
        const next = path.at(-1)!
        if (!positions.has(next.position) && (positions.size >= MAX_STATE_PAGE_ROWS || bytes >= SESSION_CONTENT_STAGE_BYTES)) break
        batch.push(next)
        positions.add(next.position)
        bytes += next.reference.content.bytes
        path.pop()
      }
      const sources = new Map<number, { fact: StoredFact; content: ContentResolver }>()
      const query = { positions: [...positions] }
      let after = 0
      while (true) {
        // Historical captures retain references only. Read their exact source pages together.
        const page = await this.#reader.readPage(query, undefined, after, false, "eager")
        for (const fact of page.facts) {
          if (fact instanceof Error) throw fact
          sources.set(fact.position, { fact, content: page.toolContent })
        }
        if (page.continuationPosition === null) break
        after = page.continuationPosition
      }
      // Ancestry, not page order, decides which call wins after a correction.
      for (const { position, reference } of batch) {
        const source = sources.get(position)
        if (!source) throw new Error("Missing tool state source")
        applyDelta(values, reference.owner, readDelta(source.content, source.fact, reference))
      }
      if (path.length > 0) await yieldToNextTask()
    }
    return values
  }
}
