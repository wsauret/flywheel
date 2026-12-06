/** Applying the operations a person chose from one memory curation proposal
 *  (ARCH-LEARNING-027, PI-AGENT-153).
 *
 *  The chat passes only operation numbers, so the model never copies entry
 *  text: every operation selects the exact entry the proposal named by the
 *  sha256 of its text. Before anything is written, the stores the chosen
 *  operations touch and the loaded instruction text must still have the
 *  identities the proposal was made for; otherwise nothing is applied. A move
 *  never removes an entry before its destination holds it: a move to the other
 *  memory store adds there in the first round of writes and removes the entry
 *  in the second, and a move to an instruction file or a skill is left pending
 *  until the chat reports that it wrote the destination. */

import type { LearningScope } from "../../../../infra/definitions/learning/learning-scope.js"
import { LEARNING_REACHES } from "../../../../infra/definitions/learning/learning-scope.js"
import type { AsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { MemoryCurationOperation } from "../../../../workflows/learning/memory/memory-facts.js"
import type { AgentInstructionSet } from "../../../agent-runtime/request/prompt/instructions/project-instructions.js"
import { readMemoryStore, type MemoryMutationResult, type MemoryOperation, type MemoryStoreConfig } from "../memory-store.js"
import { memoryCurationInstructionIdentities } from "./memory-curation-contract.js"
import { memoryJournal } from "./memory-journal.js"

/** `chosen` applies the operations the person chose; `moved` removes the
 *  entries of chosen moves whose destination the chat has written. */
export interface MemoryCurationApplyRequest {
  readonly proposalId: string
  readonly step: "chosen" | "moved"
  readonly numbers: readonly number[]
}

export interface MemoryCurationApplyDeps {
  readonly reader: AsyncEventReadSurface
  readonly config: MemoryStoreConfig
  readonly instructions: () => AgentInstructionSet
  /** One audited batch on one store, refused when the store does not start
   *  from `expectedContentHash`. */
  readonly write: (target: LearningScope, operations: readonly MemoryOperation[], expectedContentHash?: string) => Promise<MemoryMutationResult>
}

interface PendingMove {
  readonly operation: number
  readonly destination: string
  readonly entry: string
}

export type MemoryCurationApplyResult =
  | { readonly kind: "refused"; readonly error: string; readonly written: readonly LearningScope[] }
  | { readonly kind: "applied"; readonly written: readonly LearningScope[]; readonly pendingMoves: readonly PendingMove[] }

type MoveOperation = Extract<MemoryCurationOperation, { kind: "move" }>

const isExternalMove = (operation: MemoryCurationOperation): operation is MoveOperation =>
  operation.kind === "move" && operation.destination.kind !== "memory"

export async function applyMemoryCuration(deps: MemoryCurationApplyDeps, request: MemoryCurationApplyRequest): Promise<MemoryCurationApplyResult> {
  const refused = (error: string, written: readonly LearningScope[] = []): MemoryCurationApplyResult => ({ kind: "refused", error, written })
  const journal = await memoryJournal(deps.reader).replay()
  const proposal = journal.proposals.find((record) => record.proposal.proposalId === request.proposalId)?.proposal
  if (!proposal) return refused("This project records no curation proposal with that proposal_id.")
  if (proposal.result.kind !== "proposed") return refused("That curation proposal was refused, so it has no operations to apply.")
  const all = proposal.result.operations
  if (request.numbers.length === 0) return refused(`${request.step} names no operation.`)
  if (new Set(request.numbers).size !== request.numbers.length) return refused(`${request.step} names an operation twice.`)
  const operations: MemoryCurationOperation[] = []
  for (const number of request.numbers) {
    const operation = Number.isInteger(number) ? all[number - 1] : undefined
    if (!operation) return refused(`The proposal has no operation ${number}.`)
    if (operation.kind === "flag") return refused(`Operation ${number} is a flag, which changes nothing.`)
    if (request.step === "moved" && !isExternalMove(operation)) return refused(`Operation ${number} is not a move to an instruction file or a skill.`)
    operations.push(operation)
  }

  if (request.step === "moved") {
    const written: LearningScope[] = []
    for (const target of LEARNING_REACHES) {
      const removals = operations.filter((operation): operation is MoveOperation => operation.target === target && operation.kind === "move").map(removal)
      if (removals.length === 0) continue
      const result = await deps.write(target, removals)
      if (result.kind === "refused") return refused(`The ${target} memory entries were not removed: ${result.error}`, written)
      written.push(target)
    }
    return { kind: "applied", written, pendingMoves: [] }
  }

  const touched = LEARNING_REACHES.filter((target) => operations.some((operation) => operation.target === target
    || (operation.kind === "move" && operation.destination.kind === "memory" && operation.destination.target === target)))
  for (const target of touched) {
    const view = readMemoryStore(deps.config, target)
    if (!view.ok || view.contentHash !== proposal.inputs[target]) return refused(`The ${target} memory store changed since the proposal, so nothing was applied.`)
  }
  if (memoryCurationInstructionIdentities(deps.instructions()).instructions !== proposal.inputs.instructions) {
    return refused("The loaded instructions changed since the proposal, so nothing was applied.")
  }

  const written: LearningScope[] = []
  // The first round edits each store from the state the proposal saw and adds
  // every entry that moves into it; only then does the second round remove the
  // entries that moved to the other store.
  for (const target of touched) {
    const edits = operations.flatMap((operation) => firstRound(operation, target))
    if (edits.length === 0) continue
    const result = await deps.write(target, edits, proposal.inputs[target])
    if (result.kind === "refused") return refused(`The ${target} memory store was not changed: ${result.error}`, written)
    written.push(target)
  }
  for (const target of LEARNING_REACHES) {
    const removals = operations.filter((operation): operation is MoveOperation => operation.target === target && operation.kind === "move" && operation.destination.kind === "memory").map(removal)
    if (removals.length === 0) continue
    const result = await deps.write(target, removals)
    if (result.kind === "refused") return refused(`The moved ${target} memory entries were added to their destination but not removed: ${result.error}`, written)
    if (!written.includes(target)) written.push(target)
  }
  const pendingMoves = operations.flatMap((operation) => isExternalMove(operation) ? [{
    operation: all.indexOf(operation) + 1,
    destination: destinationName(operation.destination),
    entry: operation.entry.content,
  }] : [])
  return { kind: "applied", written, pendingMoves }
}

function destinationName(destination: MoveOperation["destination"]): string {
  switch (destination.kind) {
    case "instructions": return `instruction file ${destination.file}`
    case "skill": return `${destination.existing ? "skill" : "new skill"} ${destination.skillId}`
    case "memory": return `${destination.target} memory`
  }
}

function removal(operation: MoveOperation): MemoryOperation {
  return { action: "remove", oldText: operation.entry.content, entrySha256: operation.entry.sha256 }
}

/** The memory operations one chosen operation makes in `target` in the first
 *  round. */
function firstRound(operation: MemoryCurationOperation, target: LearningScope): readonly MemoryOperation[] {
  if (operation.kind === "move") {
    return operation.destination.kind === "memory" && operation.destination.target === target ? [{ action: "add", content: operation.entry.content }] : []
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
        ...rest.map((entry): MemoryOperation => ({ action: "remove", oldText: entry.content, entrySha256: entry.sha256 })),
      ]
    }
    case "delete":
      return [{ action: "remove", oldText: operation.entry.content, entrySha256: operation.entry.sha256 }]
    case "flag":
      return []
  }
}
