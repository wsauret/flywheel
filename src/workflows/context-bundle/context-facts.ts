import { Schema } from "effect"
import { defineFact, factDescriptors } from "../../infra/substrate/facts/event-registry.js"
import { ArtifactContractSchema } from "../schema/artifact-contracts.js"
import type { WorkflowInputValue } from "../output-contract/compile.js"
import { ChatAttachmentSchema } from "../../infra/substrate/events/chat-input-schema.js"
import { StoredAttachmentSchema, type StoredAttachment } from "../../infra/substrate/stored-images.js"
import type { ChatAttachment } from "../../infra/substrate/events/chat-input.js"

const ContextInputSeededFactSchema = defineFact({
  type: "context.input.seeded",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    workflowDefinitionId: Schema.NonEmptyString,
    userRequest: Schema.String,
  }),
})

// v2: the launch also passed structured input, which the workflow's input
// contract decoded. Version 1 is a launch with the text request only, so a
// launch without input keeps the version 1 bytes, and a version 1 fact
// written before input existed reads as such a launch.
const StructuredContextInputSeededFactSchema = defineFact({
  type: "context.input.seeded",
  version: 2,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    workflowDefinitionId: Schema.NonEmptyString,
    userRequest: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
  }),
})

const InheritedContextInputSeededFactSchema = defineFact({
  type: "context.input.seeded",
  version: 3,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    workflowDefinitionId: Schema.NonEmptyString,
    userRequest: Schema.String,
    input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    inheritedIntent: Schema.NonEmptyString,
  }),
})

// v4: the launch also passed images, which the run keeps as its own copy
// and gives every agent's opening (PI-INTERACTION-193). A launch without
// images keeps the bytes of version 1, 2, or 3. Version 4 holds the bytes
// inline; no current writer records it, and the context fold reads it for
// the life of the run's history, so this replay-only shape has no removal
// date (PI-INTERACTION-022).
const AttachedContextInputSeededFactSchema = defineFact({
  type: "context.input.seeded",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    workflowDefinitionId: Schema.NonEmptyString,
    userRequest: Schema.String,
    input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    inheritedIntent: Schema.optionalKey(Schema.NonEmptyString),
    attachments: Schema.NonEmptyArray(ChatAttachmentSchema),
  }),
})

// v5: the launch images as references to their bytes in the session content
// tree of the workflow, which the launch writes there first.
const StoredAttachedContextInputSeededFactSchema = defineFact({
  type: "context.input.seeded",
  version: 5,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    ...AttachedContextInputSeededFactSchema.fields.payload.fields,
    attachments: Schema.NonEmptyArray(StoredAttachmentSchema),
  }),
})

// v6: the launch also carried the words of the person that the launching chat
// held. A launch without them keeps the bytes of version 1, 2, 3, or 5, so an
// earlier build reads it, and that build refuses version 6 instead of running
// the workflow without the words.
const PersonWordsContextInputSeededFactSchema = defineFact({
  type: "context.input.seeded",
  version: 6,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    ...StoredAttachedContextInputSeededFactSchema.fields.payload.fields,
    attachments: Schema.optionalKey(Schema.NonEmptyArray(StoredAttachmentSchema)),
    personWords: Schema.NonEmptyString,
  }),
})

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NonEmpty = Schema.NonEmptyString

/** One handoff entry of the context: an attempt's handoff, whose `entryId`
 *  is the attempt id, or a join's output, whose `entryId` is
 *  `<list node id>:join` (refer to `joinEntryId`). `definitionId` is the
 *  record that wrote it: the agent record, or the list phase of a join. */
export const HandoffEntrySchema = Schema.Struct({
  entryId: Schema.String,
  agentName: Schema.String,
  definitionId: NonEmpty,
  workflowDefinitionId: NonEmpty,
  /** A stored key of every entry, which addresses no attempt. */
  recipientAttemptId: Schema.Null,
  writes: Schema.mutable(Schema.Array(ArtifactContractSchema)),
  timestamp: Schema.Number,
  handoff: Schema.Record(Schema.String, Schema.Unknown),
})
export type HandoffEntry = typeof HandoffEntrySchema.Type

/** One request addendum: a message that an agent of the workflow read from
 *  its parent session. Every later attempt reads it after the original
 *  request. `key` is the id of the user entry that delivered the message,
 *  so a replayed delivery keeps the same key. `source` is a tagged object so
 *  that a later source kind is an additive change. The message bytes of
 *  attachments are not carried; only their count is recorded. `readBy`
 *  names the attempt that read it. */
export const RequestAddendumSchema = Schema.Struct({
  key: NonEmpty,
  source: Schema.Struct({ kind: Schema.Literal("parent"), name: NonEmpty }),
  text: NonEmpty,
  personWords: Schema.optionalKey(NonEmpty),
  attachmentCount: Schema.optionalKey(PositiveInt),
  readBy: Schema.Struct({
    attemptId: NonEmpty,
    agentName: NonEmpty,
    conversationId: NonEmpty,
  }),
})
export type RequestAddendum = typeof RequestAddendumSchema.Type

/** A parent message as the agent that read it holds it, before the host
 *  commit names the reading attempt: an addendum without `readBy`. */
export type RequestAddendumMessage = Omit<typeof RequestAddendumSchema.Encoded, "readBy">

/** The list-local scope of the handoff that an agent produced inside one item
 *  of a list. It stays visible only to its own item
 *  until the list's join settles. `key` is the item key, the stable
 *  identity that orders promoted records. A record without a scope is
 *  workflow scope. */
const ItemScopeSchema = Schema.TaggedStruct("item", {
  listNodeId: NonEmpty,
  itemNodeId: NonEmpty,
  key: NonEmpty,
})
export type ItemScope = typeof ItemScopeSchema.Type

/** The context view one attempt reads. A workflow-scope recipient with a
 *  frozen bundle reads, of the attempt and join entries that a run records,
 *  only those that its bundle names: the entries of the nodes that complete
 *  before its node can start. It reads every other entry, such as inherited
 *  predecessor evidence, first in recorded order, then its bundle in bundle
 *  order. Without a bundle it reads every workflow-scope entry in recorded
 *  order: the whole-workflow view. An item recipient reads the shared
 *  entries that its list froze at admission, in bundle order, and the
 *  records of its own item. Every recipient reads every live
 *  workflow-scope message and the messages addressed to it. */
export const RecipientScopeSchema = Schema.Union([
  Schema.TaggedStruct("workflow", {
    sharedEntryIds: Schema.optionalKey(Schema.Array(NonEmpty)),
  }),
  Schema.Struct({
    ...ItemScopeSchema.fields,
    sharedEntryIds: Schema.Array(NonEmpty),
    /** The list's join remembers the earlier rounds of its repeat, so the
     *  item reads what they reported (refer to `RegisteredReducer.remembersRounds`). */
    earlierRounds: Schema.optionalKey(Schema.Literal(true)),
  }),
])
export type RecipientScope = typeof RecipientScopeSchema.Type

/** The part of a workflow that a message is for: the whole workflow, which
 *  a message without `targets` names, or what its `targets` name: one item
 *  of a list, with the item scope that an item record carries, or one
 *  agent, by its node and its agent record. */
const AddressSchema = Schema.Union([
  Schema.TaggedStruct("workflow", {}),
  ItemScopeSchema,
  Schema.TaggedStruct("agent", { nodeId: NonEmpty, definitionId: NonEmpty }),
])
export type WorkflowMessageAddress = typeof AddressSchema.Type

/** The addresses of one message, which a recorded fact and a held cell carry. */
export const MessageAddressesSchema = Schema.NonEmptyArray(AddressSchema)

/** The parts of an agent of the workflow tree that an address names: its
 *  node and its item. */
export interface AddressedAgent {
  readonly id: string
  readonly item?: { readonly nodeId: string }
}

/** Whether a message with `addressedTo` is for `agent`: the message is for
 *  the whole workflow, or the agent works on an item that it names, or it
 *  is the agent that it names. */
export function addressReachesAgent(addressedTo: readonly WorkflowMessageAddress[], agent: AddressedAgent): boolean {
  return addressedTo.some((address) => address._tag === "workflow"
    || (address._tag === "item" ? agent.item?.nodeId === address.itemNodeId : agent.id === address.nodeId))
}

/** One message to the workflow, with its address: the whole workflow for a
 *  message without `targets`, from the parent agent or from a person's
 *  composer at the workflow level, or the items or agents that the
 *  parent's `targets` or a person's agent view name. It is recorded from
 *  its address, not from a reading, so it carries no `readBy`: an agent
 *  that has not started reads it when it starts. `key` is the delivery key
 *  of the message, so the running agent that also read it live records
 *  nothing more. */
const AddressedAddendumV4Schema = Schema.Struct({
  key: NonEmpty,
  source: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("parent"), name: NonEmpty }),
    Schema.Struct({ kind: Schema.Literal("person") }),
  ]),
  text: NonEmpty,
  personWords: Schema.optionalKey(NonEmpty),
  /** The number of attachments of a message that a build before attachments in records recorded without their bytes. */
  attachmentCount: Schema.optionalKey(PositiveInt),
  addressedTo: MessageAddressesSchema,
})

/** An addressed message with its attachments, which every agent that its address reaches receives when it starts
 *  (PI-INTERACTION-193). */
export const AddressedAddendumSchema = Schema.Struct({
  ...AddressedAddendumV4Schema.fields,
  attachments: Schema.optionalKey(Schema.NonEmptyArray(ChatAttachmentSchema)),
})
export type AddressedAddendum = typeof AddressedAddendumSchema.Type

/** An addressed message as a commit records it: its attachments are
 *  references to their bytes in the session content tree of the workflow. */
const StoredAddressedAddendumSchema = Schema.Struct({
  ...AddressedAddendumV4Schema.fields,
  attachments: Schema.optionalKey(Schema.NonEmptyArray(StoredAttachmentSchema)),
})
export type StoredAddressedAddendum = typeof StoredAddressedAddendumSchema.Type

// v4: a message that an agent read (`readBy`), or a message to the workflow
// with its address (`addressedTo`), each in the agent lexicon. Each is its
// own kind of record.
const ContextInputAddedV4FactSchema = defineFact({
  type: "step_context.input.added",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Union([RequestAddendumSchema, AddressedAddendumV4Schema]),
})

// v6: the attachments of an addressed message as references to their bytes
// in the session content tree of the workflow, which its held cell staged.
const StoredAttachedContextInputAddedFactSchema = defineFact({
  type: "step_context.input.added",
  version: 6,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ ...AddressedAddendumV4Schema.fields, attachments: Schema.NonEmptyArray(StoredAttachmentSchema) }),
})

// The handoff entry of an attempt. The artifact index is derived by the
// context projection and is not a second fact stream. An entry of an item attempt
// carries its item scope; an entry without one is workflow scope.
const ContextAccumulatedFactSchema = defineFact({
  type: "context.accumulated",
  version: 6,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ entry: HandoffEntrySchema, scope: Schema.optionalKey(ItemScopeSchema) }),
})

export const WorkflowContextFactSchemas = [
  ContextInputSeededFactSchema,
  StructuredContextInputSeededFactSchema,
  InheritedContextInputSeededFactSchema,
  AttachedContextInputSeededFactSchema,
  StoredAttachedContextInputSeededFactSchema,
  PersonWordsContextInputSeededFactSchema,
  ContextAccumulatedFactSchema,
  ContextInputAddedV4FactSchema,
  StoredAttachedContextInputAddedFactSchema,
] as const

/** The type of every workflow context fact. The projection and recovery read
 *  this one list, so a new context fact reaches both. */
export const WORKFLOW_CONTEXT_FACT_TYPES: readonly string[] = factDescriptors(WorkflowContextFactSchemas).map(({ type }) => type)

const WorkflowContextFactSchema = Schema.Union(WorkflowContextFactSchemas)
/** A workflow context fact as it is stored, at any version. */
export type WorkflowContextFact = typeof WorkflowContextFactSchema.Type

/** The lowest seed version that holds what a launch carries, so an earlier build reads every seed that it can. */
function seedVersion(carried: { readonly input?: unknown; readonly inheritedIntent?: unknown; readonly attachments?: unknown; readonly personWords?: unknown }): 1 | 2 | 3 | 5 | 6 {
  if (carried.personWords !== undefined) return 6
  if (carried.attachments !== undefined) return 5
  if (carried.inheritedIntent !== undefined) return 3
  return carried.input === undefined ? 1 : 2
}

/** Retains the launch request, approved checkpoint snapshot, launch images, and the person's words once for all agents.
 * The images are references whose trees the caller staged in the workflow's session. */
export function buildContextInputSeededFact(
  workflowDefinitionId: string,
  userRequest: string,
  input: WorkflowInputValue | null = null,
  inheritedIntent?: string,
  attachments: readonly StoredAttachment[] = [],
  personWords?: string,
): Extract<WorkflowContextFact, { type: "context.input.seeded" }> {
  const payload = {
    workflowDefinitionId,
    userRequest,
    ...(input === null ? {} : { input }),
    ...(inheritedIntent === undefined ? {} : { inheritedIntent }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(personWords === undefined ? {} : { personWords }),
  }
  const fact = parseWorkflowContextFact({ type: "context.input.seeded", version: seedVersion(payload), actor: "flywheel", payload })
  if (fact.type !== "context.input.seeded") throw new Error("Context input fact parser returned the wrong type")
  return fact
}

type ContextInputAddedFact = Extract<WorkflowContextFact, { type: "step_context.input.added" }>
type ContextAccumulatedFact = Extract<WorkflowContextFact, { type: "context.accumulated" }>

/** The fact of one message that an agent read, or of one addressed
 *  message, at version 6 when the message carries attachments, whose trees
 *  its held cell staged in the workflow's session. */
export function buildContextInputAddedFact(addendum: typeof RequestAddendumSchema.Encoded | typeof AddressedAddendumV4Schema.Encoded): Extract<ContextInputAddedFact, { version: 4 }>
export function buildContextInputAddedFact(addendum: typeof RequestAddendumSchema.Encoded | typeof StoredAddressedAddendumSchema.Encoded): Extract<ContextInputAddedFact, { version: 4 | 6 }>
export function buildContextInputAddedFact(addendum: typeof RequestAddendumSchema.Encoded | typeof StoredAddressedAddendumSchema.Encoded): Extract<ContextInputAddedFact, { version: 4 | 6 }> {
  const fact = parseWorkflowContextFact({ type: "step_context.input.added", version: "attachments" in addendum && addendum.attachments !== undefined ? 6 : 4, actor: "flywheel", payload: addendum })
  if (fact.type !== "step_context.input.added" || (fact.version !== 4 && fact.version !== 6)) throw new Error("Context input fact parser returned the wrong type")
  return fact
}

/** The fact of one handoff entry, with the item scope of an entry of an
 *  item attempt. */
export function buildContextAccumulatedFact(entry: HandoffEntry, scope: ItemScope | null = null): Extract<ContextAccumulatedFact, { version: 6 }> {
  const fact = parseWorkflowContextFact({ type: "context.accumulated", version: 6, actor: "flywheel", payload: scope === null ? { entry } : { entry, scope } })
  if (fact.type !== "context.accumulated" || fact.version !== 6) throw new Error("Context entry fact parser returned the wrong type")
  return fact
}

/** One stored request addendum: a message that an agent read, or a message
 *  with its address. */
export type AddendumRecord =
  | { readonly kind: "read"; readonly addendum: RequestAddendum }
  | { readonly kind: "addressed"; readonly addendum: AddressedAddendum }

/** The inline attachments of stored ones, which the reader resolves from
 *  the session content tree. */
export type HydrateAttachments = (stored: readonly [StoredAttachment, ...StoredAttachment[]]) => readonly [ChatAttachment, ...ChatAttachment[]]

export function addendumRecord(fact: ContextInputAddedFact, hydrate: HydrateAttachments): AddendumRecord {
  if (fact.version === 6) return { kind: "addressed", addendum: { ...fact.payload, attachments: hydrate(fact.payload.attachments) } }
  return "readBy" in fact.payload ? { kind: "read", addendum: fact.payload } : { kind: "addressed", addendum: fact.payload }
}

/** Strictly decode a stored workflow context fact at its stored version. */
export function parseWorkflowContextFact(value: unknown): WorkflowContextFact {
  return Schema.decodeUnknownSync(WorkflowContextFactSchema, { onExcessProperty: "error" })(value)
}
