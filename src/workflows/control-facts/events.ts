import { Schema } from "effect";
import { BudgetLimitKindSchema, CommittedWorkflowControlSchema } from "./committed-control.js";
import { HandoffIssueSchema } from "./graph-types.js";
import { TurnBudgetSchema } from "../../infra/definitions/turn-budget.js";
import { UnlandedWorkSchema } from "../../infra/substrate/file-mutations/unlanded-work.js";

const IdSchema = Schema.NonEmptyString;
const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// The failure fields of encodings 14 and earlier, which predate the budget-end
// mark. Replay proves the recorded bytes, so this reader stays
// (ARCH-SUBSTRATE-051).
const AttemptFailureV14Fields = {
  attemptId: IdSchema,
  reason: Schema.NonEmptyString,
  conversationId: Schema.NullOr(IdSchema),
  toolUses: Schema.optionalKey(NonNegativeIntSchema),
};
const AttemptFailureV15Fields = {
  ...AttemptFailureV14Fields,
  /** The agent's run ended at its turn budget before the attempt failed,
   *  so an explicit Resume runs it again with no budget (PI-AGENT-019). */
  budgetEnded: Schema.optionalKey(Schema.Literal(true)),
};

const AttemptFailureFields = {
  ...AttemptFailureV15Fields,
  /** The provider's own text, which `reason` does not hold. Absent when the
   *  failure has none, and in every failure recorded before 2026-12-26, whose
   *  `reason` holds it. */
  providerDetail: Schema.optionalKey(Schema.String),
  /** The agent's file changes that did not land (ARCH-SESSIONS-059). */
  unlanded: Schema.optionalKey(UnlandedWorkSchema),
};

const attemptFailureSchema = <Fields extends typeof AttemptFailureV14Fields>(fields: Fields) => Schema.Union([
  Schema.Struct({
    ...fields,
    kind: Schema.Union([
      Schema.Literal("handoff"),
      Schema.Literal("transient"),
      Schema.Literal("context_overflow"),
      Schema.Literal("fatal"),
    ]),
  }),
  Schema.Struct({
    ...fields,
    kind: Schema.Literal("invalid_handoff"),
    content: Schema.Record(Schema.String, Schema.Unknown),
    issues: Schema.Array(HandoffIssueSchema),
  }),
  Schema.Struct({
    ...fields,
    kind: Schema.Literal("missing_handoff"),
  }),
]);
const AttemptFailureV14Schema = attemptFailureSchema(AttemptFailureV14Fields);
const AttemptFailureV15Schema = attemptFailureSchema(AttemptFailureV15Fields);
const AttemptFailureSchema = Schema.Union([
  ...attemptFailureSchema(AttemptFailureFields).members,
  Schema.Struct({ ...AttemptFailureFields, kind: Schema.Literal("work_not_landed"), unlanded: UnlandedWorkSchema }),
]);

// The reassessment vocabulary. Each change edits the remaining items of a
// repeat over items, by item id, in order.
const ItemChangeFields = { repeatNodeId: IdSchema, reason: Schema.NonEmptyString };
export const ReassessmentChangeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("drop_item"), ...ItemChangeFields, itemId: IdSchema }),
  Schema.Struct({ kind: Schema.Literal("replace_item"), ...ItemChangeFields, itemId: IdSchema, item: Schema.Json }),
  Schema.Struct({ kind: Schema.Literal("insert_item"), ...ItemChangeFields, afterItemId: IdSchema, item: Schema.Json }),
]);

const ReassessmentProposalSchema = Schema.Struct({
  proposalId: IdSchema,
  ownerNodeId: IdSchema,
  reason: Schema.NonEmptyString,
  changes: Schema.NonEmptyArray(ReassessmentChangeSchema),
});

// The outcome of encoding 13, which predates delivered handoffs.
const AttemptOutcomeV13Schema = Schema.Struct({
  attemptId: IdSchema,
  conversationId: Schema.NullOr(IdSchema),
  handoff: Schema.Record(Schema.String, Schema.Unknown),
  reassessment: Schema.NullOr(ReassessmentProposalSchema),
  toolUses: Schema.optionalKey(NonNegativeIntSchema),
});

const AttemptOutcomeSchema = Schema.Struct({
  attemptId: IdSchema,
  conversationId: Schema.NullOr(IdSchema),
  handoff: Schema.Record(Schema.String, Schema.Unknown),
  reassessment: Schema.NullOr(ReassessmentProposalSchema),
  /** The problems that remain in a handoff that the runtime delivered after
   *  the agent's handoff correction ran out. Absent for a handoff that its
   *  contract accepted, and in every outcome recorded before 2026-11-11. */
  issues: Schema.optionalKey(Schema.Array(HandoffIssueSchema)),
  toolUses: Schema.optionalKey(NonNegativeIntSchema),
});

// The start of encodings 14 and earlier, which recorded no turn budget. Replay
// proves the recorded bytes, so this reader stays (ARCH-SUBSTRATE-051).
const AttemptStartedV14Schema = Schema.Struct({
  type: Schema.Literal("ATTEMPT_STARTED"),
  attemptId: IdSchema,
  conversationId: IdSchema,
});
/** The start of an attempt. `turnBudget` is the effective budget that the
 *  host resolved for it from its record's `max_llm_calls` and its persona.
 *  Control keeps the attempt's own budget when it has one, such as the
 *  budget that a Resume gave it, and otherwise records this one, so that a
 *  recovered attempt runs with the budget that it started with
 *  (ARCH-RUNTIME-003). Absent, the attempt runs with no budget. */
const AttemptStartedSchema = Schema.Struct({
  ...AttemptStartedV14Schema.fields,
  turnBudget: Schema.optionalKey(TurnBudgetSchema),
});

// The pause of encodings 14 and earlier, which named no budget pause. Replay
// proves the recorded bytes, so this reader stays (ARCH-SUBSTRATE-051).
const PauseEventV14Schema = Schema.Struct({
  type: Schema.Literal("PAUSE"),
  reason: Schema.NonEmptyString,
});
/** A pause before the next attempt. `budget` marks a pause because the run
 *  spent its workflow budget, which an explicit Resume lifts
 *  (PI-AGENT-041). */
const PauseEventSchema = Schema.Struct({
  ...PauseEventV14Schema.fields,
  budget: Schema.optionalKey(Schema.Literal(true)),
});

/** The arms before RECOVER, with the start, outcome, failure, and pause
 *  shapes of their encoding. */
const proposalEventArmsBeforeRecover = <Started extends Schema.Top, Outcome extends Schema.Top, Failure extends Schema.Top, Pause extends Schema.Top>(started: Started, outcome: Outcome, failure: Failure, pause: Pause) => [
  Schema.Struct({ type: Schema.Literal("START") }),
  Schema.Struct({ type: Schema.Literal("ADVANCE") }),
  started,
  Schema.Struct({
    type: Schema.Literal("ATTEMPT_SUCCEEDED"),
    outcome,
  }),
  Schema.Struct({
    type: Schema.Literal("ATTEMPT_FAILED"),
    failure,
  }),
  pause,
] as const;

const AbortEventSchema = Schema.Struct({
  type: Schema.Literal("ABORT"),
  reason: Schema.NonEmptyString,
});

/** A person's Resume. `readers` holds, for each agent record id, the node
 *  ids of the outputs that its record declares in `reads`, and whether it
 *  writes a transient artifact, which the agent after it reads as its prior
 *  handoff. Both come from the definitions that the run is pinned to, which
 *  control does not hold. The Resume of a failed run reruns each finished
 *  agent that reads the output of an agent that runs again
 *  (`reopenFailedNodes`), and replay reads the same map from the event.
 *  `turnBudget` is the explicit Resume's `max_llm_calls`, the budget of
 *  every attempt that it continues or opens (PI-AGENT-139); absent, the
 *  default applies. `liftBudget` names the limits that are spent when an
 *  explicit Resume continues a budget pause, which no longer pause the run
 *  (PI-AGENT-041). */
// The Resume of encoding 14, which set no budget. Replay proves the recorded
// bytes, so this reader stays (ARCH-SUBSTRATE-051).
const ResumeEventV14Schema = Schema.Struct({
  type: Schema.Literal("RESUME"),
  readers: Schema.Record(IdSchema, Schema.Struct({ reads: Schema.Array(IdSchema), transient: Schema.Boolean })),
});
const ResumeEventSchema = Schema.Struct({
  ...ResumeEventV14Schema.fields,
  turnBudget: Schema.optionalKey(TurnBudgetSchema),
  liftBudget: Schema.optionalKey(Schema.Array(BudgetLimitKindSchema)),
});
/** An explicit Resume's `max_llm_calls` for the agents that it hands back
 *  in a run that still executes: each running attempt that it names runs
 *  on with `turnBudget`, which control records so a recovered attempt keeps
 *  it (PI-AGENT-139, ARCH-RUNTIME-003). Encoding 15 holds it. */
const TurnBudgetSetEventSchema = Schema.Struct({
  type: Schema.Literal("TURN_BUDGET_SET"),
  attemptIds: Schema.NonEmptyArray(IdSchema),
  turnBudget: TurnBudgetSchema,
});
/** The restart of a crashed run. `progressed` names each attempt in flight
 *  whose conversation recorded a served model response since the run last
 *  recovered or the attempt last started, so its restart count starts over. */
const RecoverEventSchema = Schema.Struct({
  type: Schema.Literal("RECOVER"),
  progressed: Schema.Array(IdSchema),
});
const currentProposalEvents = <Failure extends typeof AttemptFailureSchema | typeof AttemptFailureV15Schema>(failure: Failure) => Schema.Union([
  ...proposalEventArmsBeforeRecover(AttemptStartedSchema, AttemptOutcomeSchema, failure, PauseEventSchema),
  ResumeEventSchema,
  RecoverEventSchema,
  AbortEventSchema,
  TurnBudgetSetEventSchema,
]);
export const WorkflowProposalEventSchema = currentProposalEvents(AttemptFailureSchema);

// Proposals of encoding 15 predate work that did not land, which only a
// failure states. Replay proves the recorded bytes, so this reader stays
// (ARCH-SUBSTRATE-051).
export const WorkflowProposalEventV15Schema = currentProposalEvents(AttemptFailureV15Schema);

// Proposals of encoding 14 predate turn budgets: their starts, failures, and
// Resumes carry none. Replay proves the recorded bytes, so this reader stays
// (ARCH-SUBSTRATE-051).
export const WorkflowProposalEventV14Schema = Schema.Union([
  ...proposalEventArmsBeforeRecover(AttemptStartedV14Schema, AttemptOutcomeSchema, AttemptFailureV14Schema, PauseEventV14Schema),
  ResumeEventV14Schema,
  RecoverEventSchema,
  AbortEventSchema,
]);

// Proposals of encoding 13 hold the current event with two exceptions: a RESUME
// that carries no reader map and a RECOVER that names no progressed attempt
// (refer to `normalizeProposalEventV13`). v0.1.0 and v0.1.1 wrote it, and no
// migration rewrites it, because strict replay proves the recorded bytes.
export const WorkflowProposalEventV13Schema = Schema.Union([
  ...proposalEventArmsBeforeRecover(AttemptStartedV14Schema, AttemptOutcomeV13Schema, AttemptFailureV14Schema, PauseEventV14Schema),
  Schema.Struct({ type: Schema.Literal("RESUME") }),
  Schema.Struct({ type: Schema.Literal("RECOVER") }),
  AbortEventSchema,
]);

const WorkflowEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("INITIALIZE"),
    control: CommittedWorkflowControlSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("COMMIT_SUCCEEDED"),
    proposalId: IdSchema,
    aggregateSeq: NonNegativeIntSchema,
  }),
  WorkflowProposalEventSchema,
]);

export type ReassessmentChange = typeof ReassessmentChangeSchema.Type;
export type AttemptOutcome = typeof AttemptOutcomeSchema.Type;
export type AttemptFailure = typeof AttemptFailureSchema.Type;
export type ReassessmentProposal = typeof ReassessmentProposalSchema.Type;
export type WorkflowProposalEvent = typeof WorkflowProposalEventSchema.Type;
export type WorkflowEvent = typeof WorkflowEventSchema.Type;

/** The `workflow.control.committed` version whose semantics a proposal
 *  carries. Strict replay re-derives a stored proposal at its recorded
 *  version. Version 16 records the file changes of a failed attempt that did
 *  not land. Version 15 records budgets: the effective turn budget of each
 *  started attempt, the turn budget of a Resume, the budget-end mark of a
 *  failure, the budget pause and its lift, and the budget that a Resume
 *  gives the agents it hands back in a run that executes. Version 14 names
 *  the progressed attempts of a RECOVER and continues an agent whose
 *  conversation overflowed after tool calls. */
export type WorkflowProposalEncoding = 13 | 14 | 15 | 16;
export const CURRENT_PROPOSAL_ENCODING = 16;

/** The current event of a decoded event of encoding 13. No version before 14
 *  reruns a reader or resets a restart count, so an empty reader map and an
 *  empty list of progressed attempts state its exact meaning. */
export function normalizeProposalEventV13(event: typeof WorkflowProposalEventV13Schema.Type): WorkflowProposalEvent {
  switch (event.type) {
    case "RESUME": return { type: "RESUME", readers: {} };
    case "RECOVER": return { type: "RECOVER", progressed: [] };
    default: return event;
  }
}

/** The stored event of a proposal at `encoding`, the inverse of
 *  {@link normalizeProposalEventV13} for encoding 13. The fact of that
 *  version decodes it strictly, so an event that the version cannot hold
 *  fails there. */
export function encodeProposalEvent(event: WorkflowProposalEvent, encoding: WorkflowProposalEncoding): WorkflowProposalEvent | typeof WorkflowProposalEventV13Schema.Type {
  if (encoding !== 13) return event;
  switch (event.type) {
    case "RESUME": return { type: "RESUME" };
    case "RECOVER": return { type: "RECOVER" };
    default: return event;
  }
}
