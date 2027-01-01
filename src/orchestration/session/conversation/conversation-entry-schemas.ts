import { MutationEvidenceSchema } from "../../../infra/substrate/file-mutations/mutation-evidence-schema.js";
import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { LlmToolOutputPartSchema } from "../../../infra/providers/llm/tool-output-part-schema.js";
import { ToolContentReferencePartSchema } from "../../../infra/substrate/runtime-facts/tool-content.js";
import { StoredImagePartSchema } from "../../../infra/substrate/stored-images.js";
import { ToolStateReferenceSchema } from "../../../infra/substrate/session-content-schema.js";
import { AccessProviderIdSchema } from "../../../infra/providers/llm/access/access-provider.js";
import { ContentSubstitutionSchema } from "../../../infra/providers/llm/content-substitution.js";
import { ChatReviewSchema, SessionRelationSchema } from "../../../infra/substrate/events/chat-input-schema.js";
import { LLM_APIS, LLM_STOP_REASONS, MODEL_FAMILIES } from "../../../infra/providers/llm/conversation/messages.js";
import { REASONING_EFFORTS } from "../../../infra/providers/llm/models/reasoning-effort.js";

const DateTimeStringSchema = Schema.String.check(
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Expected ISO datetime string"),
);

const baseEntryFields = {
  id: Schema.NonEmptyString,
  parentId: Schema.NullOr(Schema.NonEmptyString),
  timestamp: DateTimeStringSchema,
};

const TextContentSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  signature: Schema.optionalKey(Schema.String),
});

const ImageContentSchema = Schema.Struct({
  type: Schema.Literal("image"),
  mediaType: Schema.String,
  data: Schema.String,
});

const ToolUseContentSchema = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Record(Schema.String, Schema.Unknown),
  registrationId: Schema.optionalKey(Schema.String),
  providerItemId: Schema.optionalKey(Schema.String),
  providerCallId: Schema.optionalKey(Schema.String),
  thoughtSignature: Schema.optionalKey(Schema.String),
});

const ThinkingContentSchema = Schema.Struct({
  type: Schema.Literal("thinking"),
  thinking: Schema.String,
  presentation: Schema.optionalKey(Schema.Literal("progress")),
  signature: Schema.optionalKey(Schema.String),
  redacted: Schema.optionalKey(Schema.Boolean),
});

const ReasoningContentSchema = Schema.Struct({
  type: Schema.Literal("reasoning"),
  id: Schema.String,
  encrypted_content: Schema.String,
  summary: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Struct({ type: Schema.Literal("summary_text"), text: Schema.String })))),
});

// Mirrors the in-memory ContentBlock union verbatim so a rebuilt context
// replays exactly what the live loop held: thinking signatures and encrypted
// reasoning items survive a restart the same way tool calls do.
const PersistedContentBlockSchema = Schema.Union([
  TextContentSchema,
  ImageContentSchema,
  ToolUseContentSchema,
  ThinkingContentSchema,
  ReasoningContentSchema,
]);

const PersistedContentSchema = Schema.Union([Schema.String, Schema.mutable(Schema.Array(PersistedContentBlockSchema))]);

/** The content of a stored user message whose images live in the session
 *  content tree: the persisted content with a stored image reference in
 *  place of each inline image, which it refuses. */
const StoredImageContentSchema = Schema.Union([Schema.String, Schema.mutable(Schema.Array(Schema.Union([
  TextContentSchema,
  StoredImagePartSchema,
  ToolUseContentSchema,
  ThinkingContentSchema,
  ReasoningContentSchema,
])))]);

const assistantAgentMessageFields = {
  kind: Schema.Literal("assistant"),
  content: PersistedContentSchema,
  incomplete: Schema.optionalKey(Schema.Literal(true)),
  /** Serving attribution captured from the provider's done event. The
   *  same-provider replay gates read these four fields; absent means
   *  cross-provider, so opaque deliberation blocks are downgraded rather
   *  than replayed verbatim. */
  accessProvider: Schema.optionalKey(AccessProviderIdSchema),
  provider: Schema.optionalKey(Schema.Literals(MODEL_FAMILIES)),
  api: Schema.optionalKey(Schema.Literals(LLM_APIS)),
  model: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.Number),
  stopReason: Schema.optionalKey(Schema.Literals(LLM_STOP_REASONS)),
  responseId: Schema.optionalKey(Schema.String),
};

/** The assistant message that `chat.entries.appended` stores. It never holds
 *  the reported reasoning count or the request's reasoning effort: a
 *  `chat.reasoning.reported` and a `chat.reasoning_effort.recorded` fact
 *  beside it hold them, so every build reads every entries fact in full. */
const StoredAssistantAgentMessageSchema = Schema.Struct(assistantAgentMessageFields);

/** The assistant message as the fold hands it on. It also holds the
 *  reasoning tokens the provider reported for the response, folded in from
 *  `chat.reasoning.reported`, so a rebuilt context counts the thinking that
 *  the same model re-sends (see `estimateConversationTokens`), and the effort
 *  that its request asked for, folded in from `chat.reasoning_effort.recorded`. */
const AssistantAgentMessageSchema = Schema.Struct({
  ...assistantAgentMessageFields,
  reasoningTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  reasoningEffort: Schema.optionalKey(Schema.Literals(REASONING_EFFORTS)),
});

const HumanProducerSchema = Schema.Struct({ kind: Schema.Literal("human") });

const RunlessSessionMessageEnvelopeSchema = Schema.Struct({
  name: Schema.String,
  relation: SessionRelationSchema,
  waits: Schema.Boolean,
  personWords: Schema.optionalKey(Schema.NonEmptyString),
});

/** A message from another session, with the envelope that its reader sees,
 *  as versions 5 to 10 store it: it never says that both sessions were
 *  agents of one workflow run. */
const RunlessSessionProducerSchema = Schema.Struct({
  kind: Schema.Literal("session"),
  sessionId: Schema.NonEmptyString,
  conversationId: Schema.NonEmptyString,
  toolUseId: Schema.NonEmptyString,
  hop: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  envelope: RunlessSessionMessageEnvelopeSchema,
});

const SessionProducerSchema = Schema.Struct({
  ...RunlessSessionProducerSchema.fields,
  envelope: Schema.Struct({
    ...RunlessSessionMessageEnvelopeSchema.fields,
    sameWorkflowRun: Schema.optionalKey(Schema.Literal(true)),
  }),
});

/** The parent whose launching tool call gave a subagent its assignment. */
const WordlessLaunchProducerSchema = Schema.Struct({
  kind: Schema.Literal("launch"),
  sessionId: Schema.NonEmptyString,
  toolUseId: Schema.NonEmptyString,
  name: Schema.String,
});

/** The launching parent, with the words of the person that it selected. */
const LaunchProducerSchema = Schema.Struct({
  ...WordlessLaunchProducerSchema.fields,
  personWords: Schema.optionalKey(Schema.NonEmptyString),
});

const CurrentProducerSchema = Schema.Union([HumanProducerSchema, SessionProducerSchema, LaunchProducerSchema]);

const namesWorkflowRun = (producer: typeof CurrentProducerSchema.Type): boolean =>
  producer.kind === "session" && producer.envelope.sameWorkflowRun === true;

/** The producer vocabulary of `chat.entries.appended` version 10. A current
 *  writer uses version 11 only for a batch with a message between two agents
 *  of one workflow run, so an earlier build reads every other batch. */
const ProducerV10VocabularySchema = Schema.Union([HumanProducerSchema, RunlessSessionProducerSchema, LaunchProducerSchema]);

/** Every version 10 producer is a current one, so it decodes unchanged. */
const producerV10ToCurrent = SchemaTransformation.transformEffect<typeof CurrentProducerSchema.Type, typeof ProducerV10VocabularySchema.Type>({
  decode: (producer) => Effect.succeed(producer),
  encode: (producer) => namesWorkflowRun(producer)
    ? Effect.fail(new SchemaIssue.Forbidden({ message: "chat.entries.appended version 10 cannot store a message between agents of one workflow run" }))
    : Effect.succeed(producer),
});

const ProducerV10Schema = ProducerV10VocabularySchema.pipe(Schema.decodeTo(CurrentProducerSchema, producerV10ToCurrent));

/** The producer vocabulary of `chat.entries.appended` versions 6 to 9, whose
 *  launch producer holds no words of the person. A current writer uses
 *  version 10 only for a batch with a launch that carries them, so an
 *  earlier build reads every other batch and never drops the words silently. */
const ProducerV9VocabularySchema = Schema.Union([HumanProducerSchema, RunlessSessionProducerSchema, WordlessLaunchProducerSchema]);

/** Every version 9 producer is a current one, so it decodes unchanged. A
 *  launch with the words of the person and a message inside one workflow run
 *  have no version 9 shape, so their encoding is refused. */
const producerV9ToCurrent = SchemaTransformation.transformEffect<typeof CurrentProducerSchema.Type, typeof ProducerV9VocabularySchema.Type>({
  decode: (producer) => Effect.succeed(producer),
  encode: (producer) => namesWorkflowRun(producer) || (producer.kind === "launch" && producer.personWords !== undefined)
    ? Effect.fail(new SchemaIssue.Forbidden({ message: "chat.entries.appended version 9 cannot store the person's words of a launch or a message between agents of one workflow run" }))
    : Effect.succeed(producer),
});

const ProducerV9Schema = ProducerV9VocabularySchema.pipe(Schema.decodeTo(CurrentProducerSchema, producerV9ToCurrent));

/** The producer vocabulary of `chat.entries.appended` versions 3 and 5, which
 *  has no launch producer. A current writer uses version 3 for a batch with
 *  neither a session nor a launch producer, and version 5 for one with a
 *  session producer and no launch producer, so an earlier build reads both. */
const ProducerV5VocabularySchema = Schema.Union([HumanProducerSchema, RunlessSessionProducerSchema]);

/** Every version 5 producer is a current one, so it decodes unchanged. No
 *  writer encodes into an earlier version, and a launch producer and a message
 *  inside one workflow run have no version 5 shape, so their encoding is
 *  refused. */
const producerV5ToCurrent = SchemaTransformation.transformEffect<typeof CurrentProducerSchema.Type, typeof ProducerV5VocabularySchema.Type>({
  decode: (producer) => Effect.succeed(producer),
  encode: (producer) => producer.kind === "launch" || namesWorkflowRun(producer)
    ? Effect.fail(new SchemaIssue.Forbidden({ message: "chat.entries.appended version 5 cannot store a launch producer or a message between agents of one workflow run" }))
    : Effect.succeed(producer),
});

const ProducerV5Schema = ProducerV5VocabularySchema.pipe(Schema.decodeTo(CurrentProducerSchema, producerV5ToCurrent));

const SystemAgentMessageSchema = Schema.Struct({
  kind: Schema.Literal("system"),
  content: Schema.String,
});

const ReferenceSystemAgentMessageSchema = Schema.Struct({
  kind: Schema.Literal("system"),
  content: Schema.String,
  /** The manifest of every skill write that a learning review notice reports.
   *  `content` stays the authority for what the reader is told; the evidence
   *  never enters the model-visible context. */
  mutationEvidence: Schema.optionalKey(MutationEvidenceSchema),
});

/** A recorded decision that substitutes a note for conversation content a
 *  provider refused.
 *  `content` is the one note of the decision: the person reads it in the
 *  transcript and the rebuilt context gives the same text to the model. */
const ContentSubstitutionSystemAgentMessageSchema = Schema.Struct({
  kind: Schema.Literal("system"),
  content: Schema.String,
  // The stored key keeps its earlier name: it is durable user state.
  contentRepair: ContentSubstitutionSchema,
});

const storedToolResultFields = {
  kind: Schema.Literal("toolResult"),
  toolUseId: Schema.String,
  content: Schema.mutable(Schema.Array(LlmToolOutputPartSchema)).check(Schema.isNonEmpty()),
  isError: Schema.optionalKey(Schema.Boolean),
  interrupted: Schema.optionalKey(Schema.Boolean),
  blocked: Schema.optionalKey(Schema.Boolean),
};

/** The fold reads the directory move and private state change from sibling
 *  facts, so every build reads every entries fact in full. */
const ToolResultMessageSchema = Schema.Struct({
  ...storedToolResultFields,
  executionDirectory: Schema.optionalKey(Schema.NonEmptyString),
  toolState: Schema.optionalKey(ToolStateReferenceSchema),
});

/** Stored toolResult message: content parts may be
 *  tool-content reference parts beside the inline parts (tool output dedup).
 *  The conversation fold resolves reference parts back to inline text parts at
 *  its entry parse point, so this shape never leaves the parse seam. */
const StoredToolResultMessageSchema = Schema.Struct({
  ...storedToolResultFields,
  content: Schema.mutable(Schema.Array(Schema.Union([LlmToolOutputPartSchema, ToolContentReferencePartSchema]))).check(Schema.isNonEmpty()),
});

const ImageReferenceToolOutputPartSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  StoredImagePartSchema,
]);

/** A toolResult message whose images are references to their bytes in a
 *  session content tree. It refuses an inline image part. */
const ImageReferenceToolResultMessageSchema = Schema.Struct({
  ...ToolResultMessageSchema.fields,
  content: Schema.mutable(Schema.Array(ImageReferenceToolOutputPartSchema)).check(Schema.isNonEmpty()),
});

/** Stored toolResult message whose images live in the session content tree.
 *  It refuses an inline image part, so a current writer cannot store one. */
const StoredImageToolResultMessageSchema = Schema.Struct({
  ...storedToolResultFields,
  content: Schema.mutable(Schema.Array(Schema.Union([...ImageReferenceToolOutputPartSchema.members, ToolContentReferencePartSchema]))).check(Schema.isNonEmpty()),
});

/** The entry schemas of one producer vocabulary. The current version stores
 *  the producer it reads; earlier versions decode their producer into it.
 *  `AssistantSchema` is the assistant shape of the unstored entry; a stored
 *  entry always has the stored assistant shape. With `images` "stored", a
 *  stored user or toolResult message holds image references, not bytes. */
function entrySchemas<P extends Schema.Codec<typeof CurrentProducerSchema.Type, unknown>, A extends typeof StoredAssistantAgentMessageSchema | typeof AssistantAgentMessageSchema, S extends Schema.Top>(producer: P, AssistantSchema: A, SystemSchema: S, images: "inline" | "stored" = "inline") {
  const userMessageFields = {
    kind: Schema.Literal("user"),
    /** Absent provenance remains unknown; role alone never proves human input. */
    origin: Schema.optionalKey(Schema.Literals(["human", "system"])),
    checkpoint: Schema.optionalKey(Schema.Literal(true)),
    producer: Schema.optionalKey(producer),
    /** Inline step/skill invocation display metadata: the content is the full
     *  expanded prompt (model-visible); transcript projection renders a
     *  divider labeled `label` plus the optional raw `args`
     *  instead of the content. */
    invocation: Schema.optionalKey(Schema.Struct({ label: Schema.String, args: Schema.optionalKey(Schema.String) })),
    review: Schema.optionalKey(ChatReviewSchema),
    submissionIds: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    replyRequired: Schema.optionalKey(Schema.Literal(true)),
    runtimeNotice: Schema.optionalKey(Schema.Literal(true)),
    framing: Schema.optionalKey(Schema.Literals(["claude", "model", "agent-host", "tool-notice", "reminder", "turn-context"])),
  };
  const UserAgentMessageSchema = Schema.Struct({ ...userMessageFields, content: PersistedContentSchema });
  const StoredUserAgentMessageSchema = Schema.Struct({ ...userMessageFields, content: StoredImageContentSchema });

  const PersistedAgentMessageSchema = Schema.Union([
    AssistantSchema,
    UserAgentMessageSchema,
    SystemSchema,
    ToolResultMessageSchema,
  ]);

  const messageEntryFields = {
    ...baseEntryFields,
    kind: Schema.Literal("message"),
    /** When true, the entry is persisted for diagnostic/UI inspection but is
     *  omitted from the model-visible context the next provider request sees.
     *  Used for system-internal messages (errors, diagnostics) that should be
     *  inspectable later without polluting the model's view of history. */
    displayOnly: Schema.optionalKey(Schema.Boolean),
  };

  const MessageEntrySchema = Schema.Struct({
    ...messageEntryFields,
    message: PersistedAgentMessageSchema,
  });

  const storedEntry = (storage: "inline" | "stored") => Schema.Struct({
    ...messageEntryFields,
    message: Schema.Union([
      StoredAssistantAgentMessageSchema,
      storage === "stored" ? StoredUserAgentMessageSchema : UserAgentMessageSchema,
      SystemSchema,
      storage === "stored" ? StoredImageToolResultMessageSchema : StoredToolResultMessageSchema,
    ]),
  });
  /** The message with each user and toolResult image a reference, as a
   *  session command carries it across the project-state boundary. */
  const ImageReferenceAgentMessageSchema = Schema.Union([
    AssistantSchema,
    StoredUserAgentMessageSchema,
    SystemSchema,
    ImageReferenceToolResultMessageSchema,
  ]);
  return { PersistedAgentMessageSchema, ImageReferenceAgentMessageSchema, MessageEntrySchema, StoredMessageEntrySchema: storedEntry(images), storedEntry };
}

const current = entrySchemas(CurrentProducerSchema, AssistantAgentMessageSchema, Schema.Union([ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]));
const v11 = entrySchemas(CurrentProducerSchema, StoredAssistantAgentMessageSchema, Schema.Union([ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]), "stored");
const v10 = entrySchemas(ProducerV10Schema, StoredAssistantAgentMessageSchema, Schema.Union([ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]), "stored");
const v9 = entrySchemas(ProducerV9Schema, StoredAssistantAgentMessageSchema, Schema.Union([ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]), "stored");
const v7 = entrySchemas(ProducerV9Schema, StoredAssistantAgentMessageSchema, ReferenceSystemAgentMessageSchema, "stored");
const v6 = entrySchemas(ProducerV9Schema, StoredAssistantAgentMessageSchema, SystemAgentMessageSchema, "stored");
const v5 = entrySchemas(ProducerV5Schema, StoredAssistantAgentMessageSchema, SystemAgentMessageSchema, "stored");

export const PersistedAgentMessageSchema = current.PersistedAgentMessageSchema;
/** A current message whose user and toolResult images are references to
 *  their bytes in the content tree of the session that sends it. */
export const ImageReferenceAgentMessageSchema = current.ImageReferenceAgentMessageSchema;
export const MessageEntrySchema = current.MessageEntrySchema;

/** A context reset: the model reads nothing from before it. */
export const CompactionEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("compaction"),
  mode: Schema.Literal("reset"),
  sourceLeafId: Schema.NonEmptyString,
  tokensBefore: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tokensAfter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const BranchSummaryEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("branch_summary"),
  fromId: Schema.NonEmptyString,
  summary: Schema.String,
});

export const LeafEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("leaf"),
  targetId: Schema.NullOr(Schema.NonEmptyString),
});

// Fork copies these links because a later message can name one as its parent.
const TopologyEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("session_info"),
});

const otherEntrySchemas = [CompactionEntrySchema, BranchSummaryEntrySchema, LeafEntrySchema, TopologyEntrySchema] as const;

/** The entry that a current writer appends and the fold hands on. */
export const ConversationEntrySchema = Schema.Union([current.MessageEntrySchema, ...otherEntrySchemas]);

/** Every stored entry: the entries of ConversationEntrySchema, except that
 *  toolResult content parts may be tool-content references and the images of
 *  an entry of version 9 or later are references. The fold hydrates this one back to ConversationEntry before
 *  anything downstream sees it. */
const StoredConversationEntrySchema = Schema.Union([current.StoredMessageEntrySchema, v11.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Inline entries for the project-open pass only. Version 8 and correction
 *  version 1 use the vocabulary of version 9 before image extraction.
 *  Compatibility: last written by v0.1.7. */
export function inlineEntrySchema(version: 3 | 5 | 6 | 7 | 8) {
  const source = { 3: v5, 5: v5, 6: v6, 7: v7, 8: v9 }[version];
  return Schema.Union([source.storedEntry("inline"), ...otherEntrySchemas]);
}

/** Version 11 also stores that a message came from an agent of the reader's own workflow run. */
export const StoredConversationEntryV11Schema = Schema.Union([v11.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Version 10 also stores the words of the person that a launch carries. */
export const StoredConversationEntryV10Schema = Schema.Union([v10.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Version 9 stores each image of a user or toolResult message as a
 *  reference to its bytes in the session content tree, and refuses inline
 *  image bytes. */
export const StoredConversationEntryV9Schema = Schema.Union([v9.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Version 8 stores content-substitution decisions. */
export const StoredConversationEntryV8Schema = Schema.Union([v9.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Version 7 retains review evidence as one bounded manifest, never inline patches. */
export const StoredConversationEntryV7Schema = Schema.Union([v7.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Version 6 also stores the launch producer. */
export const StoredConversationEntryV6Schema = Schema.Union([v6.StoredMessageEntrySchema, ...otherEntrySchemas]);

/** Versions 3 and 5 store no launch producer. */
export const StoredConversationEntryV5Schema = Schema.Union([v5.StoredMessageEntrySchema, ...otherEntrySchemas]);

export type StoredConversationEntry = typeof StoredConversationEntrySchema.Type;
