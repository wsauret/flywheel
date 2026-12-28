import { Schema } from "effect";
import { DefinitionIdentitySchema } from "./definition-identity.js";
import { AttemptSchema, AttemptV12Schema, WorkflowGraphSchema, WorkflowGraphV13Schema, WorkflowGraphV14Schema } from "./graph-types.js";

const IdSchema = Schema.NonEmptyString;
const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// The guardrails of control (ARCH-WORKFLOWS-012). `maxAttempts` bounds the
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
  Schema.Literal("completed"),
  Schema.Literal("failed"),
]);

/** The kinds of workflow budget limit (PI-AGENT-041). */
export const BudgetLimitKindSchema = Schema.Literals(["invocations", "tokens", "cost", "wall_clock"]);
export type BudgetLimitKind = typeof BudgetLimitKindSchema.Type;

// Version 12 predates turn budgets: its attempts carry no turn budget and no
// budget-end mark, and it holds no budget pause. Replay proves the recorded bytes,
// so this reader stays (ARCH-SUBSTRATE-051).
export const WorkflowControlV12Schema = Schema.Struct({
  definitionIdentity: DefinitionIdentitySchema,
  workflowName: IdSchema,
  graph: WorkflowGraphV13Schema,
  attempts: Schema.Array(AttemptV12Schema),
  frontier: Schema.Array(IdSchema),
  guardrails: WorkflowGuardrailAccountingSchema,
  status: WorkflowControlStatusSchema,
  // Stored key of a retired run state. Every root since version 12 holds null.
  followUp: Schema.Null,
  aggregateSeq: NonNegativeIntSchema,
});

// Version 13 predates the `quote` field type in the output contracts that its
// joins pin, and join seeds. Replay proves the recorded bytes, so this
// reader stays (ARCH-SUBSTRATE-051).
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

// Version 14 predates lists that switch sources after round one.
export const WorkflowControlV14Schema = Schema.Struct({
  ...WorkflowControlV13Schema.fields,
  graph: WorkflowGraphV14Schema,
});

// Version 15 predates section headings. Replay keeps its strict root reader.
export const WorkflowControlV15Schema = Schema.Struct({
  ...WorkflowControlV14Schema.fields,
  graph: WorkflowGraphSchema,
});

export const CommittedWorkflowControlSchema = Schema.Struct({
  ...WorkflowControlV15Schema.fields,
  /** Display metadata by phase id, independent of the execution graph.
   *  Multiple phases of one list can belong to different sections. */
  phaseSections: Schema.optionalKey(Schema.Record(IdSchema, IdSchema)),
});

export type CommittedWorkflowControl = typeof CommittedWorkflowControlSchema.Type;

export function parseCommittedWorkflowControl(value: unknown): CommittedWorkflowControl {
  return Schema.decodeUnknownSync(CommittedWorkflowControlSchema, { onExcessProperty: "error" })(value);
}
