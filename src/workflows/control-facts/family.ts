import { Schema } from "effect";
import { createFactParser, defineFact, factTypes } from "../../infra/substrate/facts/event-registry.js";
import {
  CommittedWorkflowControlSchema,
  WorkflowControlV12Schema,
  WorkflowControlV13Schema,
  WorkflowControlV14Schema,
  WorkflowControlV15Schema,
  type CommittedWorkflowControl,
} from "./committed-control.js";
import { DefinitionIdentityMismatchSchema } from "../provenance/definition-identity-mismatch.js";
import {
  DefinitionIdentitySchema,
  DefinitionIdentityMigrationSchema,
  definitionIdentityMigrationReason,
  definitionIdentityMismatches,
  type DefinitionIdentity,
  type DefinitionIdentityMigrationId,
} from "./definition-identity.js";
import { ExpansionChangeSchema, ReducerSummarySchema } from "./graph-types.js";
import { UnlandedWorkSchema } from "../../infra/substrate/file-mutations/unlanded-work.js";
import {
  CURRENT_PROPOSAL_ENCODING,
  encodeProposalEvent,
  normalizeProposalEventV13,
  ReassessmentChangeSchema,
  WorkflowProposalEventSchema,
  WorkflowProposalEventV13Schema,
  WorkflowProposalEventV14Schema,
  WorkflowProposalEventV15Schema,
  type WorkflowProposalEncoding,
  type WorkflowProposalEvent,
} from "./events.js";

const IdSchema = Schema.NonEmptyString;
const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const ActorSchema = Schema.Literal("flywheel");
const RecoveryIdentitySchema = Schema.Struct({
  source: Schema.Union([Schema.Literal("recovered"), Schema.Literal("synthesized")]),
  value: IdSchema,
});
const WorkflowRecoveryDegradationReasonSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("malformed_fact"), seq: NonNegativeIntSchema }),
  Schema.Struct({ kind: Schema.Literal("recognized_legacy_version"), seq: NonNegativeIntSchema, type: IdSchema, version: NonNegativeIntSchema }),
  Schema.Struct({ kind: Schema.Literal("recognized_newer_version"), seq: NonNegativeIntSchema, type: IdSchema, version: NonNegativeIntSchema }),
  Schema.Struct({ kind: Schema.Literal("unknown_version"), seq: NonNegativeIntSchema, type: IdSchema, version: NonNegativeIntSchema }),
  Schema.Struct({ kind: Schema.Literal("missing_root") }),
  Schema.Struct({ kind: Schema.Literal("missing_companion"), family: Schema.Literals(["queue.created", "context.input.seeded"]) }),
  Schema.Struct({ kind: Schema.Literal("invalid_suffix"), seq: NonNegativeIntSchema }),
]);
export type WorkflowRecoveryDegradationReason = typeof WorkflowRecoveryDegradationReasonSchema.Type;


/** The `initialized` root fact at `version`, whose control `control` decodes. */
function initializedFact<const V extends number, C extends Schema.Top & Schema.Decoder<unknown, never>>(version: V, control: () => C) {
  return defineFact({ type: "workflow.control.initialized", version, actor: ActorSchema, payload: Schema.Struct({ control: Schema.suspend(control) }) });
}
// Version 12 holds continuation attempts and delivered handoffs. Version 13
// holds the turn budget of each attempt and the budget-end mark of a failure.
const WorkflowControlInitializedV12FactSchema = initializedFact(12, () => WorkflowControlV12Schema);
const WorkflowControlInitializedV13FactSchema = initializedFact(13, () => WorkflowControlV13Schema);
// Version 14 admits the `quote` field type in the output contracts that its
// joins pin, and the seed list of a join.
const WorkflowControlInitializedV14FactSchema = initializedFact(14, () => WorkflowControlV14Schema);
// Version 15 pins the source of later rounds on a list template.
const WorkflowControlInitializedV15FactSchema = initializedFact(15, () => WorkflowControlV15Schema);
const WORKFLOW_CONTROL_INITIALIZED_VERSION = 16;
const WorkflowControlInitializedFactSchema = initializedFact(WORKFLOW_CONTROL_INITIALIZED_VERSION, () => CommittedWorkflowControlSchema);
/** The `recovered` root fact at `version`: the recovery record with the
 *  control that `control` decodes, which is the control of the `initialized`
 *  root of the same version. */
function recoveredFact<const V extends number, C extends Schema.Top & Schema.Decoder<unknown, never>>(version: V, control: () => C) {
  return defineFact({
    type: "workflow.control.recovered", version, actor: ActorSchema,
    payload: Schema.Struct({
      supersededThroughSeq: NonNegativeIntSchema,
      degradationReasons: Schema.NonEmptyArray(WorkflowRecoveryDegradationReasonSchema),
      runtimeIdentity: Schema.Struct({ version: IdSchema, buildId: IdSchema }),
      identities: Schema.Struct({
        workflow: RecoveryIdentitySchema,
        step: Schema.NullOr(RecoveryIdentitySchema), // stored key of recovery identities
        attempt: Schema.NullOr(RecoveryIdentitySchema),
        conversation: Schema.NullOr(RecoveryIdentitySchema),
      }),
      control: Schema.suspend(control),
    }),
  });
}
const WorkflowControlRecoveredV12FactSchema = recoveredFact(12, () => WorkflowControlV12Schema);
const WorkflowControlRecoveredV13FactSchema = recoveredFact(13, () => WorkflowControlV13Schema);
const WorkflowControlRecoveredV14FactSchema = recoveredFact(14, () => WorkflowControlV14Schema);
const WorkflowControlRecoveredV15FactSchema = recoveredFact(15, () => WorkflowControlV15Schema);
const WORKFLOW_CONTROL_RECOVERED_VERSION = 16;
const WorkflowControlRecoveredFactSchema = recoveredFact(WORKFLOW_CONTROL_RECOVERED_VERSION, () => CommittedWorkflowControlSchema);
// A list expansion: the item nodes, agent nodes, edges, and join it added,
// the count of the items that it admitted, and the context entries every
// item of the list shares.
const GroupExpandedFactSchema = defineFact({
  type: "group.expanded", version: 3, actor: ActorSchema,
  payload: Schema.Struct({
    groupNodeId: IdSchema,
    itemCount: NonNegativeIntSchema,
    changes: Schema.Array(ExpansionChangeSchema),
    admittedContext: Schema.Array(IdSchema),
  }),
});
// A refused list expansion. The proposal fails the workflow and changes no
// graph.
const GroupExpansionRejectedFactSchema = defineFact({
  type: "group.expansion_rejected", version: 1, actor: ActorSchema,
  payload: Schema.Struct({ groupNodeId: IdSchema, reason: Schema.NonEmptyString }),
});
const ReducerSlotSchema = Schema.Struct({
  ordinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  key: IdSchema,
  branchNodeId: IdSchema,
  disposition: Schema.Literals(["completed", "failed"]),
  handoff: Schema.NullOr(Schema.Struct({ stepId: IdSchema, sha256: Schema.NonEmptyString })), // stored key of handoff evidence
});
// A folded join: the exact ordered reducer input, which is one slot per
// manifest item with a reference to its handoff, the sha256 of that input,
// the reducer output, and the counts control keeps.
const GroupSettledFactSchema = defineFact({
  type: "group.settled", version: 1, actor: ActorSchema,
  payload: Schema.Struct({
    groupNodeId: IdSchema,
    reducer: Schema.Struct({ id: IdSchema, version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
    input: Schema.Array(ReducerSlotSchema),
    inputSha256: Schema.NonEmptyString,
    output: Schema.Record(Schema.String, Schema.Json),
    summary: ReducerSummarySchema,
  }),
});
// An attempt that failed for good, after its retries. It fails only its
// agent: every agent that does not depend on that agent still runs.
const AttemptFailedV3FactSchema = defineFact({
  type: "attempt.failed", version: 3, actor: ActorSchema,
  payload: Schema.Struct({ attemptId: IdSchema, kind: Schema.Literals(["handoff", "missing_handoff", "invalid_handoff", "transient", "context_overflow", "fatal"]), reason: Schema.NonEmptyString, toolUses: Schema.optionalKey(NonNegativeIntSchema) }),
});
// Version 4 adds `budgetEnded`, which marks an attempt whose run ended at its
// turn budget before it failed. A failure of version 3 reads as a
// run that did not end at its budget.
const AttemptFailedV4FactSchema = defineFact({
  type: "attempt.failed", version: 4, actor: ActorSchema,
  payload: Schema.Struct({ ...AttemptFailedV3FactSchema.fields.payload.fields, budgetEnded: Schema.optionalKey(Schema.Literal(true)) }),
});
// Version 5 adds the file changes that did not land, the kind of an attempt
// that failed for them alone, and the provider's own text beside the reason.
const AttemptFailedFactSchema = defineFact({
  type: "attempt.failed", version: 5, actor: ActorSchema,
  payload: Schema.Struct({
    ...AttemptFailedV4FactSchema.fields.payload.fields,
    kind: Schema.Literals([...AttemptFailedV3FactSchema.fields.payload.fields.kind.literals, "work_not_landed"]),
    providerDetail: Schema.optionalKey(Schema.String),
    unlanded: Schema.optionalKey(UnlandedWorkSchema),
  }),
});
const AttemptStartedFactSchema = defineFact({
  type: "attempt.started", version: 1, actor: ActorSchema, payload: Schema.Struct({ attemptId: IdSchema }),
});
const AttemptSucceededFactSchema = defineFact({
  type: "attempt.succeeded", version: 3, actor: ActorSchema,
  payload: Schema.Struct({ attemptId: IdSchema, toolUses: Schema.optionalKey(NonNegativeIntSchema) }),
});
const AttemptRetryInsertedFactSchema = defineFact({
  type: "attempt.retry_inserted", version: 2, actor: ActorSchema,
  payload: Schema.Struct({ attemptId: IdSchema, retryAttemptId: IdSchema, feedback: Schema.String, toolUses: Schema.optionalKey(NonNegativeIntSchema) }),
});
const AttemptResumeCapExceededFactSchema = defineFact({
  type: "attempt.resume_cap_exceeded", version: 1, actor: ActorSchema, payload: Schema.Struct({}),
});
const AttemptResumeRecoveredFactSchema = defineFact({
  type: "attempt.resume_recovered", version: 1, actor: ActorSchema, payload: Schema.Struct({}),
});
const WorkflowReassessedFactSchema = defineFact({
  type: "workflow.reassessed", version: 3, actor: ActorSchema,
  payload: Schema.Struct({ proposalId: IdSchema, changes: Schema.Array(ReassessmentChangeSchema) }),
});
const WorkflowPausedFactSchema = defineFact({
  type: "workflow.paused", version: 1, actor: ActorSchema,
  payload: Schema.Struct({ reason: Schema.NonEmptyString }),
});
const WorkflowResumedFactSchema = defineFact({
  type: "workflow.resumed", version: 1, actor: ActorSchema, payload: Schema.Struct({}),
});
const WorkflowAbortedFactSchema = defineFact({
  type: "workflow.aborted", version: 1, actor: ActorSchema,
  payload: Schema.Struct({ reason: Schema.NonEmptyString }),
});
const WorkflowCompletedFactSchema = defineFact({
  type: "workflow.completed", version: 1, actor: ActorSchema, payload: Schema.Struct({}),
});
const WorkflowFailedFactSchema = defineFact({
  type: "workflow.failed", version: 1, actor: ActorSchema, payload: Schema.Struct({}),
});
/** The terminal fact of a proposal at `version`, whose event `event` decodes. */
function committedFact<const V extends number, E extends Schema.Top & Schema.Decoder<unknown, never>>(version: V, event: E) {
  return defineFact({ type: "workflow.control.committed", version, actor: ActorSchema, payload: Schema.Struct({ proposalId: IdSchema, event }) });
}
// Version 13 predates delivered handoffs, the reader map of a RESUME, and the
// progressed attempts of a RECOVER.
const WorkflowControlCommittedV13FactSchema = committedFact(13, WorkflowProposalEventV13Schema);
// Version 14 predates turn budgets: the effective budget of each started
// attempt, the budget of a Resume, and the budget-end mark of a failure.
const WorkflowControlCommittedV14FactSchema = committedFact(14, WorkflowProposalEventV14Schema);
// Version 15 predates work that did not land.
const WorkflowControlCommittedV15FactSchema = committedFact(15, WorkflowProposalEventV15Schema);
const WorkflowControlCommittedFactSchema = committedFact(CURRENT_PROPOSAL_ENCODING, WorkflowProposalEventSchema);
const DefinitionIdentityMigratedFactSchema = defineFact({
  type: "workflow.definition_identity.migrated", version: 1, actor: ActorSchema,
  payload: DefinitionIdentityMigrationSchema,
});
const DefinitionIdentityAdoptedFactSchema = defineFact({
  type: "workflow.definition_identity.adopted", version: 1, actor: ActorSchema,
  payload: Schema.Struct({
    prior: DefinitionIdentitySchema,
    adopted: DefinitionIdentitySchema,
    evidence: Schema.Array(DefinitionIdentityMismatchSchema),
  }),
});

export const WorkflowControlFactSchemas = [
  WorkflowControlInitializedV12FactSchema,
  WorkflowControlInitializedV13FactSchema,
  WorkflowControlInitializedV14FactSchema,
  WorkflowControlInitializedV15FactSchema,
  WorkflowControlInitializedFactSchema,
  WorkflowControlRecoveredV12FactSchema,
  WorkflowControlRecoveredV13FactSchema,
  WorkflowControlRecoveredV14FactSchema,
  WorkflowControlRecoveredV15FactSchema,
  WorkflowControlRecoveredFactSchema,
  GroupExpandedFactSchema,
  GroupExpansionRejectedFactSchema,
  GroupSettledFactSchema,
  AttemptFailedV3FactSchema,
  AttemptFailedV4FactSchema,
  AttemptFailedFactSchema,
  AttemptStartedFactSchema,
  AttemptSucceededFactSchema,
  AttemptRetryInsertedFactSchema,
  AttemptResumeCapExceededFactSchema,
  AttemptResumeRecoveredFactSchema,
  WorkflowReassessedFactSchema,
  WorkflowPausedFactSchema,
  WorkflowResumedFactSchema,
  WorkflowAbortedFactSchema,
  WorkflowCompletedFactSchema,
  WorkflowFailedFactSchema,
  WorkflowControlCommittedFactSchema,
  WorkflowControlCommittedV15FactSchema,
  WorkflowControlCommittedV14FactSchema,
  WorkflowControlCommittedV13FactSchema,
  DefinitionIdentityMigratedFactSchema,
  DefinitionIdentityAdoptedFactSchema,
] as const;

const WorkflowControlFactSchema = Schema.Union(WorkflowControlFactSchemas);
export type WorkflowControlFact = typeof WorkflowControlFactSchema.Type;
const parseWorkflowControlFactFromRegistry = createFactParser(WorkflowControlFactSchemas);
export const WORKFLOW_CONTROL_FACT_TYPES = factTypes(WorkflowControlFactSchemas);

export type WorkflowControlFactDraft = Exclude<WorkflowControlFact, {
  type: "workflow.control.initialized" | "workflow.control.recovered" | "workflow.control.committed" | "workflow.definition_identity.migrated" | "workflow.definition_identity.adopted";
}>;

export function parseWorkflowControlFact(value: unknown): WorkflowControlFact {
  return parseWorkflowControlFactFromRegistry<WorkflowControlFact>(value);
}

export function buildWorkflowControlInitializedFact(control: CommittedWorkflowControl): typeof WorkflowControlInitializedFactSchema.Type {
  const committed = { ...control, aggregateSeq: control.aggregateSeq + 1 };
  return Schema.decodeUnknownSync(WorkflowControlInitializedFactSchema, { onExcessProperty: "error" })({
    type: "workflow.control.initialized", version: WORKFLOW_CONTROL_INITIALIZED_VERSION, actor: "flywheel", payload: { control: committed },
  });
}

export type WorkflowControlRecoveryInput = typeof WorkflowControlRecoveredFactSchema.Type["payload"];

export function buildWorkflowControlRecoveredFact(input: WorkflowControlRecoveryInput): typeof WorkflowControlRecoveredFactSchema.Type {
  return Schema.decodeUnknownSync(WorkflowControlRecoveredFactSchema, { onExcessProperty: "error" })({
    type: "workflow.control.recovered",
    version: WORKFLOW_CONTROL_RECOVERED_VERSION,
    actor: "flywheel",
    payload: input,
  });
}

/** Build the terminal fact of a proposal. A current writer commits at
 *  `CURRENT_PROPOSAL_ENCODING`. Strict replay re-derives a stored proposal at its recorded version, so
 *  the event is encoded in that version's frozen shape. */
export function buildWorkflowControlCommittedFact(
  proposalId: string,
  event: WorkflowProposalEvent,
  version: WorkflowProposalEncoding = CURRENT_PROPOSAL_ENCODING,
): WorkflowControlFact {
  return parseWorkflowControlFact({
    type: "workflow.control.committed", version, actor: "flywheel", payload: { proposalId, event: encodeProposalEvent(event, version) },
  });
}

/** The canonical event of a strictly decoded terminal fact of any version. */
export function committedWorkflowEvent(fact: Extract<WorkflowControlFact, { type: "workflow.control.committed" }>): WorkflowProposalEvent {
  return fact.version === 13 ? normalizeProposalEventV13(fact.payload.event) : fact.payload.event;
}

/** Record the append-only adoption of one registered chain migration. `prior` is
 *  the identity the session currently holds and `adopted` the identity the
 *  migration selects; the reason comes from the registry, so a fact can never
 *  state a reason the chain does not define. Replay verifies the prior and the
 *  derived evidence before it adopts. */
export function buildDefinitionIdentityMigratedFact(
  migrationId: DefinitionIdentityMigrationId,
  prior: DefinitionIdentity,
  adopted: DefinitionIdentity,
): WorkflowControlFact {
  return parseWorkflowControlFact({
    type: "workflow.definition_identity.migrated",
    version: 1,
    actor: "flywheel",
    payload: {
      migrationId,
      reason: definitionIdentityMigrationReason(migrationId),
      prior,
      adopted,
      evidence: definitionIdentityMismatches(prior, adopted),
    },
  });
}

export function buildDefinitionIdentityAdoptedFact(
  prior: DefinitionIdentity,
  adopted: DefinitionIdentity,
): WorkflowControlFact {
  return parseWorkflowControlFact({
    type: "workflow.definition_identity.adopted",
    version: 1,
    actor: "flywheel",
    payload: { prior, adopted, evidence: definitionIdentityMismatches(prior, adopted) },
  });
}
