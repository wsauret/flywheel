import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { asRecord } from "../../../infra/guards/record.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { copyMutationEvidence } from "../../../infra/substrate/file-mutations/mutation-evidence.js"
import { isPersonShellId } from "../../../infra/substrate/person-shell.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { resolveToolContentReference, type ContentResolver } from "../../../infra/substrate/runtime-facts/tool-content.js"
import { copySessionContentTree, type ReadSessionContentNode, type SessionContentNodeRow } from "../../../infra/substrate/session-content.js"
import type { AsyncEventAppender, AsyncEventStateReadSurface, EventStoreAppend, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { storedToolContentReferences } from "../../../infra/substrate/store/tool-content-hydration.js"
import { sessionContentReferencesIn } from "../../../infra/substrate/stored-images.js"
import { AGENT_INPUT_FACT_TYPES, parseAgentInputFact, type AgentInputFact } from "../agent-input/agent-input-facts.js"
import type { ConversationEntry } from "../conversation/conversation-entry-types.js"
import { sessionContentNodeReader } from "../conversation/tree/conversation-tree-fork.js"
import { parseStoredSessionRuntimeFact } from "../runtime-facts/session-runtime-event-types.js"
import { TOOL_EVIDENCE_FACT_TYPES, type ToolEvidenceFact } from "../runtime-facts/tool-execution-projection.js"
import { forkedCards } from "./session-fork-cards.js"

const log = Log.create({ service: "session.fork-evidence" })

/** The facts and texts that one append carries. The evidence of a long chat is many megabytes, and one writer serves
 *  every session of the project, so the writes of other sessions go between these appends. */
const APPEND_BYTES = 1024 * 1024

const QUESTION_FACT_TYPES: ReadonlySet<string> = new Set(AGENT_INPUT_FACT_TYPES)

export interface ForkEvidenceCopy {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: Pick<AsyncEventAppender, "appendBatch">
  readonly sourceSessionId: string
  /** The fork, which is not published yet. */
  readonly sessionId: string
  readonly conversationId: string
  /** The entries that the fork's conversation holds. */
  readonly entries: readonly ConversationEntry[]
  /** The time of the fork. */
  readonly at: number
}

/** What the source recorded of one call, or of the question that one call asked. */
interface Recorded {
  readonly toolUseId: string
  /** The call whose script made this call. */
  parentToolUseId?: string
  /** The entry that the card of a runtime invocation follows. No entry holds that call itself. */
  anchorEntryId?: string
  settled: boolean
  running: boolean
  facts: StoredFact[]
}

/** Copies the recorded evidence of the calls and questions on a copied branch into its unpublished fork, so the fork
 *  reads as its source does (PI-INTERACTION-023), also after the source is deleted. It also records what the cards of
 *  those calls state (`forkedCards`).
 *
 *  Only settled work is evidence. A call without a result and a command that still runs belong to the source, so they
 *  leave nothing, and neither do the calls that a script of that kind made. A question loses the decision that it
 *  bound, so no call of the fork can act on the source's approval. Each fact keeps its stored shape and time. A fact
 *  that names the conversation names the fork's, and a corrected result is copied as corrected, because a correction
 *  names its result by an id that the copy does not keep.
 *
 *  It commits before the fork is published, as the fork's conversation does, so a failure lists no session
 *  (ARCH-SESSIONS-042). A fact that does not read is left out, as the source's own transcript leaves it out. Rejects
 *  when content that a fact references is missing or damaged. */
export async function copyForkEvidence(copy: ForkEvidenceCopy): Promise<void> {
  const { facts, toolUseIds } = onBranch(await readRecorded(copy), copy.entries)
  const readNode = sessionContentNodeReader(copy.reader, copy.sourceSessionId)
  for (const batch of appendBatches(facts)) {
    const content = await copy.reader.contentFor(batch)
    await copy.writer.appendBatch(await Promise.all(batch.map((fact) => withContent(fact, copy.sessionId, content, readNode))))
  }
  const cards = await forkedCards({ ...copy, toolUseIds })
  if (cards.length > 0) await copy.writer.appendBatch(cards)
}

interface RecordedEvidence {
  readonly calls: ReadonlyMap<string, Recorded>
  readonly questions: ReadonlyMap<string, Recorded>
}

/** One pass over the source's evidence. It loads no tool content. */
async function readRecorded({ reader, sourceSessionId, sessionId, conversationId }: ForkEvidenceCopy): Promise<RecordedEvidence> {
  const calls = new Map<string, Recorded>()
  const questions = new Map<string, Recorded>()
  const query = { aggregateId: `session:${sourceSessionId}`, types: [...TOOL_EVIDENCE_FACT_TYPES, ...AGENT_INPUT_FACT_TYPES] }
  let unreadable: { readonly facts: number; readonly firstError: string } | undefined
  let upper: number | undefined
  for (let position: number | null = 0; position !== null;) {
    const page = await reader.readPage(query, upper, position, true, "deferred")
    for (const event of page.facts) {
      try {
        if (event instanceof Error) throw event
        if (QUESTION_FACT_TYPES.has(event.type)) recordQuestion(questions, event, parseProjectionFact(event, parseAgentInputFact), conversationId)
        else recordCall(calls, event, parseProjectionFact(event, (value) => parseStoredSessionRuntimeFact<ToolEvidenceFact>(value)), conversationId)
      } catch (error) {
        unreadable = { facts: (unreadable?.facts ?? 0) + 1, firstError: unreadable?.firstError ?? errorMessage(error) }
      }
    }
    upper = page.upperPosition
    position = page.continuationPosition
    if (position !== null) await yieldToNextTask()
  }
  if (unreadable) log.warn("fork left out evidence that does not read", { sourceSessionId, sessionId, ...unreadable })
  return { calls, questions }
}

function recordCall(calls: Map<string, Recorded>, event: StoredFact, fact: ToolEvidenceFact, conversationId: string): void {
  const { toolUseId } = fact.payload
  const call = calls.get(toolUseId) ?? { toolUseId, settled: false, running: false, facts: [] }
  calls.set(toolUseId, call)
  if ("parentToolUseId" in fact.payload && fact.payload.parentToolUseId) call.parentToolUseId = fact.payload.parentToolUseId
  switch (fact.type) {
    case "tool.input.completed":
    case "tool.result.acknowledged":
      call.facts.push(event)
      return
    case "tool.runtime_invocation.recorded":
      call.anchorEntryId = fact.payload.parentEntryId
      call.facts.push({ ...event, payload: { ...event.payload, parentConversationId: conversationId } })
      return
    case "tool.result.recorded":
    case "tool.validation.failed":
      call.settled = true
      call.facts.push(event)
      return
    case "workflow.tool_result.corrected": {
      const { outcome, bytes, sha256, preview } = fact.payload
      call.settled = true
      replaceFact(call, { ...event, type: "tool.result.recorded", version: 3, payload: { toolUseId, outcome, contentBytes: bytes, contentSha256: sha256, contentPreview: preview } })
      return
    }
    case "workflow.tool_result.resumed":
      // The call waits again, until a later correction.
      call.settled = false
      return
    case "tool.execution_output.recorded":
      replaceFact(call, event)
      return
    case "tool.background_command.recorded":
      call.running = fact.payload.state === "running"
      // A command that the person typed has no result. Its end settles it.
      if (isPersonShellId(toolUseId)) call.settled = !call.running
      replaceFact(call, event)
      return
    default: {
      const undecided: never = fact
      return undecided
    }
  }
}

/** Keeps only the newest fact of a type that states one current value for each call. */
function replaceFact(call: Recorded, fact: StoredFact): void {
  call.facts = [...call.facts.filter(({ type }) => type !== fact.type), fact]
}

function recordQuestion(questions: Map<string, Recorded>, event: StoredFact, fact: AgentInputFact, conversationId: string): void {
  if (fact.type === "agent_input.requested") {
    const { interactionId, toolUseId } = fact.payload
    const { decision: _decision, ...asked } = event.payload
    questions.set(interactionId, { toolUseId, settled: false, running: false, facts: [{ ...event, payload: { ...asked, conversationId } }] })
    return
  }
  const question = questions.get(fact.payload.interactionId)
  // A consumption spends the decision, which the copy does not hold.
  if (!question || fact.type === "agent_input.consumed") return
  question.settled = true
  question.facts.push(event)
}

interface BranchEvidence {
  /** The facts of the settled calls and questions, in the order that the source recorded them. */
  readonly facts: readonly StoredFact[]
  /** Every call, settled or not, in the order that the source recorded them. */
  readonly toolUseIds: ReadonlySet<string>
}

/** The evidence of the calls and questions that `entries` hold, and of the calls that those calls made. */
function onBranch({ calls, questions }: RecordedEvidence, entries: readonly ConversationEntry[]): BranchEvidence {
  // A command that the person typed has the id of its entry.
  const entryIds = new Set(entries.map(({ id }) => id))
  const called = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.message.kind !== "assistant" || typeof entry.message.content === "string") continue
    for (const block of entry.message.content) if (block.type === "tool_use") called.add(block.id)
  }
  const holds = (toolUseId: string): boolean => {
    if (called.has(toolUseId) || entryIds.has(toolUseId)) return true
    const call = calls.get(toolUseId)
    if (call?.anchorEntryId !== undefined) return entryIds.has(call.anchorEntryId)
    const parent = call?.parentToolUseId === undefined ? undefined : calls.get(call.parentToolUseId)
    return parent !== undefined && isEvidence(parent)
  }
  const isEvidence = ({ toolUseId, settled, running }: Recorded): boolean => settled && !running && holds(toolUseId)
  return {
    facts: [...calls.values(), ...questions.values()].filter(isEvidence).flatMap(({ facts }) => facts).sort((left, right) => left.position - right.position),
    toolUseIds: new Set([...[...calls.keys()].filter(holds), ...called]),
  }
}

function* appendBatches(facts: readonly StoredFact[]): Generator<StoredFact[]> {
  let batch: StoredFact[] = []
  let batchBytes = 0
  for (const fact of facts) {
    const bytes = storedToolContentReferences(fact).reduce((total, reference) => total + reference.bytes, Buffer.byteLength(JSON.stringify(fact.payload)))
    if (batch.length > 0 && batchBytes + bytes > APPEND_BYTES) {
      yield batch
      batch = []
      batchBytes = 0
    }
    batch.push(fact)
    batchBytes += bytes
  }
  if (batch.length > 0) yield batch
}

/** The append of `fact` to the fork, with all content that it references: each session proves only its own. */
async function withContent(fact: StoredFact, sessionId: string, content: ContentResolver, readNode: ReadSessionContentNode): Promise<EventStoreAppend> {
  const { type, version, timestamp, actor, payload } = fact
  const sessionContentNodes: SessionContentNodeRow[] = []
  const stage = async (nodes: readonly SessionContentNodeRow[]) => { sessionContentNodes.push(...nodes) }
  for (const evidence of [payload.mutationEvidence, asRecord(payload.details)?.mutationEvidence]) await copyMutationEvidence(evidence, readNode, stage)
  for (const { root } of sessionContentReferencesIn(payload)) await copySessionContentTree(root, readNode, stage)
  const at = { eventType: type, eventPosition: fact.position, aggregateId: fact.aggregateId }
  const contentRows = storedToolContentReferences(fact).map((reference) => ({
    sha256: reference.sha256, bytes: reference.bytes, content: resolveToolContentReference(content, fact.sessionId, reference, at),
  }))
  return {
    aggregateId: `session:${sessionId}`, sessionId, type, version, timestamp, actor, payload,
    ...(contentRows.length > 0 ? { contentRows } : {}),
    ...(sessionContentNodes.length > 0 ? { sessionContentNodes } : {}),
  }
}
