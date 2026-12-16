import type { ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import { isRecoveredToolResultEntryId } from "./recovered-result-ids.js"

type Entries = { readonly [entryId: string]: ConversationEntry }

/** The scalars of the selected branch that a saved fold restores. */
export interface BranchSelection {
  readonly leafId: string | null
  /** The directory of the newest moved result on the selected branch. */
  readonly executionDirectory?: string
}

/** Where a result of a call stands, as recovery and the writer ask:
 *  - `any-branch`: any branch holds one, as finalized-result recovery reads it.
 *  - `branch`: the selected branch holds one.
 *  - `own-turn`: the selected branch holds one that its own turn committed,
 *    not one that recovery committed for a dead owner.
 *  - `settled`: the selected branch holds one that is not marked interrupted. */
export type BranchResult = "any-branch" | "branch" | "own-turn" | "settled"

/** Tool-result evidence that recovery and the writer ask about by call id,
 *  so that neither walks the history. */
export class BranchEvidence {
  readonly #derivatives: Set<string>
  readonly #replies: Set<string>
  readonly #answers: Set<string>
  readonly #settled: Set<string>
  #selection: BranchSelection
  /** The entries of the newest appended batch. A move annotates only them. */
  #batch = new Set<string>()

  constructor(pages?: ProjectionPages, selection?: BranchSelection) {
    this.#selection = selection ?? { leafId: null }
    this.#derivatives = pages?.set("branch-derivatives") ?? new Set()
    this.#replies = pages?.set("branch-replies") ?? new Set()
    this.#answers = pages?.set("branch-answers") ?? new Set()
    this.#settled = pages?.set("branch-settled") ?? new Set()
  }

  /** Whether a result of the call stands as `result` names. */
  hasResult(toolUseId: string, result: BranchResult): boolean {
    switch (result) {
      case "any-branch": return this.#derivatives.has(toolUseId)
      case "branch": return this.#replies.has(toolUseId)
      case "own-turn": return this.#answers.has(toolUseId)
      case "settled": return this.#settled.has(toolUseId)
    }
  }

  get selection(): BranchSelection {
    return this.#selection
  }

  /** Starts the next appended batch. */
  batch(): void {
    this.#batch = new Set()
  }

  append(entry: ConversationEntry, entries: Entries): void {
    this.#batch.add(entry.id)
    if (entry.kind === "message" && entry.message.kind === "toolResult") this.#derivatives.add(entry.message.toolUseId)
    if (entry.kind === "leaf") this.#select(entry.targetId, entries)
    else if (entry.parentId === this.#selection.leafId) this.#extend(entry)
    else this.#select(entry.id, entries)
  }

  /** A move fact follows its own batch, so the walk stays inside that batch. */
  moved(entries: Entries): void {
    for (let id = this.#selection.leafId; id !== null && this.#batch.has(id);) {
      const entry = entries[id]
      if (!entry) return
      if (entry.kind === "message" && entry.message.kind === "toolResult" && entry.message.executionDirectory !== undefined) {
        this.#selection = { ...this.#selection, executionDirectory: entry.message.executionDirectory }
        return
      }
      id = entry.parentId
    }
  }

  /** A correction restates entries in place. It is recorded once for each
   *  damaged conversation, so a full pass is not on a hot path. */
  corrected(leafId: string | null, entries: Entries): void {
    this.#derivatives.clear()
    for (const entry of Object.values(entries)) {
      if (entry.kind === "message" && entry.message.kind === "toolResult") this.#derivatives.add(entry.message.toolUseId)
    }
    this.#select(leafId, entries)
  }

  /** A switch to another branch, such as a rewind or a fork, is an explicit
   *  person action, so it reads the new branch once. */
  #select(leafId: string | null, entries: Entries): void {
    this.#replies.clear()
    this.#answers.clear()
    this.#settled.clear()
    this.#selection = { leafId: null }
    const branch: ConversationEntry[] = []
    for (let id = leafId; id !== null;) {
      const entry: ConversationEntry | undefined = entries[id]
      if (!entry) break
      branch.push(entry)
      id = entry.parentId
    }
    for (const entry of branch.toReversed()) this.#extend(entry)
  }

  #extend(entry: ConversationEntry): void {
    const message = entry.kind === "message" ? entry.message : undefined
    const result = message?.kind === "toolResult" ? message : undefined
    if (result) this.#replies.add(result.toolUseId)
    if (result && !isRecoveredToolResultEntryId(entry.id)) this.#answers.add(result.toolUseId)
    if (result && result.interrupted !== true) this.#settled.add(result.toolUseId)
    const executionDirectory = result?.executionDirectory ?? this.#selection.executionDirectory
    this.#selection = { leafId: entry.id, ...(executionDirectory === undefined ? {} : { executionDirectory }) }
  }
}
