import { Schema } from "effect";
import { LlmToolOutputPartSchema } from "../../../infra/providers/llm/tool-output-part-schema.js";
import { MutationEvidenceResultDetailsSchema } from "../../../infra/substrate/runtime-facts/runtime-mutation-evidence.js";
import { TOOL_OUTCOME_VALUES } from "../../../infra/substrate/runtime-facts/tool-outcome.js";
import { StoredImagePartSchema } from "../../../infra/substrate/stored-images.js";
import { ToolStateReferenceSchema } from "../../../infra/substrate/session-content-schema.js";

/** Inline mutation evidence written before 2026-10-16 is normalized at the family recovery boundary. Remove this conversion after 2027-04-16. */
export const UnversionedFinalizedToolResultCheckpointSchema = Schema.Struct({
  conversationId: Schema.String,
  toolUseId: Schema.String,
  toolName: Schema.String,
  budgetExempt: Schema.Boolean,
  /** The batch bound in force when the result was finalized. Every current write sets it. */
  turnBudgetChars: Schema.optionalKey(Schema.Number),
  /** Cells written before 2026-10-27 record the context window instead, and
   *  recovery derives the fixed-share bound from it. Remove after 2027-04-27. */
  contextWindowTokens: Schema.optionalKey(Schema.Number),
  registrationOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: Schema.mutable(Schema.Array(LlmToolOutputPartSchema)).check(Schema.isNonEmpty()),
  outcome: Schema.Literals(TOOL_OUTCOME_VALUES),
  details: Schema.optionalKey(Schema.Unknown),
  modelRequestId: Schema.optionalKey(Schema.String),
  parentToolUseId: Schema.optionalKey(Schema.String),
  contentTruncated: Schema.optionalKey(Schema.Boolean),
  originalContentBytes: Schema.optionalKey(Schema.Number),
  originalContentSha256: Schema.optionalKey(Schema.String),
  fullContentPath: Schema.optionalKey(Schema.String),
  semanticOutputTruncated: Schema.optionalKey(Schema.Boolean),
  byteOutputTruncated: Schema.optionalKey(Schema.Boolean),
  executionOutputTail: Schema.optionalKey(Schema.String),
});

// Field order is the encoded key order of every current write, so the
// bare-key shape is derived by omission rather than by reordering fields.
const { conversationId: _conversationId, toolName: _toolName, budgetExempt: _budgetExempt, turnBudgetChars: _turnBudgetChars, contextWindowTokens: _contextWindowTokens, registrationOrdinal: _registrationOrdinal, ...bareKeyFields } = UnversionedFinalizedToolResultCheckpointSchema.fields;
const BareKeyFinalizedToolResultCheckpointSchema = Schema.Struct(bareKeyFields);

/** Version 2 holds image bytes inline. A current writer uses it only for a
 *  result without images; recovery reads an inline image in it until
 *  2027-06-01, when no cell of an earlier build remains. */
export const FinalizedToolResultCheckpointSchema = Schema.Struct({
  ...UnversionedFinalizedToolResultCheckpointSchema.fields,
  version: Schema.Literal(2),
  details: Schema.optionalKey(MutationEvidenceResultDetailsSchema),
  /** The directory that the call moved its chat to (ARCH-DIRECTORIES-027), so that recovery records the move with
   *  the result. Absent for every other call and in cells written before 2026-12-04. */
  executionDirectory: Schema.optionalKey(Schema.NonEmptyString),
  /** Absent for a result with no private change, including all earlier cells. */
  toolState: Schema.optionalKey(ToolStateReferenceSchema),
});

/** Version 3 holds each image as a reference to its bytes in the session
 *  content tree, which the writer stages before the cell, and refuses inline
 *  image bytes. A writer uses it only for a result that holds an image. */
export const StoredImageFinalizedToolResultCheckpointSchema = Schema.Struct({
  ...FinalizedToolResultCheckpointSchema.fields,
  version: Schema.Literal(3),
  content: Schema.mutable(Schema.Array(Schema.Union([
    Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
    StoredImagePartSchema,
  ]))).check(Schema.isNonEmpty()),
});

export type FinalizedToolResultCheckpoint = typeof FinalizedToolResultCheckpointSchema.Type;
/** A version 3 checkpoint with its images resolved to their bytes. */
type HydratedStoredImageCheckpoint = Omit<typeof StoredImageFinalizedToolResultCheckpointSchema.Type, "content"> & Pick<FinalizedToolResultCheckpoint, "content">;
/** A current or supported historical checkpoint, with inline content. */
export type RecoverableCheckpoint = FinalizedToolResultCheckpoint | HydratedStoredImageCheckpoint | typeof UnversionedFinalizedToolResultCheckpointSchema.Type;

/** Reads the pre-conversation checkpoint shape without inventing missing metadata. */
export const decodeLegacyFinalizedToolResultCheckpoint = Schema.decodeUnknownSync(BareKeyFinalizedToolResultCheckpointSchema, { onExcessProperty: "error" });

export const FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND = "finalized-tool-result";

export function finalizedToolResultCheckpointKey(conversationId: string, toolUseId: string): string {
  return `${conversationId}:${toolUseId}`;
}

/** Decodes current and supported historical cells, rejecting unknown shapes without discarding their bytes.
 *  A version 3 cell keeps its image references, which the recovery reader resolves. */
export const decodeRecoverableCheckpoint = Schema.decodeUnknownSync(Schema.Union([
  StoredImageFinalizedToolResultCheckpointSchema, FinalizedToolResultCheckpointSchema, UnversionedFinalizedToolResultCheckpointSchema,
]), { onExcessProperty: "error" });
