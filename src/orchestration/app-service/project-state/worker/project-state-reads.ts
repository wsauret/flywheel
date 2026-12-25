import { pack } from "msgpackr"
import { asAsyncEventReadSurface, CorruptEventRowError, MAX_STATE_PAGE_EXAMINED_ROWS, pageReadQuery, type AsyncEventStateReadSurface, type EventStoreReadSurface, type FactQuery, type FoldEvidenceRequest, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { boundedEvidenceReader } from "../../../session/history/bounded-evidence.js"
import type { ProjectStateReadOperation } from "../project-state-operation.js"
import { boundedProjectStatePage, boundedProjectStateSlice, encodeProjectStateFact, type ProjectStateContentRow, type ProjectStateResult } from "../project-state-protocol.js"
import { projectStateFactReferences, readProjectStateContent } from "./project-state-content.js"

/** Answers the reads that any connection to a project's store may serve, from
 *  the connection of `reader`. The state Worker and the read Worker both
 *  answer through it, so a read has one answer wherever it runs. */
export function createProjectStateReads(reader: EventStoreReadSurface): (operation: ProjectStateReadOperation) => Promise<ProjectStateResult> {
  const evidenceReader = boundedEvidenceReader(asAsyncEventReadSurface(reader))
  return async (operation) => {
    switch (operation.kind) {
      case "facts.latest-position":
        return { kind: "position", position: reader.readTolerant({ types: [operation.type], order: "desc", limit: 1 })[0]?.position ?? 0 }
      case "facts.latest-payload":
        return { kind: "latest-payload", payload: await evidenceReader.readLatestPayloadByAggregateAndType(operation.aggregateId, operation.type) }
      case "facts.latest-by-types":
        return { kind: "fact-list", facts: await evidenceReader.readLatestByAggregateAndTypes(operation.aggregateId, operation.types) }
      case "in-flight.read":
        return { kind: "in-flight", records: reader.readInFlight(operation.sessionId, operation.kinds, operation.keyPrefix) }
      case "in-flight.sessions":
        return { kind: "session-ids", sessionIds: reader.sessionsWithInFlight(operation.inFlightKind) }
      case "aggregate.count":
        return { kind: "count", count: reader.countByAggregate(operation.aggregateId) }
      case "facts.slice":
        return readExactFactSlice(evidenceReader, reader, operation)
      case "facts.page": {
        if (!boundedProjectStatePage(operation.maxRows, operation.maxBytes)) return { kind: "refused", reason: "invalid" }
        const evidence = pageFoldEvidence(reader, operation.query, operation.evidence)
        const upperPosition = operation.upperPosition ?? reader.currentPosition()
        const bounds = pageReadQuery(operation.query, upperPosition, operation.afterPosition ?? 0, operation.maxRows)
        // Keep an idle replay as cheap as a position capture inside this request.
        // A tool-use id filter can examine a whole history for one match, so
        // its page ends at the facts it examined and the reader asks on.
        const examined = upperPosition > bounds.after ? reader.examinedThrough(bounds.query, MAX_STATE_PAGE_EXAMINED_ROWS) : undefined
        const query = examined === undefined ? bounds.query : { ...bounds.query, beforePosition: examined + 1 }
        const facts = upperPosition <= bounds.after ? [] : (await evidenceReader.readSlice(query, operation.tolerant)).facts
        const page: (StoredFact | CorruptEventRowError)[] = []
        const contentRows: ProjectStateContentRow[] = []
        let encodedBytes = 0
        for (const fact of facts) {
          if (page.length >= bounds.rows) break
          const bytes = pack(encodeProjectStateFact(fact)).byteLength
          // A page always takes its first fact, also one larger than the
          // budget, so no stored fact stops a read (ARCH-SUBSTRATE-049).
          if (page.length > 0 && encodedBytes + bytes > operation.maxBytes) break
          const content = operation.content === "deferred" ? { rows: [], encodedBytes: 0, complete: true } :
            await inlineFactContent(reader, [fact], operation.maxRows - contentRows.length, Math.max(0, operation.maxBytes - encodedBytes - bytes))
          if (!content.complete && page.length > 0) break
          page.push(fact)
          contentRows.push(...content.rows)
          encodedBytes += bytes + content.encodedBytes
          if (!content.complete) break
        }
        const continuationPosition = facts.length > page.length ? (page.at(-1)?.position ?? bounds.after) : examined ?? null
        return { kind: "facts", facts: page, contentRows, upperPosition, continuationPosition, encodedBytes, ...evidence }
      }
      case "content.page":
      case "content.node":
      case "content.range":
        return readProjectStateContent(reader, operation)
    }
  }
}

async function readExactFactSlice(
  reader: AsyncEventStateReadSurface,
  storage: EventStoreReadSurface,
  operation: Extract<ProjectStateReadOperation, { kind: "facts.slice" }>,
): Promise<ProjectStateResult> {
  if (!boundedProjectStateSlice(operation.query, operation.maxRows, operation.maxBytes)) return { kind: "refused", reason: "invalid" }
  const facts = (await reader.readSlice(operation.query, operation.tolerant)).facts
  // A query for one fact always receives it, also when the fact is larger
  // than the budget (ARCH-SUBSTRATE-049). A slice of several facts is exact,
  // so one past its budget refuses rather than lose a fact.
  const singleton = operation.query.limit === 1 || operation.query.positions?.length === 1
  const slice: (StoredFact | CorruptEventRowError)[] = []
  let encodedBytes = 0
  for (const fact of facts) {
    const bytes = pack(encodeProjectStateFact(fact)).byteLength
    if (!singleton && encodedBytes + bytes > operation.maxBytes) {
      if (slice.length === 0) return { kind: "refused", reason: "oversize" }
      return { kind: "refused", reason: "oversize", message: "Exact fact slice exceeds its response budget" }
    }
    slice.push(fact)
    encodedBytes += bytes
  }
  const content = await inlineFactContent(storage, slice, operation.maxRows, Math.max(0, operation.maxBytes - encodedBytes))
  return { kind: "fact-slice", facts: slice, contentRows: content.rows, encodedBytes: encodedBytes + content.encodedBytes }
}

async function inlineFactContent(reader: EventStoreReadSurface, facts: readonly (StoredFact | CorruptEventRowError)[], maxRows: number, maxBytes: number) {
  const references = projectStateFactReferences(facts)
  if (references.length === 0) return { rows: [], encodedBytes: 0, complete: true }
  // A single fact can reference more content than one frame holds. Its
  // remaining references use content.page rather than refusing a valid fact.
  if (maxRows === 0 || maxBytes === 0) return { rows: [], encodedBytes: 0, complete: false }
  const content = await readProjectStateContent(reader, { kind: "content.page", references, maxRows, maxBytes })
  if (content.kind === "content") return { rows: content.rows, encodedBytes: content.encodedBytes, complete: content.continuationOffset === null }
  if (content.kind === "refused" && content.reason === "oversize") return { rows: [], encodedBytes: 0, complete: false }
  throw new Error("invalid inline fact content result")
}

/** The fold evidence that a page asks for. It is read before the page's
 *  facts, so a rewrite between the two shows as a changed generation at the
 *  next evidence read. */
function pageFoldEvidence(reader: Pick<EventStoreReadSurface, "foldEvidence">, query: FactQuery, request: FoldEvidenceRequest | undefined) {
  return request ? { foldEvidence: reader.foldEvidence(query, request.anchorAt) } : {}
}
