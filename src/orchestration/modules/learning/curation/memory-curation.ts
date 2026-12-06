/** One memory curation run and the texts that carry its proposal to a person
 *  (ARCH-LEARNING-027, PI-AGENT-153).
 *
 *  A run sends the prepared input to the Memory Curation role, decodes the
 *  answer, and records the proposal as the one `memory.curation.proposed`
 *  fact. It writes nothing else: only an interactive chat applies a chosen
 *  operation, through the memory tool and the authority of each destination. */

import { randomBytes } from "node:crypto"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { memoryCurationProposedFact } from "../../../../workflows/learning/memory/memory-fact-writers.js"
import type { MemoryCurationOperation, MemoryCurationProposedFact } from "../../../../workflows/learning/memory/memory-facts.js"
import { escapeXml, formatRuntimeNotification } from "../../../session/control/background-work/runtime-notifications.js"
import { decodeMemoryCuration, type MemoryCurationInput } from "./memory-curation-contract.js"

const log = Log.create({ service: "memory-curation" })

export type MemoryCurationProposal = MemoryCurationProposedFact["payload"]

/** One request to the Memory Curation role: the answer, absent when the child
 *  gave none, and the model that served it. */
/** One curator request: its answer and the model that served it, or nothing
 *  when no answer was produced. */
export type MemoryCurationRequest = (systemPrompt: string, instruction: string) => Promise<{ readonly output: string; readonly model: string } | undefined>

export type MemoryCurationOutcome =
  | { readonly kind: "recorded"; readonly proposal: MemoryCurationProposal }
  | { readonly kind: "unavailable"; readonly reason: string }

/** Run one curation of the prepared input and record its proposal. A decoder
 *  refusal is recorded, so the same inputs never cost a second request; a
 *  child that gives no answer or a request that fails records nothing. An
 *  abort rejects unchanged. */
export async function curateMemory(run: {
  readonly input: MemoryCurationInput
  readonly request: MemoryCurationRequest
  readonly record: (fact: MemoryCurationProposedFact) => Promise<void>
  readonly sessionId: string | null
  readonly trigger: MemoryCurationProposal["trigger"]
  readonly signal?: AbortSignal
}): Promise<MemoryCurationOutcome> {
  const startedAt = Date.now()
  let answer: Awaited<ReturnType<MemoryCurationRequest>>
  try {
    answer = await run.request(run.input.systemPrompt, run.input.instruction)
  } catch (error) {
    if (run.signal?.aborted) throw error
    log.warn("memory curation failed", { sessionId: run.sessionId, trigger: run.trigger.kind, error: errorMessage(error), durationMs: Date.now() - startedAt })
    return { kind: "unavailable", reason: `The memory curation request failed: ${errorMessage(error)}` }
  }
  if (answer === undefined) {
    log.warn("memory curation failed", { sessionId: run.sessionId, trigger: run.trigger.kind, error: "no answer", durationMs: Date.now() - startedAt })
    return { kind: "unavailable", reason: "The memory curation model returned no answer." }
  }
  const decoded = decodeMemoryCuration(run.input, answer.output)
  const fact = memoryCurationProposedFact({
    // A lowercase SHA-256-shaped identity, so a conversation that holds the
    // proposal is recognized by its content identities.
    proposalId: randomBytes(32).toString("hex"),
    sessionId: run.sessionId,
    trigger: run.trigger,
    model: answer.model,
    inputs: run.input.identities,
    result: decoded,
  })
  await run.record(fact)
  log.info("memory curation proposed", {
    sessionId: run.sessionId, proposalId: fact.payload.proposalId, trigger: run.trigger.kind, model: answer.model, result: decoded.kind,
    operations: decoded.kind === "proposed" ? decoded.operations.length : 0, durationMs: Date.now() - startedAt,
  })
  return { kind: "recorded", proposal: fact.payload }
}

/** One choice a person can make: a short label and the one-sentence
 *  description an `ask_user` option carries. Flags are notes, not choices. */
export interface MemoryCurationChoice {
  readonly label: string
  readonly description: string
}

const STORE_NAME = { project: "project", global: "global" } as const

function destinationText(operation: Extract<MemoryCurationOperation, { kind: "move" }>): string {
  const destination = operation.destination
  if (destination.kind === "instructions") return `the instruction file "${destination.file}"`
  if (destination.kind === "memory") return `${STORE_NAME[destination.target]} memory`
  return destination.existing ? `the skill "${destination.skillId}"` : `a new project skill "${destination.skillId}"`
}

function summary(operation: MemoryCurationOperation): string {
  const store = `${STORE_NAME[operation.target]} memory`
  switch (operation.kind) {
    case "rewrite": return `Rewrite a ${store} entry: ${operation.reason}`
    case "merge": return `Merge ${operation.entries.length} ${store} entries into one: ${operation.reason}`
    case "move": return `Move a ${store} entry to ${destinationText(operation)}: ${operation.reason}`
    case "delete": return `Delete a ${store} entry: ${operation.reason}`
    case "flag": return `Protected ${store} entry to review by hand: ${operation.reason}`
  }
}

/** The choices of a proposal, one per operation that would change something,
 *  in proposal order. Each label carries the operation's number in the
 *  proposal, so a chosen option names exactly one operation. */
export function memoryCurationChoices(proposal: MemoryCurationProposal): readonly MemoryCurationChoice[] {
  if (proposal.result.kind !== "proposed") return []
  return proposal.result.operations.flatMap((operation, index) => operation.kind === "flag" ? [] : [{
    label: `${index + 1}. ${operation.kind[0]?.toUpperCase()}${operation.kind.slice(1)} ${STORE_NAME[operation.target]} entry`,
    description: summary(operation),
  }])
}

/** The proposal as a person reads it: every operation with the entry text it
 *  touches. */
export function renderMemoryCurationProposal(proposal: MemoryCurationProposal): string {
  if (proposal.result.kind === "refused") return `Memory curation (${proposal.model}) returned an answer that was refused: ${proposal.result.reason}`
  if (proposal.result.operations.length === 0) return `Memory curation (${proposal.model}) proposes no changes.`
  const lines = [`Memory curation (${proposal.model}) proposes ${proposal.result.operations.length} operation(s):`]
  for (const [index, operation] of proposal.result.operations.entries()) {
    lines.push("", `${index + 1}. ${summary(operation)}`)
    const entries = operation.kind === "merge" ? operation.entries : [operation.entry]
    for (const entry of entries) lines.push(`   entry: ${entry.content}`)
    if (operation.kind === "rewrite" || operation.kind === "merge") lines.push(`   new text: ${operation.content}`)
    if (operation.claim !== undefined) lines.push(`   ${operation.claim.kind} of: ${operation.claim.quote}`)
  }
  return lines.join("\n")
}

/** What a chat can do with a proposal now. A proposal is applied only through
 *  one structured question, so without a question tool, or with nothing to
 *  choose, it is only reported. */
export interface MemoryCurationHandling {
  readonly ask: boolean
  readonly skills: boolean
}

/** Whether the person can choose operations of this proposal in this chat. */
export function memoryCurationAsks(proposal: MemoryCurationProposal, handling: MemoryCurationHandling): boolean {
  return handling.ask && memoryCurationChoices(proposal).length > 0
}

/** What the chat must do with a proposal: ask the person once, apply the
 *  chosen operations through the memory tool, which checks in code that
 *  memory and instructions are unchanged, and complete each chosen move to an
 *  instruction file or a skill by writing the destination before its entry is
 *  removed. A proposal the person cannot choose from is only reported. */
export function memoryCurationApplyInstructions(proposal: MemoryCurationProposal, handling: MemoryCurationHandling): string {
  const header = [`Memory curation proposal ${proposal.proposalId}.`, "", renderMemoryCurationProposal(proposal), ""]
  if (!memoryCurationAsks(proposal, handling)) {
    return [...header, "Report this proposal to the person, flagged protected entries included. Apply none of it: nothing here is for you to choose."].join("\n")
  }
  const skill = handling.skills ? ", write the skill with skill_manage" : ""
  return [
    ...header,
    "How to handle it:",
    `1. Ask the person once, as one multi-select question with your question tool, with exactly these options, one per operation: ${JSON.stringify(memoryCurationChoices(proposal))}. Report each protected entry that the proposal flags as a note in the question context; a flag changes nothing.`,
    `2. Call the memory tool once with title "Apply selected memory changes", action "apply_curation", proposal_id "${proposal.proposalId}", and chosen set to the numbers of the chosen operations. If memory or the instructions changed since the proposal, report the refusal and offer to run /memory maintain again.`,
    `3. The result lists the chosen moves to an instruction file or a skill as pending_moves; their entries are still in memory. For each, add the entry to its destination with your own tools (edit the instruction file${skill}). Then call the memory tool once with title "Finish approved memory moves", action "apply_curation", the same proposal_id, and moved set to the numbers of the moves whose destination now holds the entry. If a destination edit fails, leave its number out: the entry stays in memory.`,
  ].join("\n")
}

/** An automatic proposal as the next interactive turn reads it. The proposal
 *  identity keys the delivery, so a conversation that holds it is not given it
 *  again. */
export function renderMemoryCurationNotification(proposal: MemoryCurationProposal, handling: MemoryCurationHandling): string {
  return formatRuntimeNotification({
    tag: "memory_curation",
    handling: "The body is a memory curation proposal that Flywheel made in the background. Handle it at the next natural point in your work; do not interrupt an unfinished task for it. Nothing changes until the person chooses.",
    body: escapeXml(memoryCurationApplyInstructions(proposal, handling)),
  })
}
