/** The project's memory journal: every recorded memory write and curation
 *  proposal, folded once into one held projection and advanced by each new
 *  fact (ARCH-LEARNING-028, ARCH-SUBSTRATE-017).
 *
 *  Two readers share it. The curation triggers of a chat read the latest
 *  proposal, the store state each store was last reviewed in, and the
 *  per-store write counts since it, which the fold keeps current at the cost
 *  of one fact. The memory history reads the records
 *  themselves, newest first, with a gap wherever a write starts from a store
 *  state that the write before it did not leave. */

import type { LearningScope } from "../../../../infra/definitions/learning/learning-scope.js"
import { LEARNING_REACHES } from "../../../../infra/definitions/learning/learning-scope.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import type { MemoryCurationProposedFact, MemoryCurationReason, MemoryWrittenFact } from "../../../../workflows/learning/memory/memory-facts.js"
import type { SkillReviewCompletedFact } from "../../../../workflows/skills/skill-facts.js"
import { parseSessionFact } from "../../../session/persistence/session-fact-registry.js"
import type { MemoryCurationState, MemoryCurationStateResult } from "./memory-curation-contract.js"

interface MemoryWriteRecord {
  readonly kind: "write"
  readonly position: number
  readonly timestamp: number
  readonly write: MemoryWrittenFact["payload"]
}

interface CurationRecord {
  readonly kind: "proposal"
  readonly position: number
  readonly timestamp: number
  readonly proposal: MemoryCurationProposedFact["payload"]
}

export class MemoryJournal {
  readonly writes: MemoryWriteRecord[] = []
  readonly proposals: CurationRecord[] = []
  /** The model of each learning review run, for the writes it made. */
  private readonly reviewModels = new Map<string, string>()
  private readonly sinceProposal = { project: 0, global: 0 } satisfies { [K in LearningScope]: number }
  private readonly reviewed: { [K in LearningScope]?: string } = {}

  get latestProposal(): CurationRecord | undefined {
    return this.proposals.at(-1)
  }

  /** The content identity of `target` that the latest curation reviewed:
   *  the state the proposal read, or the state that its own maintenance
   *  writes left, so maintenance never makes its own store due again. */
  reviewedIdentity(target: LearningScope): string | undefined {
    return this.reviewed[target]
  }

  /** Recorded writes to `target` since the latest proposal, other than its
   *  own maintenance writes. */
  writesSinceProposal(target: LearningScope): number {
    return this.sinceProposal[target]
  }

  reviewModel(reviewRunId: string): string | undefined {
    return this.reviewModels.get(reviewRunId)
  }

  recordReview(reviewRunId: string, model: string): void {
    this.reviewModels.set(reviewRunId, model)
  }

  recordWrite(record: MemoryWriteRecord): void {
    this.writes.push(record)
    if (record.write.origin.kind === "curation") this.reviewed[record.write.target] = record.write.contentHash
    else this.sinceProposal[record.write.target] += 1
  }

  recordProposal(record: CurationRecord): void {
    this.proposals.push(record)
    this.sinceProposal.project = 0
    this.sinceProposal.global = 0
    this.reviewed.project = record.proposal.inputs.project
    this.reviewed.global = record.proposal.inputs.global
  }
}

const JOURNAL_FACT_TYPES = ["memory.written", "memory.curation.proposed", "skill.review.completed"] as const

const log = Log.create({ service: "memory-journal" })

/** Facts already reported, so a journal that folds again after an eviction
 *  does not report the same fact twice in one process. */
const reportedUnreadable = new Set<string>()

/** An unreadable fact keeps its bytes and folds as if it were absent
 *  (ARCH-SUBSTRATE-013): an unreadable proposal is no curation marker, so its
 *  stores can be curated once more, and an unreadable write is no history row
 *  and no write count. One such fact never stops the history or the curation
 *  triggers of the whole project. */
function skipUnreadable(journal: MemoryJournal, event: StoredFact): MemoryJournal {
  if (!reportedUnreadable.has(event.id)) {
    reportedUnreadable.add(event.id)
    log.warn("memory journal fact skipped", { sessionId: event.sessionId, eventId: event.id, eventType: event.type, eventVersion: event.version, position: event.position })
  }
  return journal
}

/** The one held journal of the project whose store `reader` reads. */
export function memoryJournal(reader: AsyncEventReadSurface) {
  return heldProjection(reader, "learning-memory-journal", () => createEventProjection(reader, {
    factTypes: JOURNAL_FACT_TYPES,
    initialState: () => new MemoryJournal(),
    reduce(journal, event) {
      if (event.type === "memory.written") {
        journal.recordWrite({ kind: "write", position: event.position, timestamp: event.timestamp, write: parseProjectionFact(event, parseSessionFact<MemoryWrittenFact>).payload })
      } else if (event.type === "memory.curation.proposed") {
        journal.recordProposal({ kind: "proposal", position: event.position, timestamp: event.timestamp, proposal: parseProjectionFact(event, parseSessionFact<MemoryCurationProposedFact>).payload })
      } else {
        const review = parseProjectionFact(event, parseSessionFact<SkillReviewCompletedFact>).payload
        journal.recordReview(review.reviewRunId, review.model)
      }
      return journal
    },
    reduceUnreadableFact: skipUnreadable,
  }))
}

/** Why each store needs curation now, or nothing. A store with entries is due
 *  when it is at least 90% full, after five writes to it since the latest
 *  proposal, or when its instruction text changed since that proposal, and
 *  only when its input identity (its content and its instruction text)
 *  differs from the one the latest curation reviewed. Every proposal reviews
 *  both stores, so the latest proposal, advanced by the maintenance writes
 *  that apply it, is the marker of each. */
export function memoryCurationReasons(journal: MemoryJournal, state: MemoryCurationState): readonly MemoryCurationReason[] {
  const last = journal.latestProposal?.proposal.inputs
  const reasons: MemoryCurationReason[] = []
  for (const target of LEARNING_REACHES) {
    if (state.stores[target].entries.length === 0) continue
    const instructions = target === "project" ? state.identities.instructions : state.identities.globalInstructions
    const lastInstructions = last && (target === "project" ? last.instructions : last.globalInstructions)
    if (last && journal.reviewedIdentity(target) === state.identities[target] && lastInstructions === instructions) continue
    if (state.stores[target].fill >= 0.9) reasons.push({ target, reason: "fill" })
    else if (journal.writesSinceProposal(target) >= 5) reasons.push({ target, reason: "writes" })
    else if (lastInstructions !== undefined && lastInstructions !== instructions) reasons.push({ target, reason: "instructions" })
  }
  return reasons
}

/** One history row: a write, a proposal, or a gap before a write that starts
 *  from a store state the write before it did not leave. */
export type MemoryHistoryRow =
  | (MemoryWriteRecord & { readonly reviewModel?: string })
  | CurationRecord
  /** `position` sorts the gap just before the write that reveals it. */
  | { readonly kind: "gap"; readonly target: LearningScope; readonly position: number }

/** The history of one store, or of both, newest first. A write whose changes
 *  are unrecorded starts no gap: it does not know its pre-state. The first
 *  recorded write of a store starts a gap when the store already held
 *  content that no write of this project recorded. */
export function memoryHistoryRows(journal: MemoryJournal, target?: LearningScope): readonly MemoryHistoryRow[] {
  const rows: MemoryHistoryRow[] = []
  const resulting = new Map<LearningScope, string>()
  for (const record of journal.writes) {
    const write = record.write
    const previous = resulting.get(write.target) ?? null
    if (write.changes.kind === "recorded" && write.changes.previousContentHash !== previous) {
      rows.push({ kind: "gap", target: write.target, position: record.position - 0.5 })
    }
    resulting.set(write.target, write.contentHash)
    const reviewModel = write.origin.kind === "review" ? journal.reviewModel(write.origin.reviewRunId) : undefined
    rows.push(reviewModel === undefined ? record : { ...record, reviewModel })
  }
  return [...rows, ...journal.proposals]
    .filter((row) => target === undefined || rowTargets(row).includes(target))
    .sort((a, b) => b.position - a.position)
}

/** The stores a row concerns. A proposal without operations reviewed both. */
function rowTargets(row: MemoryHistoryRow): readonly LearningScope[] {
  if (row.kind === "gap") return [row.target]
  if (row.kind === "write") return [row.write.target]
  const result = row.proposal.result
  if (result.kind === "refused" || result.operations.length === 0) return LEARNING_REACHES
  return result.operations.flatMap((operation) => operation.kind === "move" && operation.destination.kind === "memory" ? [operation.target, operation.destination.target] : [operation.target])
}

function time(timestamp: number): string {
  return new Date(timestamp).toISOString().replace("T", " ").slice(0, 16)
}

function author(row: MemoryWriteRecord & { readonly reviewModel?: string }): string {
  const origin = row.write.origin
  if (origin.kind === "agent") return `session ${origin.sessionId}`
  if (origin.kind === "user") return "user"
  if (origin.kind === "curation") return `memory maintenance of proposal ${origin.proposalId.slice(0, 12)}`
  return `learning review ${origin.reviewRunId}${row.reviewModel === undefined ? "" : ` (${row.reviewModel})`}`
}

const indent = (text: string): string => text.replaceAll("\n", "\n      ")

/** The history as a person reads it, newest first (PI-AGENT-155). */
export function renderMemoryHistory(rows: readonly MemoryHistoryRow[]): string {
  if (rows.length === 0) return "No memory writes are recorded in this project."
  const lines: string[] = []
  for (const row of rows) {
    if (row.kind === "gap") {
      lines.push(`  ... ${row.target} memory changed without a recorded write here (a hand edit, or a write from another project)`)
      continue
    }
    if (row.kind === "proposal") {
      const { proposal } = row
      const trigger = proposal.trigger.kind === "requested" ? "requested" : `automatic: ${proposal.trigger.reasons.map(({ target, reason }) => `${target} ${reason}`).join(", ")}`
      const result = proposal.result.kind === "refused" ? `refused: ${proposal.result.reason}` : `${proposal.result.operations.length} operation(s)`
      lines.push(`${time(row.timestamp)}  curation proposal ${proposal.proposalId.slice(0, 12)} (${trigger}) by ${proposal.model}: ${result}`)
      continue
    }
    const { write } = row
    lines.push(`${time(row.timestamp)}  ${write.target} ${write.action} by ${author(row)}`)
    if (write.changes.kind === "unrecorded") {
      lines.push("    (written by an earlier release; the entries are not recorded)")
      continue
    }
    for (const entry of write.changes.added) lines.push(`    + ${entry.protected ? "[protected] " : ""}${indent(entry.content)}`)
    for (const entry of write.changes.removed) lines.push(`    - ${entry.protected ? "[protected] " : ""}${indent(entry.content)}`)
  }
  return lines.join("\n")
}

/** The trigger checks running for each project store, so a second check
 *  waits for the first and reads the proposal it recorded. */
const evaluations = new WeakMap<AsyncEventReadSurface, Promise<unknown>>()

/** Evaluate the curation triggers once, when a learning review settles
 *  (ARCH-LEARNING-028), and run a curation when a store is due. The journal is
 *  the held projection, so the check costs the facts recorded since the last
 *  one, never the project's history. `read` reads both stores and loads the
 *  instruction text, which is synchronous file work, so this runs only in the
 *  review's background settlement. The checks of one project run one at a
 *  time through the recorded proposal, so two chats that settle together pay
 *  for one curation. */
export async function evaluateMemoryCurationTriggers(input: {
  readonly reader: AsyncEventReadSurface
  readonly read: () => MemoryCurationStateResult
  readonly run: (state: MemoryCurationState, reasons: readonly MemoryCurationReason[]) => Promise<void>
}): Promise<readonly MemoryCurationReason[]> {
  const previous = evaluations.get(input.reader) ?? Promise.resolve()
  const evaluation = previous.catch(() => undefined).then(async () => {
    const journal = await memoryJournal(input.reader).replay()
    const read = input.read()
    if (read.kind !== "ready") return []
    const reasons = memoryCurationReasons(journal, read.state)
    if (reasons.length > 0) await input.run(read.state, reasons)
    return reasons
  })
  evaluations.set(input.reader, evaluation)
  try {
    return await evaluation
  } finally {
    if (evaluations.get(input.reader) === evaluation) evaluations.delete(input.reader)
  }
}
