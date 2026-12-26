import {
  CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact,
} from "../../../infra/substrate/store/event-store-types.js"
import { asRecord } from "../../../infra/guards/record.js"
import { parseStoredSessionRuntimeFact } from "../../../infra/substrate/runtime-facts/runtime-fact-parser.js"
import { parseConversationTreeFact } from "../conversation/conversation-facts.js"
import { parseFileMutationFact } from "../file-mutations/file-mutation-facts.js"

/** Whether a fact carries mutation evidence, which its strict parser proves. */
function ownsEvidence({ type, payload }: StoredFact): boolean {
  switch (type) {
    case "tool.result.recorded": return asRecord(payload.details)?.mutationEvidence !== undefined
    case "tool.execution_output.recorded":
    case "file.landing.recorded": return payload.mutationEvidence !== undefined
    case "file.artifact.recorded": return payload.artifactKind === "mutation_diff" || payload.evidence !== undefined
    case "chat.entries.appended": return Array.isArray(payload.entries)
      && payload.entries.some(entry => asRecord(asRecord(entry)?.message)?.mutationEvidence !== undefined)
    default: return false
  }
}

function parseEvidenceFact({ type, version, actor, payload }: StoredFact): void {
  const fact = { type, version, actor, payload }
  if (type === "file.artifact.recorded" || type === "file.landing.recorded") parseFileMutationFact(fact)
  else if (type === "chat.entries.appended") parseConversationTreeFact(fact)
  else parseStoredSessionRuntimeFact(fact)
}

/** The fact itself, or a typed gap of a few bytes in place of a row that
 *  cannot be read: a corrupt row, or a fact whose mutation evidence its parser
 *  refuses. So no reader and no transport carries unbounded unreadable bytes. */
export function boundFact(event: StoredFact | CorruptEventRowError): StoredFact | CorruptEventRowError {
  if (event instanceof CorruptEventRowError) return gap(event.row, event.row.rawPayload)
  if (!ownsEvidence(event)) return event
  try {
    parseEvidenceFact(event)
    return event
  } catch {
    const { aggregateId, seq, type, version, timestamp, actor, sessionId, id: eventId, position } = event
    return gap({ aggregateId, seq, type, version, timestamp, actor, sessionId, eventId, position }, JSON.stringify(event.payload))
  }
}

/** `reader` with every fact that it answers bounded by `boundFact`. A strict
 *  read throws the first gap. */
export function boundedEvidenceReader(reader: AsyncEventStateReadSurface): AsyncEventStateReadSurface {
  const boundFacts = (facts: readonly (StoredFact | CorruptEventRowError)[], tolerant: boolean | undefined) => tolerant ? facts.map(boundFact) : facts.map(strictFact)
  return {
    ...reader,
    async readLatestByAggregateAndTypes(aggregateId, types) {
      return (await reader.readLatestByAggregateAndTypes(aggregateId, types)).map(strictFact)
    },
    async readSlice(query, tolerant) {
      const result = await reader.readSlice(query, tolerant)
      return { ...result, facts: boundFacts(result.facts, tolerant) }
    },
    async readPage(query, upperPosition, afterPosition, tolerant, content, evidence) {
      const result = await reader.readPage(query, upperPosition, afterPosition, tolerant, content, evidence)
      return { ...result, facts: boundFacts(result.facts, tolerant) }
    },
  }
}

function strictFact(event: StoredFact | CorruptEventRowError): StoredFact {
  const fact = boundFact(event)
  if (fact instanceof CorruptEventRowError) throw fact
  return fact
}

function gap(row: Omit<CorruptEventRowError["row"], "rawPayload">, raw: string): CorruptEventRowError {
  return new CorruptEventRowError({ ...row, rawPayload: degradedPayload(row.type, raw) }, "Mutation evidence is unavailable")
}

function degradedPayload(type: string, raw: string): string {
  // A corrupt per-file settlement still supersedes its older tool summary.
  let target = {}
  if (type === "file.artifact.recorded") {
    try {
      const payload = asRecord(JSON.parse(raw))
      if (payload?.artifactKind === "mutation_diff" && typeof payload.mutationId === "string") target = { artifactKind: "mutation_diff", mutationId: payload.mutationId }
    } catch { /* A row that is not JSON names no settlement. */ }
  }
  return JSON.stringify({ kind: "degraded", rawSha256: new Bun.CryptoHasher("sha256").update(raw).digest("hex"), rawBytes: Buffer.byteLength(raw), ...target })
}
