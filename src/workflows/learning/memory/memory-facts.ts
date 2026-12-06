import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { LearningScopeSchema } from "../../../infra/definitions/learning/learning-scope.js"

// memory.written records one mutation of a bounded memory store through the
// memory tool. `target` is the learning reach (ARCH-LEARNING-005): project memory or
// global memory. The file is the durable artifact; the fact is the audit
// trail: who wrote (origin), what kind of mutation, the content identity of the
// whole store before and after the write, and the entries the write added and
// removed (ARCH-LEARNING-007), so any store state can be traced to the session
// that produced it and every write can be read back as a change. A
// `curation` write is unattended memory maintenance that applies part of the
// automatic curation proposal it names.
const MemoryWriteOriginSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("review"), reviewRunId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("curation"), proposalId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("agent"), sessionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("user") }),
])

/** Identity of one recorded mutation. `recorded` is the only case a writer may
 *  produce: the writer-prepared identity of this one append. The audit journal
 *  carries it with the fact before the bytes are published, so a replay after
 *  a crash recognizes the append the event store already accepted instead of
 *  recording the same write twice. `adopted_v1` is the explicit statement that
 *  a fact predates journalled write identities, so a reader never has to tell
 *  an unrecorded identity from a missing field. */
const MemoryWrittenIdentitySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("recorded"), mutationId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("adopted_v1") }),
])

/** One memory entry as a change records it: its text, with recognized
 *  credentials redacted, and its protection flag. */
const MemoryEntryRecordSchema = Schema.Struct({
  content: Schema.String,
  protected: Schema.Boolean,
})

/** What one write changed. `recorded` holds the content identity the write
 *  replaced (null when the store had no file) and the entries it added and
 *  removed. `unrecorded` is the explicit statement that a write predates
 *  recorded changes, so a reader shows it without entry text. */
const MemoryWrittenChangesSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("recorded"),
    previousContentHash: Schema.NullOr(Schema.String),
    added: Schema.Array(MemoryEntryRecordSchema),
    removed: Schema.Array(MemoryEntryRecordSchema),
  }),
  Schema.Struct({ kind: Schema.Literal("unrecorded") }),
])

const MemoryWrittenFactSchema = defineFact({
  type: "memory.written",
  version: 4,
  actor: Schema.Union([Schema.Literal("agent"), Schema.Literal("user")]),
  payload: Schema.Struct({
    target: LearningScopeSchema,
    action: Schema.Union([Schema.Literal("add"), Schema.Literal("replace"), Schema.Literal("remove"), Schema.Literal("batch")]),
    origin: MemoryWriteOriginSchema,
    identity: MemoryWrittenIdentitySchema,
    /** sha256 of the whole store content after the write. */
    contentHash: Schema.String,
    changes: MemoryWrittenChangesSchema,
  }),
})

/** Where a curated entry should go instead of its store (ARCH-LEARNING-027):
 *  one of the loaded instruction files, named by its section label; a skill
 *  that is not bundled, existing or new; or the other memory store. */
const MemoryCurationDestinationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("instructions"), file: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("skill"), skillId: Schema.String, existing: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("memory"), target: LearningScopeSchema }),
])

/** One entry a proposal names: its text as a person reads it, with
 *  recognized credentials redacted, and the sha256 of its exact text, which
 *  selects the entry when a chosen operation is applied. */
const MemoryCuratedEntrySchema = Schema.Struct({
  content: Schema.String,
  sha256: Schema.String,
})

/** What a reason claims about an authority. A claim always quotes one
 *  complete line of the instructions or one skill trigger. */
const MemoryCurationClaimSchema = Schema.Struct({
  kind: Schema.Union([Schema.Literal("duplicate"), Schema.Literal("contradiction")]),
  quote: Schema.String,
})

/** One proposed operation, with every entry it touches. A merge replaces its
 *  first entry and removes the others. A flag names a protected entry and
 *  changes nothing. */
const MemoryCurationOperationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("rewrite"), target: LearningScopeSchema, entry: MemoryCuratedEntrySchema, content: Schema.String, reason: Schema.String, claim: Schema.optionalKey(MemoryCurationClaimSchema) }),
  Schema.Struct({ kind: Schema.Literal("merge"), target: LearningScopeSchema, entries: Schema.Array(MemoryCuratedEntrySchema), content: Schema.String, reason: Schema.String, claim: Schema.optionalKey(MemoryCurationClaimSchema) }),
  Schema.Struct({ kind: Schema.Literal("move"), target: LearningScopeSchema, entry: MemoryCuratedEntrySchema, destination: MemoryCurationDestinationSchema, reason: Schema.String, claim: Schema.optionalKey(MemoryCurationClaimSchema) }),
  Schema.Struct({ kind: Schema.Literal("delete"), target: LearningScopeSchema, entry: MemoryCuratedEntrySchema, reason: Schema.String, claim: Schema.optionalKey(MemoryCurationClaimSchema) }),
  Schema.Struct({ kind: Schema.Literal("flag"), target: LearningScopeSchema, entry: MemoryCuratedEntrySchema, reason: Schema.String, claim: Schema.optionalKey(MemoryCurationClaimSchema) }),
])

/** Why an automatic curation started, per store. */
const MemoryCurationReasonSchema = Schema.Struct({
  target: LearningScopeSchema,
  reason: Schema.Union([Schema.Literal("fill"), Schema.Literal("writes"), Schema.Literal("instructions")]),
})

// memory.curation.proposed records one isolated curation of both memory
// stores (ARCH-LEARNING-027). It is bound to the content identity of each
// store and of the loaded instruction text, writes nothing else, and is the
// only curation marker (ARCH-LEARNING-028): a store whose input identity
// equals the latest proposal's is not curated again. A decoder refusal is
// recorded too, so the same inputs never cost a second request.
const MemoryCurationProposedFactSchema = defineFact({
  type: "memory.curation.proposed",
  version: 1,
  actor: Schema.Literal("agent"),
  payload: Schema.Struct({
    proposalId: Schema.String,
    /** The chat that asked for or triggered the curation; null for the command line. */
    sessionId: Schema.NullOr(Schema.String),
    trigger: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("requested") }),
      Schema.Struct({ kind: Schema.Literal("automatic"), reasons: Schema.Array(MemoryCurationReasonSchema) }),
    ]),
    model: Schema.String,
    inputs: Schema.Struct({
      /** sha256 of each store file as the memory snapshot states it; a store
       *  with no file has the identity of empty content. */
      project: Schema.String,
      global: Schema.String,
      /** sha256 of the complete loaded instruction text, and of the
       *  user-global instruction file alone. */
      instructions: Schema.String,
      globalInstructions: Schema.String,
    }),
    result: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("proposed"), operations: Schema.Array(MemoryCurationOperationSchema) }),
      Schema.Struct({ kind: Schema.Literal("refused"), reason: Schema.String }),
    ]),
  }),
})

export const MemoryFactSchemas = [MemoryWrittenFactSchema, MemoryCurationProposedFactSchema] as const

export type MemoryWrittenFact = typeof MemoryWrittenFactSchema.Type
export type MemoryEntryRecord = typeof MemoryEntryRecordSchema.Type
export type MemoryCurationProposedFact = typeof MemoryCurationProposedFactSchema.Type
export type MemoryCurationOperation = typeof MemoryCurationOperationSchema.Type
export type MemoryCurationDestination = typeof MemoryCurationDestinationSchema.Type
export type MemoryCuratedEntry = typeof MemoryCuratedEntrySchema.Type
export type MemoryCurationClaim = typeof MemoryCurationClaimSchema.Type
export type MemoryCurationReason = typeof MemoryCurationReasonSchema.Type
