import { parseProjectionFact } from "../../src/infra/substrate/projection/event-projection.js"
import type { StoredFact } from "../../src/infra/substrate/store/event-store-types.js"
import { parseHandoffFact } from "../../src/workflows/output-contract/facts.js"
import { reduceHandoffRecord, type HandoffRecord } from "../../src/workflows/output-contract/projection.js"

/** The output record of each attempt in `events`, in the order of its first output fact. */
export function handoffRecords(events: readonly StoredFact[]): readonly HandoffRecord[] {
  const records = new Map<string, HandoffRecord>()
  for (const event of events) {
    if (event.type !== "handoff.written" && event.type !== "handoff.validated") continue
    const fact = parseProjectionFact(event, parseHandoffFact)
    records.set(fact.payload.attemptId, reduceHandoffRecord(records.get(fact.payload.attemptId), fact))
  }
  return [...records.values()]
}
