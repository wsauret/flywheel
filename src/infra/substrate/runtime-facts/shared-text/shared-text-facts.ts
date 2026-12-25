import { createHash } from "node:crypto"
import { Schema } from "effect"
import { errorMessage } from "../../../diagnostics/error-message.js"
import { InvariantViolation } from "../../../guards/invariant.js"
import { isRecord, type UnknownRecord } from "../../../guards/record.js"

/* Which facts hold text that sessions share, and how the store writes them
 * (ARCH-SUBSTRATE-055). Each family has two versions. The inline version is the
 * one that every writer appends and every reader receives. The stored version
 * names its texts by hash and size, and exists only in a row of the store. A
 * fact without a text worth a reference is stored in its inline version. */

/** The text between two sections of a system prompt. It is part of the stored
 *  versions, because the restore joins with it. So it stays as it is when the
 *  prompt assembler changes its own separator. */
const SECTION_SEPARATOR = "\n\n---\n\n"

const SharedTextReferenceSchema = Schema.Struct({
  shared: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
type SharedTextReference = typeof SharedTextReferenceSchema.Type

/** One text that a stored fact names. */
export interface SharedText {
  readonly sha256: string
  readonly content: string
}

/** A text in place, or the reference that stands for it. */
type StoredText = string | SharedTextReference
type ShareText = (text: string) => StoredText
type RestoreText = (reference: SharedTextReference) => string

interface SharedTextFamily {
  readonly inlineVersion: number
  readonly storedVersion: number
  /** The payload with each of its texts replaced by the answer of `share`. A
   *  value that is not the family's own stays, for the reader to report. */
  readonly share: (payload: UnknownRecord, share: ShareText) => UnknownRecord
  /** The inverse of `share`. Throws for a payload that `share` cannot make. */
  readonly restore: (payload: UnknownRecord, restore: RestoreText) => UnknownRecord
}

const decodeReference = Schema.decodeUnknownSync(SharedTextReferenceSchema, { onExcessProperty: "error" })
const decodeSections = Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.NonEmptyArray(Schema.Union([Schema.String, SharedTextReferenceSchema]))]), { onExcessProperty: "error" })
const decodeParts = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))
const decodeSurface = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/** `holder` with the sections of its field `field` shared. */
function shareSections(holder: UnknownRecord, field: string, share: ShareText): UnknownRecord {
  const text = holder[field]
  if (typeof text !== "string") return holder
  const sections = text.split(SECTION_SEPARATOR).map(share)
  return sections.every((section) => typeof section === "string") ? holder : { ...holder, [field]: sections }
}

function restoreSections(stored: unknown, restore: RestoreText): string {
  const sections = decodeSections(stored)
  return typeof sections === "string" ? sections : sections.map((section) => typeof section === "string" ? section : restore(section)).join(SECTION_SEPARATOR)
}

/** The fields of a tool surface, which are one shared text. */
const SURFACE_FIELDS: ReadonlySet<string> = new Set(["tools", "omittedTools"])
/** The field that names it, in the place of the first of them. */
const SURFACE_REFERENCE_FIELD = "surface"

const FAMILIES: ReadonlyMap<string, SharedTextFamily> = new Map([
  ["prompt.assembled", {
    inlineVersion: 5,
    storedVersion: 6,
    share: (payload, share) => shareSections(payload, "systemPrompt", share),
    restore: (payload, restore) => ({ ...payload, systemPrompt: restoreSections(payload.systemPrompt, restore) }),
  }],
  ["conversation.prompt.fixed", {
    inlineVersion: 1,
    storedVersion: 2,
    share: (payload, share) => Array.isArray(payload.parts) ? { ...payload, parts: payload.parts.map((part: unknown) => isRecord(part) ? shareSections(part, "text", share) : part) } : payload,
    restore: (payload, restore) => ({ ...payload, parts: decodeParts(payload.parts).map((part) => ({ ...part, text: restoreSections(part.text, restore) })) }),
  }],
  ["tool_surface.selected", {
    inlineVersion: 5,
    storedVersion: 6,
    share(payload, share) {
      const fields = Object.entries(payload)
      const surface = share(JSON.stringify(Object.fromEntries(fields.filter(([field]) => SURFACE_FIELDS.has(field)))))
      if (typeof surface === "string") return payload
      const first = fields.find(([field]) => SURFACE_FIELDS.has(field))?.[0]
      return Object.fromEntries(fields.flatMap(([field, value]) => field === first ? [[SURFACE_REFERENCE_FIELD, surface]] : SURFACE_FIELDS.has(field) ? [] : [[field, value]]))
    },
    restore: (payload, restore) => Object.fromEntries(Object.entries(payload).flatMap(([field, value]) =>
      field === SURFACE_REFERENCE_FIELD ? Object.entries(decodeSurface(restore(decodeReference(value)))) : [[field, value]])),
  }],
])

interface VersionedFact {
  readonly type: string
  readonly version: number
}

/** Whether a row of this type and version names shared text. */
export function namesSharedText({ type, version }: VersionedFact): boolean {
  return FAMILIES.get(type)?.storedVersion === version
}

/** The stored version of a fact, with the texts that the same commit must
 *  give to the store. */
export interface SharedTextRow {
  readonly version: number
  readonly payloadJson: string
  readonly texts: readonly SharedText[]
}

/** The stored version of the fact whose payload is `payload` and whose payload
 *  text is `payloadJson`, or undefined when the fact is stored as it is: its
 *  family shares no text, no text is larger than its reference, or the stored
 *  version would not restore `payloadJson` byte for byte. */
export function shareFactText(fact: VersionedFact & { readonly payload: UnknownRecord }, payloadJson: string): SharedTextRow | undefined {
  const family = FAMILIES.get(fact.type)
  if (family?.inlineVersion !== fact.version) return undefined
  const texts = new Map<string, string>()
  const payload = family.share(fact.payload, (text) => {
    const bytes = Buffer.byteLength(text)
    // SQLite keeps UTF-8, which has no form for half of a surrogate pair.
    if (!text.isWellFormed() || bytes <= referenceBytes(bytes)) return text
    const reference = referenceTo(text)
    texts.set(reference.shared, text)
    return reference
  })
  if (texts.size === 0) return undefined
  // SAFETY: `share` got every reference of `payload` from the callback above, which kept its text.
  if (JSON.stringify(family.restore(payload, ({ shared }) => texts.get(shared)!)) !== payloadJson) return undefined
  return { version: family.storedVersion, payloadJson: JSON.stringify(payload), texts: [...texts].map(([sha256, content]) => ({ sha256, content })) }
}

/** A fact as a reader names it in an error. */
export interface StoredTextFact extends VersionedFact {
  readonly position: number
  readonly aggregateId: string
  readonly payload: UnknownRecord
}

/** Restores one fact as the store holds it to its inline version. Any other
 *  fact returns unchanged. `read` answers the text of a hash, or null when the
 *  store has none. Throws the canonical InvariantViolation when a text is
 *  missing or does not match its reference, and for a payload of a stored
 *  version that no writer makes. */
export function restoreFactText<Fact extends StoredTextFact>(fact: Fact, read: (sha256: string) => string | null): Fact {
  const family = FAMILIES.get(fact.type)
  if (family?.storedVersion !== fact.version) return fact
  const violation = (kind: "missing-producer-event" | "schema-mismatch", detail: string, cause?: unknown) =>
    new InvariantViolation({ kind, eventType: fact.type, eventVersion: fact.version, eventPosition: fact.position, aggregateId: fact.aggregateId, detail }, { cause })
  try {
    const payload = family.restore(fact.payload, ({ shared, bytes }) => {
      const content = read(shared)
      if (content === null) throw violation("missing-producer-event", `shared text ${shared} is missing`)
      const found = referenceTo(content)
      if (found.shared !== shared || found.bytes !== bytes) throw violation("schema-mismatch", `shared text ${shared} (${bytes} bytes) resolved to ${found.shared} (${found.bytes} bytes)`)
      return content
    })
    return { ...fact, version: family.inlineVersion, payload }
  } catch (error) {
    if (error instanceof InvariantViolation) throw error
    throw violation("schema-mismatch", `version ${fact.version}: ${errorMessage(error)}`, error)
  }
}

function referenceTo(text: string): SharedTextReference {
  return { shared: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text) }
}

/** The size in bytes of the reference, which is ASCII, to a text of `bytes` bytes. */
function referenceBytes(bytes: number): number {
  return JSON.stringify({ shared: "0".repeat(64), bytes }).length
}
