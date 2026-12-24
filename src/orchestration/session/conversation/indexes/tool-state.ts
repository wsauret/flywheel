import { Schema } from "effect"
import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import type { ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import { resolveSessionContentReference, type ContentResolver } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { SESSION_CONTENT_STAGE_BYTES } from "../../../../infra/substrate/session-content.js"
import { ToolStateChangesSchema, type ToolStateChanges, type ToolStateReference, type ToolStateSnapshot } from "../../../../infra/substrate/session-content-schema.js"
import { MAX_STATE_PAGE_ROWS, type AsyncEventReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import { canChangeToolState, type ConversationTreeFact } from "../conversation-facts.js"

const decodeDelta = Schema.decodeUnknownSync(ToolStateChangesSchema)
type Changes = Extract<ConversationTreeFact, { type: "chat.tool_state.changed" }>["payload"]["changes"]
type Values = Map<string, Map<string, string>>

/** One accepted change. `parent` is the id of the previous change on its ancestry. */
interface Revision {
  readonly parent: string | null
  readonly position: number
  readonly reference: ToolStateReference
}

/** The scalar part of the fold that its collections do not hold. `current`
 *  tells whether the value collections hold the values of `selected`. */
interface ToolStateFrontier {
  readonly revisions: number
  readonly selected: string | null
  readonly current: boolean
  readonly batch?: { readonly seq: number; readonly ids: readonly string[] }
}

function cached<T>(cache: Map<string, T>, name: string, create: () => T): T {
  let value = cache.get(name)
  if (!value) cache.set(name, value = create())
  return value
}

/** One fold's collections. Without pages they live only in memory. */
function toolCollections(pages: ProjectionPages | undefined) {
  const values = new Map<string, Map<string, string>>()
  return {
    revisions: pages?.map<Revision>("tool-revisions") ?? new Map<string, Revision>(),
    branches: pages?.map<string>("tool-branches") ?? new Map<string, string>(),
    owners: pages?.set("tool-owners") ?? new Set<string>(),
    values: (owner: string) => pages?.map<string>(`tool-values:${owner}`) ?? cached(values, owner, () => new Map()),
  }
}

function readDelta(content: ContentResolver, source: StoredFact, reference: ToolStateReference): ToolStateChanges {
  const text = resolveSessionContentReference(content, source.sessionId, reference.content, {
    eventType: source.type, eventPosition: source.position, aggregateId: source.aggregateId,
  })
  return decodeDelta(JSON.parse(text))
}

function applyDelta(values: Map<string, string>, delta: ToolStateChanges): void {
  for (const [key, value] of delta) {
    if (value === undefined) values.delete(key)
    else values.set(key, value)
  }
}

/** Each entry points to the last accepted change on its ancestry, even
 *  across a context reset. Only the active branch holds expanded values.
 *  Old revisions keep one source reference per save, not one slot per key.
 *  With pages, every collection and the frontier restore without a fold. */
export class ConversationToolState {
  #collections: ReturnType<typeof toolCollections>
  /** Set once a correction replaces this fold. The overlay holds the branches
   *  that the correction relinked, as they were here. Nothing else changes. */
  #retired?: { readonly overlay: ReadonlyMap<string, string | null>; readonly successor: ConversationToolState }
  #revisions: number
  #selected: string | null
  #current: boolean
  #batch: ToolStateFrontier["batch"]

  readonly #reader: AsyncEventReadSurface

  /** `snapshot` is a frontier this fold saved with the same pages. */
  constructor(reader: AsyncEventReadSurface, pages?: ProjectionPages, snapshot?: ToolStateFrontier) {
    this.#reader = reader
    this.#collections = toolCollections(pages)
    this.#revisions = snapshot?.revisions ?? 0
    this.#selected = snapshot?.selected ?? null
    this.#current = snapshot?.current ?? true
    this.#batch = snapshot?.batch
  }

  /** The immutable scalars that restore this fold together with its pages. */
  frontier(): ToolStateFrontier {
    return Object.freeze({
      revisions: this.#revisions, selected: this.#selected, current: this.#current,
      ...(this.#batch ? { batch: this.#batch } : {}),
    })
  }

  /** Only this batch can receive the next annotation. */
  append(seq: number, entries: readonly ConversationEntry[]): void {
    this.#batch = Object.freeze({ seq, ids: Object.freeze(entries.map(entry => entry.id)) })
    for (const entry of entries) this.#inherit(entry)
  }

  /** Bind a sibling fact only to the results accepted in its own batch.
   *  An unreadable change becomes a gap, not a change to another result.
   *  `entriesById` holds the accepted batch, also after a restore. */
  annotate(event: StoredFact, changes: Changes, content: ContentResolver, gap: (ordinal: number) => void,
    entriesById: { readonly [entryId: string]: ConversationEntry }): ConversationEntry[] {
    const batch = this.#batch
    if (!batch || batch.seq + 1 !== event.seq) {
      gap(0)
      return []
    }
    const pending = new Map(changes.map((change, ordinal) => [change.entryId, { ...change, ordinal }]))
    const annotated: ConversationEntry[] = []
    for (const id of batch.ids) {
      // SAFETY: the fold accepted the batch into entriesById before it appended it here.
      const entry = entriesById[id]!
      const change = pending.get(id)
      if (!change) {
        if (annotated.length > 0) this.#inherit(entry)
        continue
      }
      pending.delete(id)
      const { toolState, toolUseId, ordinal } = change
      if (entry.kind !== "message" || entry.message.kind !== "toolResult" || entry.message.toolUseId !== toolUseId || !canChangeToolState(entry, toolState)) {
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

  /** A correction can change a parent. The next fold shares every collection
   *  and relinks only the descendants. This fold keeps their earlier links in
   *  memory, so its captures read what they captured. The selected values stay
   *  current when the selected change is the same, because a change never changes. */
  corrected(descendants: readonly ConversationEntry[], leafId: string | null): ConversationToolState {
    const next = new ConversationToolState(this.#reader)
    next.#collections = this.#collections
    next.#revisions = this.#revisions
    next.#selected = this.#selected
    next.#current = this.#current
    const overlay = new Map<string, string | null>()
    for (const entry of descendants) {
      if (!overlay.has(entry.id)) overlay.set(entry.id, this.#collections.branches.get(entry.id) ?? null)
      next.#link(entry)
    }
    this.#retired = { overlay, successor: next }
    this.#current = false
    next.#select(next.#branch(leafId))
    return next
  }

  #branch(id: string | null): string | null {
    if (id === null) return null
    const retired = this.#retired
    if (!retired) return this.#collections.branches.get(id) ?? null
    const branch = retired.overlay.get(id)
    return branch === undefined ? retired.successor.#branch(id) : branch
  }

  #revision(id: string): Revision {
    // SAFETY: a revision is stored before any branch or child names it.
    return this.#collections.revisions.get(id)!
  }

  #select(branch: string | null): void {
    if (branch === this.#selected) return
    this.#selected = branch
    this.#current = branch === null
    if (this.#current) this.#replaceValues(new Map())
  }

  #replaceValues(values: Values): void {
    const { owners } = this.#collections
    for (const owner of owners) this.#collections.values(owner).clear()
    owners.clear()
    for (const [owner, entries] of values) {
      owners.add(owner)
      const stored = this.#collections.values(owner)
      for (const [key, value] of entries) stored.set(key, value)
    }
  }

  #inherit(entry: ConversationEntry, change?: { position: number; delta: ToolStateChanges }): void {
    const branch = this.#link(entry, change)
    this.#select(entry.kind === "leaf" ? this.#branch(entry.targetId) : branch)
  }

  /** Link the entry to the last change on its ancestry, and apply its own
   *  change to the selected values when it extends the selected branch. */
  #link(entry: ConversationEntry, change?: { position: number; delta: ToolStateChanges }): string | null {
    const { branches } = this.#collections
    const parent = this.#branch(entry.parentId)
    const reference = entry.kind === "message" && entry.message.kind === "toolResult" ? entry.message.toolState : undefined
    let branch = parent
    if (reference) {
      // A restatement keeps the annotation's original source position.
      const restated = branches.get(entry.id)
      const position = change?.position ?? (restated === undefined ? undefined : this.#revision(restated).position)
      if (position === undefined) throw new Error("Missing tool state source")
      branch = String(this.#revisions++)
      this.#collections.revisions.set(branch, Object.freeze({ parent, position, reference }))
      if (change && parent === this.#selected && this.#current) {
        this.#collections.owners.add(reference.owner)
        applyDelta(this.#collections.values(reference.owner), change.delta)
        this.#selected = branch
      }
    }
    if (branch !== null) branches.set(entry.id, branch)
    else branches.delete(entry.id)
    return branch
  }

  /** Read the captured branch, not the current provider context. A rewind
   *  or correction alone needs reconstruction. A missing source fails the
   *  read rather than returning an incomplete snapshot. */
  async snapshot(leafId: string | null, owner: string): Promise<ToolStateSnapshot> {
    const branch = this.#branch(leafId)
    if (branch === null) return []
    if (branch === this.#selected && this.#current) {
      // An owner without a collection has no values. Do not create one to read it.
      if (!this.#collections.owners.has(owner)) return []
      return Array.from(this.#collections.values(owner))
    }
    const values = await this.#reconstruct(branch)
    // A newer selection can land while the source pages load. A retired fold
    // shares its collections with its successor, so it never writes them.
    if (branch === this.#selected && !this.#current && !this.#retired) {
      this.#replaceValues(values)
      this.#current = true
    }
    return Array.from(values.get(owner) ?? [])
  }

  async #reconstruct(branch: string): Promise<Values> {
    const path: Revision[] = []
    for (let id: string | null = branch; id !== null;) {
      const revision = this.#revision(id)
      path.push(revision)
      id = revision.parent
    }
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
        const owned = cached(values, reference.owner, () => new Map())
        applyDelta(owned, readDelta(source.content, source.fact, reference))
      }
      if (path.length > 0) await yieldToNextTask()
    }
    return values
  }
}
