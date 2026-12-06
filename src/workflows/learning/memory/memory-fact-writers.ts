import { redactSecrets } from "../../../infra/redact-secrets.js"
import type { MemoryCuratedEntry, MemoryCurationOperation, MemoryCurationProposedFact, MemoryEntryRecord, MemoryWrittenFact } from "./memory-facts.js"

/** Actor of one memory write. The origin decides it, so the current writer and
 *  the version-1 upgrade derive it the same way. */
export function memoryWriteActor(origin: MemoryWrittenFact["payload"]["origin"]): MemoryWrittenFact["actor"] {
  return origin.kind === "user" ? "user" : "agent"
}

/** Entry text as a fact records it. A hand edit can put a credential in a
 *  store, so a removed entry is redacted like an added one. */
function recordedEntry(entry: MemoryEntryRecord): MemoryEntryRecord {
  return { content: redactSecrets(entry.content), protected: entry.protected }
}

/** The changes one write made, as its fact records them. */
export interface MemoryWriteChanges {
  readonly previousContentHash: string | null
  readonly added: readonly MemoryEntryRecord[]
  readonly removed: readonly MemoryEntryRecord[]
}

// One mutation of a bounded memory store. The runtime records it on behalf of
// whoever authored the write; the store file is the artifact, this is the
// audit trail. A writer always knows the identity of the append it prepares
// and the entries it changes, so this constructor takes both directly and the
// payload's adopted-version-1 identity and unrecorded changes stay unreachable
// from any write path.
export function memoryWrittenFact(
  payload: Omit<MemoryWrittenFact["payload"], "identity" | "changes"> & { readonly mutationId: string; readonly changes: MemoryWriteChanges },
): MemoryWrittenFact {
  const { mutationId, changes, ...rest } = payload
  return {
    type: "memory.written",
    version: 4,
    actor: memoryWriteActor(payload.origin),
    payload: {
      ...rest,
      identity: { kind: "recorded", mutationId },
      changes: {
        kind: "recorded",
        previousContentHash: changes.previousContentHash,
        added: changes.added.map(recordedEntry),
        removed: changes.removed.map(recordedEntry),
      },
    },
  } satisfies MemoryWrittenFact
}

function redactedEntry(entry: MemoryCuratedEntry): MemoryCuratedEntry {
  return { content: redactSecrets(entry.content), sha256: entry.sha256 }
}

function redactedOperation(operation: MemoryCurationOperation): MemoryCurationOperation {
  const reason = redactSecrets(operation.reason)
  const claim = operation.claim === undefined ? {} : { claim: { kind: operation.claim.kind, quote: redactSecrets(operation.claim.quote) } }
  switch (operation.kind) {
    case "merge":
      return { ...operation, entries: operation.entries.map(redactedEntry), content: redactSecrets(operation.content), reason, ...claim }
    case "rewrite":
      return { ...operation, entry: redactedEntry(operation.entry), content: redactSecrets(operation.content), reason, ...claim }
    case "move":
    case "delete":
    case "flag":
      return { ...operation, entry: redactedEntry(operation.entry), reason, ...claim }
  }
}

/** One recorded curation proposal, with recognized credentials redacted from
 *  every text it carries, the reason of a refusal included. */
export function memoryCurationProposedFact(payload: MemoryCurationProposedFact["payload"]): MemoryCurationProposedFact {
  const result: MemoryCurationProposedFact["payload"]["result"] = payload.result.kind === "proposed"
    ? { kind: "proposed", operations: payload.result.operations.map(redactedOperation) }
    : { kind: "refused", reason: redactSecrets(payload.result.reason) }
  return { type: "memory.curation.proposed", version: 1, actor: "agent", payload: { ...payload, result } }
}
