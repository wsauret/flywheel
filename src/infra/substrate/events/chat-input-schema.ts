import { Schema } from "effect";

/** How one session relates to another, in the order a listing shows them.
 *  Every schema and reader of a relation uses this one list. */
export const SESSION_RELATIONS = ["parent", "child", "sibling", "other"] as const;
export const SessionRelationSchema = Schema.Literals(SESSION_RELATIONS);
export type SessionRelation = typeof SessionRelationSchema.Type;

export const ChatAttachmentSchema = Schema.Struct({ marker: Schema.String, mediaType: Schema.String, data: Schema.String, name: Schema.optionalKey(Schema.String) });
const ChatInvocationSchema = Schema.Struct({ label: Schema.String, args: Schema.optionalKey(Schema.String) });
const Line = Schema.Int.check(Schema.isGreaterThan(0))
const Anchor = Schema.Struct({
  path: Schema.NonEmptyString,
  side: Schema.Literals(["old", "new"]),
  line: Line,
  endLine: Line,
  quote: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
}).check(Schema.makeFilter(({ line, endLine, quote }) => (endLine >= line && quote.length <= endLine - line + 1) || "Invalid review span"))
const Comment = Schema.Struct({ id: Schema.NonEmptyString, anchor: Anchor, body: Schema.NonEmptyString.check(Schema.isMaxLength(8000)) })
export const ChatReviewSchema = Schema.Array(Schema.Struct({
  root: Schema.NonEmptyString,
  comments: Schema.Array(Comment).check(Schema.isMinLength(1)),
})).check(Schema.isMinLength(1))
export const ChatInputObjectSchema = Schema.Struct({
  text: Schema.String,
  attachments: Schema.optionalKey(Schema.Array(ChatAttachmentSchema)),
  invocation: Schema.optionalKey(ChatInvocationSchema),
  review: Schema.optionalKey(ChatReviewSchema),
  submissionIds: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});
