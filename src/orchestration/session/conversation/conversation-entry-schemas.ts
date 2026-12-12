import { ReferenceReviewNoticeFields, ReviewNoticeMutationSchema } from "../../../infra/substrate/events/review-notice.js";
import { Effect, Schema, SchemaGetter, SchemaIssue, SchemaTransformation } from "effect";
import { LlmToolOutputPartSchema } from "../../../infra/providers/llm/tool-output-part-schema.js";
import { ToolContentReferencePartSchema } from "../../../infra/substrate/runtime-facts/tool-content.js";
import { StoredImagePartSchema } from "../../../infra/substrate/stored-images.js";
import { ToolStateReferenceSchema } from "../../../infra/substrate/session-content-schema.js";
import { AccessProviderIdSchema } from "../../../infra/providers/llm/access/access-provider.js";
import { ContentSubstitutionSchema } from "../../../infra/providers/llm/content-substitution.js";
import { SessionRelationSchema } from "../../../infra/substrate/events/chat-input-schema.js";
import { LLM_APIS, LLM_STOP_REASONS, MODEL_FAMILIES } from "../../../infra/providers/llm/conversation/messages.js";
import { REASONING_EFFORTS } from "../../../infra/providers/llm/models/models.js";

const DateTimeStringSchema = Schema.String.check(
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Expected ISO datetime string"),
);

const baseEntryFields = {
  id: Schema.NonEmptyString,
  parentId: Schema.NullOr(Schema.NonEmptyString),
  timestamp: DateTimeStringSchema,
};

/** A key that an earlier build stored and that no reader uses. Decode accepts
 *  it and drops it, and no writer can set it. Recovered history reads every
 *  stored shape for its whole life, so this has no removal date. */
function droppedKey<S extends Schema.Top>(schema: S) {
  return Schema.optionalKey(schema).pipe(Schema.decodeTo(Schema.optionalKey(Schema.Never), { decode: SchemaGetter.omit(), encode: SchemaGetter.omit() }));
}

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

const reasoningContentFields = {
  type: Schema.Literal("reasoning"),
  id: Schema.String,
  encrypted_content: Schema.String,
  summary: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Struct({ type: Schema.Literal("summary_text"), text: Schema.String })))),
};

/** Builds before 2026-10-06 also stored `rawItem`, the verbatim provider
 *  reasoning item, and replayed it. Replay now builds the item from the
 *  fields above, so decode drops `rawItem` and encode never writes it.
 *  Remove the `rawItem` key after 2027-04-06, when no store holds it. */
const ReasoningContentSchema = Schema.Struct({
  ...reasoningContentFields,
  rawItem: Schema.optionalKey(Schema.String),
}).pipe(Schema.decodeTo(
  Schema.Struct(reasoningContentFields),
  SchemaTransformation.transform({
    decode: ({ rawItem: _rawItem, ...block }) => block,
    encode: (block) => block,
  }),
));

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

const sessionProducerFields = {
  kind: Schema.Literal("session"),
  sessionId: Schema.NonEmptyString,
  conversationId: Schema.NonEmptyString,
  toolUseId: Schema.NonEmptyString,
  hop: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
};

const SessionMessageEnvelopeSchema = Schema.Struct({
  name: Schema.String,
  relation: SessionRelationSchema,
  waits: Schema.Boolean,
  personWords: Schema.optionalKey(Schema.NonEmptyString),
});

/** A message from another session. A message that `message_session` sent
 *  carries its envelope; a message held before the message tool, or recovered
 *  from such a hold, carries none and reads as plain text. */
const SessionProducerSchema = Schema.Struct({
  ...sessionProducerFields,
  envelope: Schema.optionalKey(SessionMessageEnvelopeSchema),
});

/** The parent whose launching tool call gave a subagent its assignment. */
const LaunchProducerSchema = Schema.Struct({
  kind: Schema.Literal("launch"),
  sessionId: Schema.NonEmptyString,
  toolUseId: Schema.NonEmptyString,
  name: Schema.String,
});

const CurrentProducerSchema = Schema.Union([HumanProducerSchema, SessionProducerSchema, LaunchProducerSchema]);

/** The producer vocabulary of `chat.entries.appended` version 5, which has
 *  no launch producer. A build before the launch producer wrote a subagent's
 *  assignment with no producer, which still reads as the person's words. A
 *  current writer still uses version 5 for a batch with a session producer
 *  and no launch producer, so an earlier build reads it. */
const ProducerV5VocabularySchema = Schema.Union([HumanProducerSchema, SessionProducerSchema]);

/** Every version 5 producer is a current one, so it decodes unchanged. No
 *  writer encodes into an earlier version, and a launch producer has no
 *  version 5 shape, so its encoding is refused. */
const producerV5ToCurrent = SchemaTransformation.transformEffect<typeof CurrentProducerSchema.Type, typeof ProducerV5VocabularySchema.Type>({
  decode: (producer) => Effect.succeed(producer),
  encode: (producer) => producer.kind === "launch"
    ? Effect.fail(new SchemaIssue.Forbidden({ message: "chat.entries.appended version 5 cannot store a launch producer" }))
    : Effect.succeed(producer),
});

const ProducerV5Schema = ProducerV5VocabularySchema.pipe(Schema.decodeTo(CurrentProducerSchema, producerV5ToCurrent));

/** `chat.entries.appended` version 4 stored a session producer with no
 *  envelope. It decodes unchanged into the version 5 producer, whose envelope
 *  is absent. Remove this version after 2027-04-03, when no store holds it. */
const ProducerV4Schema = Schema.Union([
  HumanProducerSchema,
  Schema.Struct(sessionProducerFields),
]).pipe(Schema.decodeTo(
  ProducerV5VocabularySchema,
  SchemaTransformation.transform({
    decode: (producer) => producer,
    encode: (producer) => producer.kind === "human"
      ? producer
      : { kind: producer.kind, sessionId: producer.sessionId, conversationId: producer.conversationId, toolUseId: producer.toolUseId, hop: producer.hop },
  }),
)).pipe(Schema.decodeTo(CurrentProducerSchema, producerV5ToCurrent));

/** Before session messages, `chat.entries.appended` versions 1 to 3 named a
 *  parent's message with a `parent-agent` producer. It decodes as the session
 *  producer of that parent with hop 0, so every reader sees one producer
 *  shape. A current writer cannot produce it: version 3 stays current only
 *  for a batch with no session or launch producer, which an earlier build
 *  still reads.
 *  Remove the `parent-agent` branch after 2027-04-03, when no store holds an
 *  entry with that producer. */
const ProducerV3Schema = Schema.Union([
  HumanProducerSchema,
  Schema.Struct({
    kind: Schema.Literal("parent-agent"),
    parentSessionId: Schema.NonEmptyString,
    parentConversationId: Schema.NonEmptyString,
    authorizingToolCallId: Schema.NonEmptyString,
  }),
]).pipe(Schema.decodeTo(
  ProducerV5VocabularySchema,
  SchemaTransformation.transform({
    decode: (producer) => producer.kind === "human"
      ? producer
      : { kind: "session" as const, sessionId: producer.parentSessionId, conversationId: producer.parentConversationId, toolUseId: producer.authorizingToolCallId, hop: 0 },
    encode: (producer) => producer.kind === "human"
      ? producer
      : { kind: "parent-agent" as const, parentSessionId: producer.sessionId, parentConversationId: producer.conversationId, authorizingToolCallId: producer.toolUseId },
  }),
)).pipe(Schema.decodeTo(CurrentProducerSchema, producerV5ToCurrent));

const SystemAgentMessageSchema = Schema.Struct({
  kind: Schema.Literal("system"),
  content: Schema.String,
  /** Structured evidence behind a learning review notice: every skill
   *  write the notice reports, in the order the review fork made them, each
   *  with the canonical artifact of what it changed. `content` stays the
   *  authority for what the reader is told; these records are only the
   *  evidence under it, and never enter the model-visible context. */
  reviewMutations: Schema.optionalKey(Schema.Array(ReviewNoticeMutationSchema)),
});

const ReferenceSystemAgentMessageSchema = Schema.Struct({
  kind: Schema.Literal("system"),
  content: Schema.String,
  ...ReferenceReviewNoticeFields,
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

const CompactionSummaryAgentMessageSchema = Schema.Struct({
  kind: Schema.Literal("compactionSummary"),
  content: Schema.String,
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
    submissionIds: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    replyRequired: Schema.optionalKey(Schema.Literal(true)),
    runtimeNotice: Schema.optionalKey(Schema.Literal(true)),
    // `conversation-tier` is the label that builds before 2026-10-27 wrote on a hosted agent's tier entries and tool
    // notice. The reader converts it (`persistedToConversationMessage`); remove it after 2027-04-27.
    framing: Schema.optionalKey(Schema.Literals(["claude", "model", "agent-host", "tool-notice", "reminder", "turn-context", "conversation-tier"])),
  };
  const UserAgentMessageSchema = Schema.Struct({ ...userMessageFields, content: PersistedContentSchema });
  const StoredUserAgentMessageSchema = images === "stored" ? Schema.Struct({ ...userMessageFields, content: StoredImageContentSchema }) : UserAgentMessageSchema;

  const PersistedAgentMessageSchema = Schema.Union([
    AssistantSchema,
    UserAgentMessageSchema,
    SystemSchema,
    CompactionSummaryAgentMessageSchema,
    ToolResultMessageSchema,
  ]);

  const StoredPersistedAgentMessageSchema = Schema.Union([
    StoredAssistantAgentMessageSchema,
    StoredUserAgentMessageSchema,
    SystemSchema,
    CompactionSummaryAgentMessageSchema,
    images === "stored" ? StoredImageToolResultMessageSchema : StoredToolResultMessageSchema,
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

  /** Earlier builds stored `followUpRequestSequence`, the request-ledger key
   *  of a user turn that followed a finished workflow. No build writes it and
   *  no reader needs it. */
  const historicalMessageEntryFields = {
    ...messageEntryFields,
    followUpRequestSequence: droppedKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  };

  const RecoveredMessageEntrySchema = Schema.Struct({
    ...historicalMessageEntryFields,
    message: PersistedAgentMessageSchema,
  });

  const StoredMessageEntrySchema = Schema.Struct({
    ...historicalMessageEntryFields,
    message: StoredPersistedAgentMessageSchema,
  });
  /** The message with each user and toolResult image a reference, as a
   *  session command carries it across the project-state boundary. */
  const ImageReferenceAgentMessageSchema = Schema.Union([
    AssistantSchema,
    Schema.Struct({ ...userMessageFields, content: StoredImageContentSchema }),
    SystemSchema,
    CompactionSummaryAgentMessageSchema,
    ImageReferenceToolResultMessageSchema,
  ]);
  return { PersistedAgentMessageSchema, ImageReferenceAgentMessageSchema, MessageEntrySchema, RecoveredMessageEntrySchema, StoredMessageEntrySchema };
}

const current = entrySchemas(CurrentProducerSchema, AssistantAgentMessageSchema, Schema.Union([SystemAgentMessageSchema, ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]));
const v9 = entrySchemas(CurrentProducerSchema, StoredAssistantAgentMessageSchema, Schema.Union([ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]), "stored");
const v8 = entrySchemas(CurrentProducerSchema, StoredAssistantAgentMessageSchema, Schema.Union([ReferenceSystemAgentMessageSchema, ContentSubstitutionSystemAgentMessageSchema]));
const v7 = entrySchemas(CurrentProducerSchema, StoredAssistantAgentMessageSchema, ReferenceSystemAgentMessageSchema);
const v6 = entrySchemas(CurrentProducerSchema, StoredAssistantAgentMessageSchema, SystemAgentMessageSchema);
const v5 = entrySchemas(ProducerV5Schema, StoredAssistantAgentMessageSchema, SystemAgentMessageSchema);
const v4 = entrySchemas(ProducerV4Schema, StoredAssistantAgentMessageSchema, SystemAgentMessageSchema);
const v3 = entrySchemas(ProducerV3Schema, StoredAssistantAgentMessageSchema, SystemAgentMessageSchema);

export const PersistedAgentMessageSchema = current.PersistedAgentMessageSchema;
/** A current message whose user and toolResult images are references to
 *  their bytes in the content tree of the session that sends it. */
export const ImageReferenceAgentMessageSchema = current.ImageReferenceAgentMessageSchema;
export const MessageEntrySchema = current.MessageEntrySchema;

const RetainedUserMessageSchema = Schema.Struct({
  kind: Schema.Literal("user"),
  content: Schema.NonEmptyString,
  origin: Schema.optionalKey(Schema.Literal("human")),
  submissionIds: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

const compactionEntryFields = {
  ...baseEntryFields,
  kind: Schema.Literal("compaction"),
  sourceLeafId: Schema.NonEmptyString,
  tokensBefore: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tokensAfter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Earlier builds could store `details` and `fromHook`; no build writes
   *  them and no reader uses them. */
  details: droppedKey(Schema.Unknown),
  fromHook: droppedKey(Schema.Boolean),
};

/** The reset is the compaction that current builds write. The summary
 *  compaction is historical: no build writes it, but recovered history keeps
 *  it, because its summary and retained input are the provider context of its
 *  branch and a fork copies it. */
export const CompactionEntrySchema = Schema.Union([
  Schema.Struct({ ...compactionEntryFields, mode: Schema.Literal("reset") }),
  Schema.Struct({ ...compactionEntryFields, mode: Schema.optionalKey(Schema.Literal("summary")), summary: Schema.String, retainedMessages: Schema.Array(RetainedUserMessageSchema) }),
]);

export const BranchSummaryEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("branch_summary"),
  fromId: Schema.NonEmptyString,
  summary: Schema.String,
  details: droppedKey(Schema.Unknown),
  fromHook: droppedKey(Schema.Boolean),
});

/** A place in the tree with no content: what recovery keeps of a `label` or
 *  `session_info` entry. No build creates either kind, but a later entry can
 *  name one as its parent, so its parentage stays. It keeps the stored
 *  `session_info` kind: a fork that copies recovered history writes this
 *  shape, which every build reads, and decode drops the name that an earlier
 *  build stored. */
const TopologyEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("session_info"),
  name: droppedKey(Schema.UndefinedOr(Schema.String)),
});

/** A `label` entry decodes into a topology entry. Its target and text have no
 *  reader. No writer encodes one. */
const StoredLabelEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("label"),
  targetId: Schema.NonEmptyString,
  label: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
});
const HistoricalLabelEntrySchema = StoredLabelEntrySchema.pipe(Schema.decodeTo(
  Schema.toType(TopologyEntrySchema),
  SchemaTransformation.transformEffect<typeof TopologyEntrySchema.Type, typeof StoredLabelEntrySchema.Type>({
    decode: ({ id, parentId, timestamp }) => Effect.succeed({ id, parentId, timestamp, kind: "session_info" }),
    encode: () => Effect.fail(new SchemaIssue.Forbidden({ message: "no build writes a label entry" })),
  }),
));

export const LeafEntrySchema = Schema.Struct({
  ...baseEntryFields,
  kind: Schema.Literal("leaf"),
  targetId: Schema.NullOr(Schema.NonEmptyString),
});

const otherEntrySchemas = [CompactionEntrySchema, BranchSummaryEntrySchema, TopologyEntrySchema, LeafEntrySchema] as const;

/** Every other entry kind that a stored history holds, including the kinds
 *  that recovery normalizes. */
const storedOtherEntrySchemas = [...otherEntrySchemas, HistoricalLabelEntrySchema] as const;

/** The entry that a current writer appends and the fold hands on. */
export const ConversationEntrySchema = Schema.Union([current.MessageEntrySchema, ...otherEntrySchemas]);

/** Every stored entry: the entries of ConversationEntrySchema, except that
 *  toolResult content parts may be tool-content references and the images of
 *  a version 9 entry are references, plus the historical shapes that decode
 *  into it. The fold hydrates this one back to ConversationEntry before
 *  anything downstream sees it. */
const StoredConversationEntrySchema = Schema.Union([current.StoredMessageEntrySchema, v9.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Version 9 stores each image of a user or toolResult message as a
 *  reference to its bytes in the session content tree, and refuses inline
 *  image bytes. */
export const StoredConversationEntryV9Schema = Schema.Union([v9.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Version 8 also stores content-substitution decisions. Versions 3 to 8
 *  store image bytes inline. No current writer stores an image in them;
 *  the fold reads them for the life of the conversation, because history
 *  stays viewable (PI-INTERACTION-022), so this replay-only shape has no
 *  removal date. */
export const StoredConversationEntryV8Schema = Schema.Union([v8.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Version 7 retains review evidence as one bounded manifest, never inline patches. */
export const StoredConversationEntryV7Schema = Schema.Union([v7.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Inline mutation evidence written before 2026-10-16 is normalized at the family recovery boundary. Remove this conversion after 2027-04-16. */
export const StoredConversationEntryV6Schema = Schema.Union([v6.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Version 5 of the stored entry union: the current shape with no launch
 *  producer. */
export const StoredConversationEntryV5Schema = Schema.Union([v5.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Version 4 of the stored entry union: the version 5 shape whose session
 *  producer carries no envelope. */
export const StoredConversationEntryV4Schema = Schema.Union([v4.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);

/** Version 3 of the stored entry union: the current shape with the earlier
 *  producer vocabulary, decoded into the current one. */
export const StoredConversationEntryV3Schema = Schema.Union([v3.StoredMessageEntrySchema, ...storedOtherEntrySchemas]);
const ConversationEntryV3Schema = Schema.Union([v3.RecoveredMessageEntrySchema, ...storedOtherEntrySchemas]);

export type StoredConversationEntry = typeof StoredConversationEntrySchema.Type;

function hasHistoricalProvenance(entry: StoredConversationEntry): boolean {
  if (entry.kind === "message" && entry.message.kind === "toolResult") return !("toolState" in entry.message);
  if (entry.kind === "message" && entry.message.kind === "user") return entry.message.origin !== "human";
  if (entry.kind === "compaction") return entry.mode !== "reset" && entry.retainedMessages.every((message) => message.origin === undefined);
  return true;
}

/** Versions 1 and 2 predate explicit human provenance, including retained input. */
export const HistoricalConversationEntrySchema = ConversationEntryV3Schema.check(Schema.makeFilter(hasHistoricalProvenance));
export const HistoricalStoredConversationEntrySchema = StoredConversationEntryV3Schema.check(Schema.makeFilter(hasHistoricalProvenance));
