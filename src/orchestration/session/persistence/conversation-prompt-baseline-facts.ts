import { Schema } from "effect";
import { defineFact } from "../../../infra/substrate/facts/event-registry.js";

const PromptPartSchema = Schema.Struct({
  label: Schema.NonEmptyString,
  tier: Schema.Literals(["stable", "session", "conversation"]),
  change: Schema.Literals(["replace", "catalog", "hold"]),
  text: Schema.String,
  /** The sections of the built-in instructions that hold the text, in order: each run covers its next `length` UTF-16
   *  units (ARCH-CONTEXT-051). A run without a section joined none. A prompt that was recorded without the runs does
   *  not say what each sentence belonged to, so no pass can add them, and a reader names its parts by label only.
   *  Compatibility: last written by v0.1.7. */
  runs: Schema.optionalKey(Schema.Array(Schema.Struct({ section: Schema.optionalKey(Schema.NonEmptyString), length: Schema.Int.check(Schema.isGreaterThan(0)) }))),
});

export const ConversationPromptFixedFactSchema = defineFact({
  type: "conversation.prompt.fixed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    /** The context that the prompt is fixed for (`promptContextOpening`). */
    opening: Schema.NonEmptyString,
    /** The code, the model, and the tool surface that the prompt rendered for. */
    identity: Schema.NonEmptyString,
    parts: Schema.Array(PromptPartSchema),
  }),
});

export const ConversationPromptBaselineFactSchemas = [ConversationPromptFixedFactSchema] as const;
export type ConversationPromptFixedFact = typeof ConversationPromptFixedFactSchema.Type;
