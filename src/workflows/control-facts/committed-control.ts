import { Schema } from "effect";
import { DurableFollowUpInputSchema } from "../../infra/substrate/events/chat-input-schema.js";
import { DefinitionIdentitySchema } from "./definition-identity.js";
import { AttemptSchema, AttemptV12Schema, WorkflowGraphSchema, WorkflowGraphV13Schema } from "./graph-types.js";

const IdSchema = Schema.NonEmptyString;
const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// The guardrails of control version 11 (ARCH-WORKFLOWS-012). `maxAttempts` bounds the
// worst-case attempt count, and `maxInserts` and `insertsUsed` bound what a
// run adds after launch.
const WorkflowGuardrailAccountingSchema = Schema.Struct({
  maxAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** The author's `max_parallel`: how many attempts may run at one time.
   *  A launch writes it only when the author declares it. Without it, every
   *  ready attempt that waits on no other runs at once, which is also what
   *  a root from before the key means. */
  maxParallel: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  maxMutationsPerAttempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  maxInserts: NonNegativeIntSchema,
  insertsUsed: NonNegativeIntSchema,
  attemptMutationsUsed: Schema.Array(Schema.Struct({
    attemptId: IdSchema,
    used: NonNegativeIntSchema,
  })),
});

const WorkflowControlStatusSchema = Schema.Union([
  Schema.Literal("ready"),
  Schema.Literal("executing"),
  Schema.Literal("paused"),
  // Replay only: a recorded follow-up run (refer to `replayFollowUpRun`).
  Schema.Literal("follow_up"),
  Schema.Literal("completed"),
  Schema.Literal("failed"),
]);

export const IdentifiedFollowUpIdentitySchema = Schema.Struct({
  kind: Schema.Literal("identified"),
  inputID: IdSchema,
});
export const FollowUpIdentitySchema = Schema.Union([
  IdentifiedFollowUpIdentitySchema,
  Schema.Struct({ kind: Schema.Literal("historical") }),
]);
export type FollowUpIdentity = typeof FollowUpIdentitySchema.Type;

export const FollowUpTransferPayloadSchema = Schema.Struct({
  source: Schema.Struct({
    conversationId: IdSchema,
    requestSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    identity: FollowUpIdentitySchema,
  }),
  destination: Schema.Struct({
    parentSessionId: IdSchema,
    parentConversationId: IdSchema,
    inputEntryId: IdSchema,
    turnEndEntryId: IdSchema,
  }),
  queuedMappings: Schema.Array(Schema.Struct({
    sourceKey: IdSchema,
    destinationEntryId: IdSchema,
  })),
});

const FollowUpControlSchema = Schema.Struct({
  conversationId: IdSchema,
  requestSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  identity: FollowUpIdentitySchema,
  pendingInput: Schema.NullOr(DurableFollowUpInputSchema),
});

/** The kinds of workflow budget limit (PI-AGENT-041). */
export const BudgetLimitKindSchema = Schema.Literals(["invocations", "tokens", "cost", "wall_clock"]);
export type BudgetLimitKind = typeof BudgetLimitKindSchema.Type;

// Remove after 2027-05-29. Version 12 predates turn budgets: its attempts
// carry no turn budget and no budget-end mark, and it holds no budget pause.
export const WorkflowControlV12Schema = Schema.Struct({
  definitionIdentity: DefinitionIdentitySchema,
  workflowName: IdSchema,
  graph: WorkflowGraphV13Schema,
  attempts: Schema.Array(AttemptV12Schema),
  frontier: Schema.Array(IdSchema),
  guardrails: WorkflowGuardrailAccountingSchema,
  status: WorkflowControlStatusSchema,
  followUp: Schema.NullOr(FollowUpControlSchema),
  aggregateSeq: NonNegativeIntSchema,
});

// Remove after 2027-06-02. Version 13 predates the `quote` field type in
// the output contracts that its joins pin, and join seeds.
export const WorkflowControlV13Schema = Schema.Struct({
  ...WorkflowControlV12Schema.fields,
  attempts: Schema.Array(AttemptSchema),
  /** The run is paused because it spent its workflow budget. Only the
   *  next Resume clears it, and an explicit one lifts the spent limits. */
  budgetPaused: Schema.optionalKey(Schema.Literal(true)),
  /** The limits that no longer pause this run, because an explicit Resume
   *  continued it from a budget pause after they were spent (PI-AGENT-041). */
  liftedBudgetLimits: Schema.optionalKey(Schema.Array(BudgetLimitKindSchema)),
});

export const CommittedWorkflowControlSchema = Schema.Struct({
  ...WorkflowControlV13Schema.fields,
  graph: WorkflowGraphSchema,
});

export type CommittedWorkflowControl = typeof CommittedWorkflowControlSchema.Type;

// Remove after 2027-10-17. Version 11 predates continuation attempts and
// delivered handoffs; its pinned contract must not admit the new provenance
// carried by version 12 or the issues of a delivered handoff.
const { handoffIssues: _handoffIssues, ...AttemptV11Fields } = AttemptV12Schema.fields;
export const WorkflowControlV11Schema = Schema.Struct({
  ...WorkflowControlV12Schema.fields,
  attempts: Schema.Array(Schema.Struct({
    ...AttemptV11Fields,
    provenance: Schema.Union([
      Schema.TaggedStruct("authored", {}),
      Schema.TaggedStruct("retry", {}),
      Schema.TaggedStruct("reassessment", {}),
      Schema.TaggedStruct("item", { ordinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
      Schema.TaggedStruct("round", { index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
      Schema.TaggedStruct("followUpV10", {}),
    ]),
  })),
});

export function parseCommittedWorkflowControl(value: unknown): CommittedWorkflowControl {
  return Schema.decodeUnknownSync(CommittedWorkflowControlSchema, { onExcessProperty: "error" })(value);
}
