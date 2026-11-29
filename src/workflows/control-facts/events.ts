import { Schema } from "effect";
import {
  BudgetLimitKindSchema,
  CommittedWorkflowControlSchema,
  FollowUpTransferPayloadSchema,
  IdentifiedFollowUpIdentitySchema,
  type FollowUpIdentity,
} from "./committed-control.js";
import { ReassessmentChangeV3Schema, SharedEventArmsV3 } from "./historical-codecs.js";
import { DurableFollowUpInputSchema } from "../../infra/substrate/events/chat-input-schema.js";
import { HandoffIssueSchema } from "./graph-types.js";
import { TurnBudgetSchema } from "../../infra/definitions/turn-budget.js";

const IdSchema = Schema.NonEmptyString;
const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

// Remove after 2027-05-29. The failure fields of encodings 14 and earlier,
// which predate the budget-end mark.
const AttemptFailureV14Fields = {
  attemptId: IdSchema,
  reason: Schema.NonEmptyString,
  conversationId: Schema.NullOr(IdSchema),
  toolUses: Schema.optionalKey(NonNegativeIntSchema),
};
const AttemptFailureFields = {
  ...AttemptFailureV14Fields,
  /** The agent's run ended at its turn budget before the attempt failed,
   *  so an explicit Resume runs it again with no budget (PI-AGENT-019). */
  budgetEnded: Schema.optionalKey(Schema.Literal(true)),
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
const AttemptFailureSchema = attemptFailureSchema(AttemptFailureFields);

// The reassessment vocabulary. A change of control from before phases holds
// graph version 3 shapes in every encoding, so a reassessment that a stored
// workflow recorded and one that a history arm proposes read the same way.
// The item changes edit the remaining items of a repeat over items, by item
// id, in order; only encoding 10 and later hold them.
const ItemChangeFields = { repeatNodeId: IdSchema, reason: Schema.NonEmptyString };
export const ReassessmentChangeSchema = Schema.Union([
  ...ReassessmentChangeV3Schema.members,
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

// Remove after 2027-10-17. The outcome of encodings 10 to 13, which predate
// delivered handoffs.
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

// Dated history, removed after 2027-04-03. A build before blocked retirement
// committed ATTEMPT_BLOCKED when an agent handed off `outcome.state: "blocked"`.
// `handoff` is that canonical evidence, with its own reason and evidence.
// Replay still reads the event so a stored corrective chain resumes through its
// reassess agent. No current writer proposes it: see NewWorkflowProposalEvent.
const AttemptBlockedSchema = Schema.Struct({
  attemptId: IdSchema,
  conversationId: Schema.NullOr(IdSchema),
  handoff: Schema.Record(Schema.String, Schema.Unknown),
});

// Remove after 2027-05-29. The start of encodings 14 and earlier, which
// recorded no turn budget.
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

// Remove after 2027-05-29. The pause of encodings 14 and earlier, which
// named no budget pause.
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
    type: Schema.Literal("ATTEMPT_BLOCKED"),
    blocked: AttemptBlockedSchema,
    // Definition id of the authored continuation eligible to receive this
    // blocker: the unconditional next unit whose definition writes a
    // reassessment handoff. Null when no eligible continuation exists and the
    // workflow has no configured corrective continuation. The pure machine
    // definitions, so the host resolves this from the definitions the run is
    // pinned to and `blockAttempt` verifies it against the authored graph
    // before it routes.
    correctiveDefinitionId: Schema.NullOr(IdSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("ATTEMPT_FAILED"),
    failure,
  }),
  pause,
] as const;

const ProposalEventArmsAfterRecover = [
  Schema.Struct({
    type: Schema.Literal("ABORT"),
    reason: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("REASSESSMENT_PROPOSED"),
    proposal: ReassessmentProposalSchema,
  }),
] as const;

// Replay-only history with no removal date. A build before 2026-10-03 ran a
// person's follow-up request in the workflow conversation, and only
// encodings 13 and earlier hold one: encoding 14 came after the last producer.
// Completed workflows stay viewable (PI-INTERACTION-022), and the adoption
// migration leaves an unprovable follow-up with its bytes, so a recorded
// follow-up run replays for the life of the store (ARCH-WORKFLOWS-032).
const FollowUpRunEventArms = [
  Schema.Struct({
    type: Schema.Literal("FOLLOW_UP_REQUESTED"),
    input: DurableFollowUpInputSchema,
    identity: IdentifiedFollowUpIdentitySchema,
    conversationId: IdSchema,
    requestSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  Schema.Struct({
    type: Schema.Literal("FOLLOW_UP_SUCCEEDED"),
    conversationId: IdSchema,
    requestSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  Schema.Struct({
    type: Schema.Literal("FOLLOW_UP_FAILED"),
    reason: Schema.NonEmptyString,
    conversationId: IdSchema,
    requestSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
] as const;
const FollowUpRunEventSchema = Schema.Union(FollowUpRunEventArms);

const FollowUpTransferEventSchema = Schema.Struct({
  type: Schema.Literal("FOLLOW_UP_TRANSFERRED"),
  ...FollowUpTransferPayloadSchema.fields,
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
// Remove after 2027-05-29. The Resume of encoding 14, which set no budget.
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
export const WorkflowProposalEventSchema = Schema.Union([
  ...proposalEventArmsBeforeRecover(AttemptStartedSchema, AttemptOutcomeSchema, AttemptFailureSchema, PauseEventSchema),
  ResumeEventSchema,
  RecoverEventSchema,
  ...ProposalEventArmsAfterRecover,
  FollowUpTransferEventSchema,
  TurnBudgetSetEventSchema,
]);

// Remove after 2027-05-29. Proposals of encoding 14 predate turn budgets:
// their starts, failures, and Resumes carry none.
export const WorkflowProposalEventV14Schema = Schema.Union([
  ...proposalEventArmsBeforeRecover(AttemptStartedV14Schema, AttemptOutcomeSchema, AttemptFailureV14Schema, PauseEventV14Schema),
  ResumeEventV14Schema,
  RecoverEventSchema,
  ...ProposalEventArmsAfterRecover,
  FollowUpTransferEventSchema,
]);

// Dated history, removed after 2027-10-17, the latest date of the versions
// it serves. Proposals of encodings 10 to 13 hold the current event with two
// exceptions. First, a RESUME that carries no reader map and a RECOVER that
// names no progressed attempt decode as `readers: {}` and `progressed: []`,
// their exact meaning, because no version before 14 reruns a reader
// (`normalizeHistoricalWorkflowEvent`). Second, they also hold the follow-up
// run arms, which the current event does not. Those arms have no removal
// date, so the removal of this union keeps a reader that decodes them.
export const WorkflowProposalEventV13Schema = Schema.Union([
  ...proposalEventArmsBeforeRecover(AttemptStartedV14Schema, AttemptOutcomeV13Schema, AttemptFailureV14Schema, PauseEventV14Schema),
  SharedEventArmsV3[7],
  SharedEventArmsV3[8],
  ProposalEventArmsAfterRecover[0],
  ...FollowUpRunEventArms,
  ProposalEventArmsAfterRecover[1],
  FollowUpTransferEventSchema,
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
/** An event a current writer may propose. An agent that cannot finish messages
 *  its parent instead of stopping, so `ATTEMPT_BLOCKED` is replay history only.
 *  The current encoding holds no follow-up run, so a terminal fact that
 *  proposes one at that encoding fails its strict decode. */
export type NewWorkflowProposalEvent = Exclude<WorkflowProposalEvent, { type: "ATTEMPT_BLOCKED" }>;
export type WorkflowEvent = typeof WorkflowEventSchema.Type;

/** The `workflow.control.committed` version whose semantics a proposal
 *  carries. Strict replay re-derives a stored proposal at its recorded
 *  version. Version 15 records budgets: the effective turn budget of each
 *  started attempt, the turn budget of a Resume, the budget-end mark of a
 *  failure, the budget pause and its lift, and the budget that a Resume
 *  gives the agents it hands back in a run that executes. Version 14 names the progressed attempts of a RECOVER and
 *  continues an agent whose conversation overflowed after tool calls.
 *  Version 12 fails a named phase when an agent failed, also when
 *  it has a join. Version 11 ends a `while` repeat on its check. Version 10
 *  names new nodes of a list `item` and `phase` and holds repeat item changes. */
export type WorkflowProposalEncoding = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;
export const CURRENT_PROPOSAL_ENCODING = 15;

/** Whether a proposal of `encoding` holds the current event shape. Versions
 *  2 through 14 hold frozen historical shapes. */
export function holdsCurrentEvent(encoding: WorkflowProposalEncoding): encoding is 15 {
  return encoding === CURRENT_PROPOSAL_ENCODING;
}

export type FollowUpTransferEvent = typeof FollowUpTransferEventSchema.Type;
export type FollowUpTransferInput = Omit<FollowUpTransferEvent, "type">;
type FollowUpRunEvent = typeof FollowUpRunEventSchema.Type;
/** A follow-up run event as replay reads it: a request of committed
 *  version 2 keeps its historical identity. */
type ReplayedFollowUpRunEvent =
  | Exclude<FollowUpRunEvent, { type: "FOLLOW_UP_REQUESTED" }>
  | (Omit<Extract<FollowUpRunEvent, { type: "FOLLOW_UP_REQUESTED" }>, "identity"> & { readonly identity: FollowUpIdentity });
export type DecodedWorkflowProposalEvent = WorkflowProposalEvent | ReplayedFollowUpRunEvent;
export type DecodedWorkflowEvent = WorkflowEvent | ReplayedFollowUpRunEvent;

export function parseFollowUpTransferEvent(value: unknown): FollowUpTransferEvent {
  return Schema.decodeUnknownSync(FollowUpTransferEventSchema, { onExcessProperty: "error" })(value);
}
