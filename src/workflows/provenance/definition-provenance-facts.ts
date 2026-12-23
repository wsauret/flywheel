import { Schema } from "effect"
import { createFactParser, defineFact } from "../../infra/substrate/facts/event-registry.js"
import { Sha256Schema } from "./definition-hash.js"
import { AgentPolicyRecordSchema } from "../schema/definition-records.js"
import { USER_REQUEST_ARTIFACT_ID } from "../schema/artifact-contracts.js"
import { DefinitionProvenanceSchema } from "./definition-provenance.js"
import { AttemptRowSchema } from "../schema/attempt-row.js"
import { WorkflowDefinitionSchema } from "../schema/workflow-schema.js"
import { DefinitionIdentityMismatchSchema, type DefinitionIdentityMismatch } from "./definition-identity-mismatch.js"
import type { WorkflowVerificationResult } from "../vm/compile/verify-types.js"

/** What one hash names: the workflow, one of its agent records (the
 *  hash of the recorded agent record), or one composed skill package. */
const DefinitionKindSchema = Schema.Literals(["workflow", "agent", "skill"])

/** What a compilation records about one composed skill package. The
 *  package's own content identity is the recorded hash; this names the
 *  routing metadata a reader of the store needs to see which procedure ran,
 *  without the body. */
const SkillRecordSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  trigger: Schema.String,
  version: Schema.optionalKey(Schema.String),
  dependencies: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String),
})

/** What a compilation records about one agent record: which brief it ran
 *  and where the brief resolved, the policy the workflow imposed, and the
 *  canonical output contract with its descriptions. The brief's body is not
 *  recorded; the agent's content hash in the definition identity covers it. */
const AgentRecordSchema = Schema.Struct({
  definitionId: Schema.String,
  briefId: Schema.String,
  policy: AgentPolicyRecordSchema,
  output: Schema.Record(Schema.String, Schema.Unknown),
})

const DefinitionLoadedPayloadSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("workflow"),
    id: Schema.String,
    definition: WorkflowDefinitionSchema,
    /** The source record of a file in the grammar from before phases. Nothing
     *  reads it, but a recorded row that holds it must decode, or the view of
     *  its run fails. Compatibility: last written by v0.1.7. */
    retiredStepGrammar: Schema.optionalKey(Schema.Unknown),
    provenance: Schema.optionalKey(DefinitionProvenanceSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    id: Schema.String,
    definition: AgentRecordSchema,
    provenance: Schema.optionalKey(DefinitionProvenanceSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("skill"),
    id: Schema.String,
    definition: SkillRecordSchema,
    provenance: Schema.optionalKey(DefinitionProvenanceSchema),
  }),
])

const DefinitionHashRecordedPayloadSchema = Schema.Struct({
  kind: DefinitionKindSchema,
  id: Schema.String,
  sha256: Sha256Schema,
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  format: Schema.Literal("canonical-json-v1"),
})

/** The verifier result of a launch of a workflow file. A launch warns about
 *  what the verifier did not prove and still runs the file, so a run can
 *  record any result. */
const LaunchVerificationSchema = Schema.Literals(["proved", "partially_proved", "invalid"] satisfies readonly WorkflowVerificationResult[])

const WorkflowCompiledPayloadSchema = Schema.Struct({
  workflowDefinitionId: Schema.String,
  workflowName: Schema.String,
  userRequestArtifactId: Schema.Literal(USER_REQUEST_ARTIFACT_ID),
  userRequestSha256: Sha256Schema,
  /** The agent records of the launch, in run order. */
  definitionIds: Schema.Array(Schema.String),
  skillIds: Schema.Array(Schema.String),
  /** The attempt rows that the launch queued. */
  attempts: Schema.Array(AttemptRowSchema),
  /** The most attempts the launched control can queue: every attempt it
   *  holds, plus each list that has not read its items at its declared
   *  width. */
  worstCaseAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The verifier result of the launch, or null for a launch that ran no
   *  verifier, as for a recorded launch of a named workflow. */
  verification: Schema.NullOr(LaunchVerificationSchema),
  /** What the launch warned about, one short located line each, in the
   *  order the launch found them. Empty for a launch without a warning and
   *  for a recorded launch of a named workflow. */
  warnings: Schema.Array(Schema.NonEmptyString),
})

const DefinitionLoadedFactSchema = defineFact({
  type: "definition.loaded",
  version: 9,
  actor: Schema.Literal("flywheel"),
  payload: DefinitionLoadedPayloadSchema,
})

const DefinitionHashRecordedFactSchema = defineFact({
  type: "definition.hash_recorded",
  version: 3,
  actor: Schema.Literal("flywheel"),
  payload: DefinitionHashRecordedPayloadSchema,
})

/** v11 names the agent records of the launch and the attempt rows that it
 *  queued. */
export const WORKFLOW_COMPILED_VERSION = 11

const WorkflowCompiledFactSchema = defineFact({
  type: "workflow.compiled",
  version: WORKFLOW_COMPILED_VERSION,
  actor: Schema.Literal("flywheel"),
  payload: WorkflowCompiledPayloadSchema,
})

const DefinitionDriftRejectedPayloadSchema = Schema.Struct({
  workflowId: Schema.NonEmptyString,
  changes: Schema.NonEmptyArray(DefinitionIdentityMismatchSchema),
  latestSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

const DefinitionDriftRejectedFactSchema = defineFact({
  type: "definition.drift_rejected",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: DefinitionDriftRejectedPayloadSchema,
})

/** The facts that the definition lineage of a run folds. */
export const DefinitionLineageFactSchemas = [
  DefinitionLoadedFactSchema,
  WorkflowCompiledFactSchema,
  DefinitionDriftRejectedFactSchema,
] as const

export const DefinitionProvenanceFactSchemas = [
  ...DefinitionLineageFactSchemas,
  DefinitionHashRecordedFactSchema,
] as const

const DefinitionLineageFactSchema = Schema.Union(DefinitionLineageFactSchemas)
const DefinitionProvenanceFactSchema = Schema.Union(DefinitionProvenanceFactSchemas)
const parseDefinitionLineageFactFromRegistry = createFactParser(DefinitionLineageFactSchemas)
const parseDefinitionProvenanceFactFromRegistry = createFactParser(DefinitionProvenanceFactSchemas)

export type DefinitionKind = typeof DefinitionKindSchema.Type
export type DefinitionLoadedPayload = typeof DefinitionLoadedPayloadSchema.Type
export type WorkflowCompiledPayload = typeof WorkflowCompiledPayloadSchema.Type
export type SkillRecord = typeof SkillRecordSchema.Type
export type AgentRecord = typeof AgentRecordSchema.Type
export type DefinitionDriftRejectedPayload = typeof DefinitionDriftRejectedPayloadSchema.Type
export type DefinitionProvenanceFact = typeof DefinitionProvenanceFactSchema.Type
export type DefinitionDriftRejectedFact = typeof DefinitionDriftRejectedFactSchema.Type

export function parseDefinitionLineageFact(value: unknown): typeof DefinitionLineageFactSchema.Type {
  return parseDefinitionLineageFactFromRegistry<typeof DefinitionLineageFactSchema.Type>(value)
}

export function parseDefinitionProvenanceFact(value: unknown): DefinitionProvenanceFact {
  return parseDefinitionProvenanceFactFromRegistry<DefinitionProvenanceFact>(value)
}

export function buildDefinitionDriftRejectedFact(input: {
  readonly workflowId: string
  readonly changes: readonly [DefinitionIdentityMismatch, ...DefinitionIdentityMismatch[]]
  readonly latestSeq: number
}): DefinitionDriftRejectedFact {
  const fact = parseDefinitionProvenanceFact({
    type: "definition.drift_rejected",
    version: 1,
    actor: "flywheel",
    payload: input,
  })
  if (fact.type !== "definition.drift_rejected") throw new Error("Definition drift fact parser returned the wrong type")
  return fact
}
