import { Schema } from "effect"
import { errorMessage } from "../../diagnostics/error-message.js"
import type { StoredFact } from "./event-store-types.js"
import { InvariantViolation } from "../../guards/invariant.js"
import { TOOL_CONTENT_REFERENCE_FACT_DEFINITIONS } from "../runtime-facts/runtime-fact-types.js"
import {
  chatEntryToolContentReferences,
  readToolContentReference,
  resolveToolContentReference,
  TOOL_TEXT_SITES,
  type ContentResolver,
  type ToolContentReference,
  type ToolContentRow,
  type ToolTextSite,
} from "../runtime-facts/tool-content.js"
import type { ToolOutcome } from "../runtime-facts/tool-outcome.js"

// The reference-capable stored versions (tool output dedup). Hydration is
// their only reader: it restores the inline form of each type,
// so projections never receive ordinary tool-text references.
const STORED_REFERENCE_VERSIONS = TOOL_CONTENT_REFERENCE_FACT_DEFINITIONS.map((definition) => ({
  type: definition.type,
  version: definition.version,
  decode: Schema.decodeUnknownSync(definition.payload, { onExcessProperty: "error" }),
}))

/** The reference-capable definition that `fact` is stored at, or undefined
 *  for any other type or version. */
function storedReferenceVersion(fact: StoredFact): typeof STORED_REFERENCE_VERSIONS[number] | undefined {
  return STORED_REFERENCE_VERSIONS.find(({ type, version }) => type === fact.type && version === fact.version)
}

/** The sites of `fact` that hold a reference. */
function referenceSites(fact: StoredFact, type: keyof typeof TOOL_TEXT_SITES): (ToolTextSite & { readonly text: ToolContentReference })[] {
  return TOOL_TEXT_SITES[type](fact.payload).flatMap((site) => typeof site.text === "string" ? [] : [{ ...site, text: site.text }])
}

/** Every tool-content reference one stored fact holds: the references at the
 *  `TOOL_TEXT_SITES` of a reference-capable tool fact version, and the
 *  toolResult reference parts of `chat.entries.appended`. A reader that loads
 *  content for a page asks for these rows and no others. A malformed site
 *  holds no reference here, because its hydration reports it. */
export function storedToolContentReferences(fact: StoredFact): ToolContentReference[] {
  if (fact.type === "chat.entries.appended") return chatEntryToolContentReferences(fact.payload)
  const stored = storedReferenceVersion(fact)
  return stored === undefined ? [] : referenceSites(fact, stored.type).map(({ text }) => text)
}

/** Lower one stored fact to its inline shape. A reference-capable tool
 *  result/output row comes back as an inline copy whose
 *  references at its `TOOL_TEXT_SITES` are resolved to exact, sha256-verified
 *  text; every other fact returns unchanged (so the map is idempotent). Failed
 *  resolution and a malformed stored payload both throw the canonical
 *  InvariantViolation. */
export function hydrateToolContentFact(fact: StoredFact, toolContent: ContentResolver): StoredFact {
  return lowerToolContentFact(fact, (reference) => resolveReference(fact, toolContent, reference))
}

/** Lowers a fact that its writer has just committed together with `rows` to
 *  its inline shape, as `hydrateToolContentFact` does. Each referenced text
 *  comes from the row that carried it into the same commit, so nothing is read
 *  back from the store or hashed again. */
export function inlineCommittedToolContentFact(fact: StoredFact, rows: readonly ToolContentRow[]): StoredFact {
  const committed: ContentResolver = {
    resolve: (_sessionId, sha256) => rows.find((row) => row.sha256 === sha256)?.content ?? null,
    resolveSessionContent: () => null,
  }
  return lowerToolContentFact(fact, (reference) => readToolContentReference(committed, fact.sessionId, reference, {
    eventType: fact.type,
    eventPosition: fact.position,
    aggregateId: fact.aggregateId,
  }))
}

/** Lowers one stored fact as `hydrateToolContentFact` does, with an empty
 *  text at each referenced site, for a reader that reads none of those texts. */
export function elideToolContentFact(fact: StoredFact): StoredFact {
  return lowerToolContentFact(fact, () => "")
}

function lowerToolContentFact(fact: StoredFact, text: (reference: ToolContentReference) => string): StoredFact {
  const stored = storedReferenceVersion(fact)
  if (stored === undefined) return fact
  decodeStoredPayload(fact, stored.decode)
  const inlined = referenceSites(fact, stored.type).map((site) => [site.field, site.replace(text(site.text))])
  return { ...fact, version: fact.type === "tool.execution_output.recorded" && fact.version === 2 ? 1 : 3, payload: { ...fact.payload, ...Object.fromEntries(inlined) } }
}

function resolveReference(fact: StoredFact, toolContent: ContentResolver, reference: ToolContentReference): string {
  return resolveToolContentReference(toolContent, fact.sessionId, reference, {
    eventType: fact.type,
    eventPosition: fact.position,
    aggregateId: fact.aggregateId,
  })
}

/** The call that a reference-capable tool fact names, and the outcome that a
 *  result fact records, decoded strictly from its stored version without
 *  resolving any content, or undefined for every other fact. A reader that
 *  needs only which call a fact names, or how a call ended, loads no tool
 *  content through this. */
export function storedToolCallIdentity(fact: StoredFact): { readonly toolUseId: string; readonly parentToolUseId?: string; readonly modelRequestId?: string; readonly outcome?: ToolOutcome } | undefined {
  const stored = storedReferenceVersion(fact)
  if (stored === undefined) return undefined
  const payload = decodeStoredPayload(fact, stored.decode)
  const { toolUseId, parentToolUseId, modelRequestId } = payload
  return {
    toolUseId,
    ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
    ...(modelRequestId === undefined ? {} : { modelRequestId }),
    ...("outcome" in payload ? { outcome: payload.outcome } : {}),
  }
}

function decodeStoredPayload<T>(fact: StoredFact, decode: (value: unknown) => T): T {
  try {
    return decode(fact.payload)
  } catch (err) {
    throw new InvariantViolation(
      {
        kind: "schema-mismatch",
        eventType: fact.type,
        eventPosition: fact.position,
        aggregateId: fact.aggregateId,
        detail: `version ${fact.version} (${fact.id}): ${errorMessage(err)}`,
      },
      { cause: err },
    )
  }
}
