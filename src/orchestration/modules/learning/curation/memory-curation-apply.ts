/** Applying the operations a person chose from one memory curation proposal
 *  in an interactive review (ARCH-LEARNING-027, PI-AGENT-153).
 *
 *  The chat passes only operation numbers, so the model never copies entry
 *  text: every operation selects the exact entry the proposal named by the
 *  sha256 of its text. A chosen operation depends only on the entries it
 *  names: when each of them is still in its store and still editable, it
 *  applies, also after other entries or the loaded instructions changed; when
 *  one of them is not, nothing is applied. Each store changes in one atomic
 *  batch. A move never removes an entry before its destination holds it: a
 *  move to the other memory store adds there in the first round of writes and
 *  removes the entry in the second, and the chat writes the destination of a
 *  move to an instruction file or a skill before this call, so its removal
 *  frees space in the same batch as the other chosen edits of its store. */

import type { LearningScope } from "../../../../infra/definitions/learning/learning-scope.js"
import { LEARNING_REACHES } from "../../../../infra/definitions/learning/learning-scope.js"
import type { AsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { MemoryCuratedEntry, MemoryCurationOperation } from "../../../../workflows/learning/memory/memory-facts.js"
import { readMemoryStore, type MemoryMutationResult, type MemoryOperation, type MemoryStoreConfig } from "../memory-store.js"
import { memoryJournal } from "./memory-journal.js"

/** `chosen` names the operations the person chose. `moved` names the chosen
 *  moves to an instruction file or a skill whose destination the chat has
 *  written; a chosen move of that kind that `moved` omits stays in memory. */
export interface MemoryCurationApplyRequest {
  readonly proposalId: string
  readonly chosen: readonly number[]
  readonly moved?: readonly number[]
}

export interface MemoryCurationApplyDeps {
  readonly reader: AsyncEventReadSurface
  readonly config: MemoryStoreConfig
  /** One audited, all-or-nothing batch on one store. */
  readonly write: (target: LearningScope, operations: readonly MemoryOperation[]) => Promise<MemoryMutationResult>
}

/** A chosen move to an instruction file or a skill that `moved` omitted:
 *  its operation number, where it goes, and the entry that stays in memory. */
interface LeftInMemoryMove {
  readonly operation: number
  readonly destination: string
  readonly entry: string
}

export type MemoryCurationApplyResult =
  | { readonly kind: "refused"; readonly error: string; readonly written: readonly LearningScope[] }
  | { readonly kind: "applied"; readonly written: readonly LearningScope[]; readonly leftInMemory: readonly LeftInMemoryMove[] }

type MoveOperation = Extract<MemoryCurationOperation, { kind: "move" }>

const isExternalMove = (operation: MemoryCurationOperation): operation is MoveOperation =>
  operation.kind === "move" && operation.destination.kind !== "memory"

const isMemoryMove = (operation: MemoryCurationOperation): operation is MoveOperation =>
  operation.kind === "move" && operation.destination.kind === "memory"

export async function applyMemoryCuration(deps: MemoryCurationApplyDeps, request: MemoryCurationApplyRequest): Promise<MemoryCurationApplyResult> {
  const refused = (error: string, written: readonly LearningScope[] = []): MemoryCurationApplyResult => ({ kind: "refused", error, written })
  const journal = await memoryJournal(deps.reader).replay()
  const proposal = journal.proposals.find((record) => record.proposal.proposalId === request.proposalId)?.proposal
  if (!proposal) return refused("This project records no curation proposal with that proposal_id.")
  if (proposal.result.kind !== "proposed") return refused("That curation proposal was refused, so it has no operations to apply.")
  const all = proposal.result.operations
  const moved = request.moved ?? []
  if (request.chosen.length === 0) return refused("chosen names no operation.")
  if (new Set(request.chosen).size !== request.chosen.length) return refused("chosen names an operation twice.")
  if (new Set(moved).size !== moved.length) return refused("moved names an operation twice.")
  const chosen = new Map<number, MemoryCurationOperation>()
  for (const number of request.chosen) {
    const operation = Number.isInteger(number) ? all[number - 1] : undefined
    if (!operation) return refused(`The proposal has no operation ${number}.`)
    if (operation.kind === "flag") return refused(`Operation ${number} is a flag, which changes nothing.`)
    chosen.set(number, operation)
  }
  for (const number of moved) {
    const operation = chosen.get(number)
    if (!operation) return refused(`moved names operation ${number}, which chosen does not name.`)
    if (!isExternalMove(operation)) return refused(`Operation ${number} is not a move to an instruction file or a skill.`)
  }
  const leftInMemory = [...chosen].flatMap(([number, operation]) => isExternalMove(operation) && !moved.includes(number)
    ? [{ operation: number, destination: destinationName(operation.destination), entry: operation.entry.content }]
    : [])
  const operations = [...chosen].flatMap(([number, operation]) => leftInMemory.some((left) => left.operation === number) ? [] : [{ number, operation }])

  // Every source entry is checked before the first write, so a chosen entry
  // that changed never leaves one store written and the other not.
  const views = new Map(LEARNING_REACHES.map((target) => [target, readMemoryStore(deps.config, target)]))
  for (const { number, operation } of operations) {
    const view = views.get(operation.target)
    if (!view?.ok) return refused(`The ${operation.target} memory store is unreadable, so nothing was applied.`)
    for (const source of sources(operation)) {
      const current = view.entries.find((entry) => entry.content === source.content)
      if (!current) return refused(`Operation ${number}: its ${operation.target} memory entry changed since the proposal, so nothing was applied.`)
      if (current.protected) return refused(`Operation ${number}: its ${operation.target} memory entry is now protected, so nothing was applied.`)
    }
  }

  const written: LearningScope[] = []
  // The first round makes every chosen change of each store and adds every
  // entry that moves into it; only then does the second round remove the
  // entries that moved to the other store.
  for (const target of LEARNING_REACHES) {
    const edits = operations.flatMap(({ operation }) => firstRound(operation, target))
    if (edits.length === 0) continue
    const result = await deps.write(target, edits)
    if (result.kind === "refused") return refused(`The ${target} memory store was not changed: ${result.error}`, written)
    written.push(target)
  }
  for (const target of LEARNING_REACHES) {
    const removals = operations.flatMap(({ operation }) => isMemoryMove(operation) && operation.target === target ? [removal(operation.entry)] : [])
    if (removals.length === 0) continue
    const result = await deps.write(target, removals)
    if (result.kind === "refused") return refused(`The moved ${target} memory entries were added to their destination but not removed: ${result.error}`, written)
    if (!written.includes(target)) written.push(target)
  }
  return { kind: "applied", written, leftInMemory }
}

function destinationName(destination: MoveOperation["destination"]): string {
  switch (destination.kind) {
    case "instructions": return `instruction file ${destination.file}`
    case "skill": return `${destination.existing ? "skill" : "new skill"} ${destination.skillId}`
    case "memory": return `${destination.target} memory`
  }
}

function sources(operation: MemoryCurationOperation): readonly MemoryCuratedEntry[] {
  return operation.kind === "merge" ? operation.entries : [operation.entry]
}

function removal(entry: MemoryCuratedEntry): MemoryOperation {
  return { action: "remove", oldText: entry.content, entrySha256: entry.sha256 }
}

/** The memory operations one chosen operation makes in `target` in the first
 *  round. */
function firstRound(operation: MemoryCurationOperation, target: LearningScope): readonly MemoryOperation[] {
  if (operation.kind === "move") {
    if (operation.destination.kind !== "memory") return operation.target === target ? [removal(operation.entry)] : []
    return operation.destination.target === target ? [{ action: "add", content: operation.entry.content }] : []
  }
  if (operation.target !== target) return []
  switch (operation.kind) {
    case "rewrite":
      return [{ action: "replace", oldText: operation.entry.content, entrySha256: operation.entry.sha256, content: operation.content }]
    case "merge": {
      const [first, ...rest] = operation.entries
      if (!first) return []
      return [
        { action: "replace", oldText: first.content, entrySha256: first.sha256, content: operation.content },
        ...rest.map(removal),
      ]
    }
    case "delete":
      return [removal(operation.entry)]
    case "flag":
      return []
  }
}
