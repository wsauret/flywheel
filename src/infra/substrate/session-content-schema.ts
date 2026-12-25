import { Schema } from "effect"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const SESSION_CONTENT_WINDOW_BYTES = 64 * 1024
export const SessionContentReferenceSchema = Schema.Struct({
  version: Schema.Literal(1), root: Hash, bytes: Count, sha256: Hash,
})

/** Tools own the value encoding. A key alone deletes it. An idle call submits no change. */
const ToolStateValue = Schema.Tuple([Schema.String, Schema.String])
export const ToolStateSnapshotSchema = Schema.Array(ToolStateValue)
export const ToolStateChangesSchema = Schema.Array(Schema.Union([ToolStateValue, Schema.Tuple([Schema.String])])).check(Schema.isNonEmpty())
export type ToolStateSnapshot = typeof ToolStateSnapshotSchema.Type
export type ToolStateChanges = typeof ToolStateChangesSchema.Type

/** A tool's private change, stored with its result and any hold that can recover it. */
export const ToolStateReferenceSchema = Schema.Struct({
  type: Schema.Literal("tool_state_reference"),
  owner: Schema.NonEmptyString,
  content: SessionContentReferenceSchema,
  /** The tool keeps this change also when its result reports an error (ARCH-TOOLS-078). Absent for every other
   *  change, including all changes that an earlier build stored. */
  outlivesError: Schema.optionalKey(Schema.Literal(true)),
})
export type ToolStateReference = typeof ToolStateReferenceSchema.Type

/** One conversation message that no conversation holds, stored as JSON. */
export const StoredMessageReferenceSchema = Schema.Struct({
  type: Schema.Literal("message_reference"),
  content: SessionContentReferenceSchema,
})
export type StoredMessageReference = typeof StoredMessageReferenceSchema.Type
export const SessionContentManifestReferenceSchema = Schema.Struct({
  version: Schema.Literal(1), root: Hash, bytes: Count, entries: Count,
})
