import { HashSet } from "effect"
import type { ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { ConversationEntry } from "../conversation-entry-types.js"

interface IdentityChanges {
  readonly added: readonly string[]
  readonly removed: readonly string[]
}

/** Content-bound identities mentioned by user-role or system-role context.
 * Each branch shares its parent's immutable set. A reset starts a new set,
 * so a reference to an older view never changes under a reader. */
export class ContextContentIdentities {
  constructor(
    readonly values: HashSet.HashSet<string> = HashSet.empty(),
    private readonly previous?: ContextContentIdentities,
    private readonly added: readonly string[] = [],
    private readonly removed: readonly string[] = [],
    private readonly depth = 0,
  ) {}

  has(identity: string): boolean {
    return HashSet.has(this.values, identity)
  }

  /** Append-only context visits only new identities. A branch switch or
   * compaction compares the two selected generations, not their transcripts. */
  changesSince(previous: ContextContentIdentities | undefined): IdentityChanges {
    if (this === previous) return { added: [], removed: [] }
    if (previous) {
      const changed = new Set([...this.added, ...this.removed])
      for (let current = this.previous; current && current.depth >= previous.depth; current = current.previous) {
        if (current === previous) return {
          added: [...changed].filter(id => this.has(id) && !previous.has(id)),
          removed: [...changed].filter(id => !this.has(id) && previous.has(id)),
        }
        for (const id of current.added) changed.add(id)
        for (const id of current.removed) changed.add(id)
      }
    }
    return {
      added: [...HashSet.difference(this.values, previous?.values ?? HashSet.empty())],
      removed: previous ? [...HashSet.difference(previous.values, this.values)] : [],
    }
  }

  appendText(text: string): ContextContentIdentities {
    return this.withMembership(contentIdentities(text), () => true)
  }

  withMembership(identities: Iterable<string>, present: (identity: string) => boolean): ContextContentIdentities {
    let values = this.values
    const added: string[] = []
    const removed: string[] = []
    for (const identity of identities) {
      const include = present(identity)
      if (HashSet.has(values, identity) === include) continue
      values = include ? HashSet.add(values, identity) : HashSet.remove(values, identity)
      if (include) added.push(identity)
      else removed.push(identity)
    }
    return values === this.values ? this : new ContextContentIdentities(values, this, added, removed, this.depth + 1)
  }
}

function* contentIdentities(text: string): Generator<string> {
  // Lookahead preserves substring membership when a person embeds a
  // lowercase SHA-256 identity in a longer hex string.
  for (const match of text.matchAll(/(?=([a-f0-9]{64}))/g)) {
    // SAFETY: the lookahead has one required capture.
    yield match[1]!
  }
}

interface EntryContext {
  readonly content: ContextContentIdentities
  readonly anchors: ContextContentIdentities
}

type Entries = { readonly [entryId: string]: ConversationEntry }

/** The selection that a saved fold keeps, updated by each change of the
 *  selection: the selected source's content, the anchors of that source
 *  that a gap names, the selected identities, and the count of each identity
 *  that an active gap holds. */
interface SavedSelection {
  readonly content: Set<string>
  readonly anchors: Set<string>
  readonly identities: Set<string>
  readonly gapCounts: Map<string, number>
}

const restoredSet = (values: Iterable<string>) => new ContextContentIdentities(HashSet.fromIterable(values))

/** The conversation projection owns this derived selection beside entriesById.
 * Retained compaction input and its concurrently committed suffix follow the
 * same boundary as reconstructRawSessionMessages. */
export class ConversationContextIdentities {
  private readonly byEntry = new Map<string, EntryContext>()
  // Entry ids are nonempty. The empty key names gaps before the first entry.
  private readonly empty: EntryContext = {
    content: new ContextContentIdentities(),
    anchors: new ContextContentIdentities().withMembership([""], () => true),
  }
  private readonly gapsByAnchor: Map<string, readonly string[]>
  private readonly gaps: { anchor: string; identities: readonly string[] }[] = []
  private gapPosition = 0
  private readonly activeGapCounts = new Map<string, number>()
  private selected?: { source: EntryContext; identities: ContextContentIdentities }
  private readonly saved: SavedSelection | undefined
  /** The leaf of the saved selection until its first use reads it. */
  private restoring: { readonly leafId: string | null } | undefined
  private entries: Entries

  /** A restored instance holds the saved selection only, read on first use.
   *  The context of another entry, such as a rewind target, folds once from
   *  `entries`. */
  constructor(pages?: ProjectionPages, restored?: { readonly leafId: string | null }, entries: Entries = {}) {
    this.gapsByAnchor = pages?.map("context-gaps") ?? new Map()
    this.saved = pages && {
      content: pages.set("context-content"), anchors: pages.set("context-anchors"),
      identities: pages.set("context-identities"), gapCounts: pages.map("context-gap-counts"),
    }
    this.entries = entries
    this.restoring = restored
  }

  /** Reads the saved selection. Its leaf is an anchor too, so a gap that
   *  folds at that leaf joins the selection. */
  private restore(): void {
    const restored = this.restoring
    if (!restored || !this.saved) return
    this.restoring = undefined
    let source = this.empty
    if (restored.leafId !== null) {
      source = { content: restoredSet(this.saved.content), anchors: restoredSet([...this.saved.anchors, restored.leafId]) }
      this.byEntry.set(restored.leafId, source)
    }
    this.selected = { source, identities: restoredSet(this.saved.identities) }
    for (const [identity, count] of this.saved.gapCounts) this.activeGapCounts.set(identity, count)
  }

  /** The identities of the context at `entryId`. Each call updates the saved
   *  selection by the change from the previous one, so a save costs no
   *  rebuild of it. */
  at(entryId: string | null): ContextContentIdentities {
    this.restore()
    const source = this.sourceAt(entryId)
    const previous = this.selected
    const content = source.content.changesSince(previous?.source.content)
    const changed = new Set([...content.added, ...content.removed])
    const changeGapCount = (identity: string, delta: number) => {
      const count = (this.activeGapCounts.get(identity) ?? 0) + delta
      if (count === 0) this.activeGapCounts.delete(identity)
      else this.activeGapCounts.set(identity, count)
      if (count === 0) this.saved?.gapCounts.delete(identity)
      else this.saved?.gapCounts.set(identity, count)
      changed.add(identity)
    }
    for (const gap of this.gaps.slice(this.gapPosition)) {
      if (previous?.source.anchors.has(gap.anchor)) {
        for (const identity of gap.identities) changeGapCount(identity, 1)
      }
    }
    this.gapPosition = this.gaps.length
    const anchors = source.anchors.changesSince(previous?.source.anchors)
    for (const anchor of anchors.removed) {
      for (const identity of this.gapsByAnchor.get(anchor) ?? []) changeGapCount(identity, -1)
    }
    for (const anchor of anchors.added) {
      for (const identity of this.gapsByAnchor.get(anchor) ?? []) changeGapCount(identity, 1)
    }
    const identities = (previous?.identities ?? this.empty.content).withMembership(changed,
      identity => source.content.has(identity) || this.activeGapCounts.has(identity))
    this.selected = { source, identities }
    if (this.saved) {
      const { saved } = this
      for (const identity of content.added) saved.content.add(identity)
      for (const identity of content.removed) saved.content.delete(identity)
      // A source keeps only the anchors that some gap names, because only
      // those change a selection.
      for (const anchor of anchors.added) if (this.gapsByAnchor.has(anchor)) saved.anchors.add(anchor)
      for (const anchor of anchors.removed) saved.anchors.delete(anchor)
      for (const identity of changed) {
        if (identities.has(identity)) saved.identities.add(identity)
        else saved.identities.delete(identity)
      }
    }
    return identities
  }

  appendGap(anchorLeafId: string | null, raw: string): void {
    const anchor = anchorLeafId ?? ""
    const recorded = this.gapsByAnchor.get(anchor) ?? []
    const known = new Set(recorded)
    const identities: string[] = []
    for (const identity of contentIdentities(raw)) {
      if (known.has(identity)) continue
      known.add(identity)
      identities.push(identity)
    }
    if (identities.length === 0) return
    this.gapsByAnchor.set(anchor, [...recorded, ...identities])
    this.gaps.push({ anchor, identities })
  }

  append(entry: ConversationEntry, entriesById: Entries): void {
    this.restore()
    this.entries = entriesById
    const parent = this.sourceAt(entry.parentId)
    let context = parent.content
    let anchors = parent.anchors.withMembership([entry.id], () => true)
    if (entry.kind === "compaction") {
      context = this.empty.content
      anchors = new ContextContentIdentities().withMembership([entry.sourceLeafId, entry.id], () => true)
      if (entry.mode !== "reset") {
        for (const message of entry.retainedMessages) context = context.appendText(message.content)
      }
      const suffix: ConversationEntry[] = []
      let current = entry.parentId === null ? undefined : entriesById[entry.parentId]
      while (current && current.id !== entry.sourceLeafId) {
        suffix.push(current)
        current = current.parentId === null ? undefined : entriesById[current.parentId]
      }
      for (const item of suffix.toReversed()) {
        context = appendEntryText(context, item)
        anchors = anchors.withMembership([item.id], () => true)
      }
    } else {
      context = appendEntryText(context, entry)
    }
    this.byEntry.set(entry.id, { content: context, anchors })
  }

  private sourceAt(entryId: string | null): EntryContext {
    if (entryId === null) return this.empty
    const known = this.byEntry.get(entryId)
    if (known) return known
    // A restored fold holds only its selected source. An older entry folds
    // its ancestry once, from the nearest entry that this instance holds.
    const path: ConversationEntry[] = []
    for (let id: string | null = entryId; id !== null && !this.byEntry.has(id);) {
      const entry: ConversationEntry | undefined = this.entries[id]
      if (!entry) throw new Error(`Conversation context has no entry ${id}`)
      path.push(entry)
      id = entry.parentId
    }
    for (const entry of path.toReversed()) this.append(entry, this.entries)
    // SAFETY: the loop above appended `entryId` last.
    return this.byEntry.get(entryId)!
  }
}

function appendEntryText(context: ContextContentIdentities, entry: ConversationEntry): ContextContentIdentities {
  if (entry.kind === "branch_summary") return context.appendText(`<branchSummary fromId="${entry.fromId}">${entry.summary}</branchSummary>`)
  if (entry.kind !== "message" || entry.displayOnly || (entry.message.kind !== "user" && entry.message.kind !== "system")) return context
  const content = entry.message.content
  return context.appendText(typeof content === "string" ? content : content.filter(block => block.type === "text").map(block => block.text).join("\n"))
}
