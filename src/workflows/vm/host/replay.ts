import type { AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { buildDefinitionDriftRejectedFact } from "../../provenance/definition-provenance-facts.js"
import { resolveWorkflowAgents, type ResolvedAgent } from "../../definitions/agent-resolution.js"
import type { ProjectDefinitionRegistryRevision } from "../../definitions/definition-registry.js"
import type { WorkflowDefinition } from "../../schema/workflow-schema.js"
import type { WorkflowTransitionResult } from "../control/commands.js"
import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js"
import {
  buildDefinitionIdentity,
  DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_ID,
  DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_ID,
  DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID,
  DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_ID,
  DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
  DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_ID,
  definitionIdentityMismatches,
  dispatchingAgents,
  isContentOnlyIdentityChange,
  WorkflowDefinitionDriftError,
  type DefinitionIdentity,
  type DefinitionIdentityOptions,
  type DefinitionIdentityMigrationId,
  type DefinitionIdentityVersionOverride,
} from "../../control-facts/definition-identity.js"
import {
  withCapabilityMarkers,
  withFamilyRoleGrants,
  withoutExplorerModelClaim,
  withLeanPersonaText,
  withUatReviewTrigger,
  withUatScratchpadRule,
} from "../../control-facts/persona-identity-proofs.js"
import { leanPromptDroppedSkills, withoutLeanPromptDependencies } from "../../control-facts/skill-identity-proofs.js"
import type { WorkflowEvent } from "../../control-facts/events.js"
import { WorkflowDriftEvidencePersistenceError } from "./host-types.js"
import { buildDefinitionIdentityAdoptedFact, buildDefinitionIdentityMigratedFact, type WorkflowControlFact } from "../../control-facts/family.js"
import { workflowAggregateId } from "../../run/run-facts.js"
import { replayWorkflowControlFrom } from "../recovery/fact-fold.js"
import { replayDecodedWorkflow, transitionDecodedWorkflow } from "../control/transition.js"

export interface WorkflowReplayDeps {
  readonly sessionId: string
  /** Skills and personas the current identity is composed from. */
  readonly definitionRevision: ProjectDefinitionRegistryRevision
  /** The definition the run executes now, which admission resolved. */
  readonly workflow: WorkflowDefinition
  readonly writer: AsyncEventWriter
  readonly now?: () => number
}

/** Check definition identity and apply one event to control that strict replay already decoded. */
export async function continueWorkflowReplay(
  control: CommittedWorkflowControl,
  event: WorkflowEvent,
  deps: WorkflowReplayDeps,
  identityOverride?: DefinitionIdentityVersionOverride,
): Promise<WorkflowTransitionResult> {
  const revision = deps.definitionRevision
  const { workflow } = deps
  const agents = resolveWorkflowAgents(workflow)
  const options: DefinitionIdentityOptions = { skills: revision.skills, personas: revision.personas }
  const current = buildDefinitionIdentity(workflow, agents, options, identityOverride)
  const proofs = provenIdentityAdoptions(control.definitionIdentity, { workflow, agents, options })
  const proven = proofs.at(-1)?.after ?? control.definitionIdentity
  const changes = definitionIdentityMismatches(proven, current)
  const [firstChange, ...remainingChanges] = changes
  if (firstChange && !isContentOnlyIdentityChange(proven, current, changes)) {
    const error = new WorkflowDefinitionDriftError({
      workflowId: current.workflowDefinitionId,
      changes: [firstChange, ...remainingChanges],
      latestSeq: control.aggregateSeq,
    })
    const rejection = buildDefinitionDriftRejectedFact({
      workflowId: error.workflowId,
      changes: error.changes,
      latestSeq: error.latestSeq,
    })
    try {
      await deps.writer.append({
        aggregateId: workflowAggregateId(deps.sessionId),
        sessionId: deps.sessionId,
        timestamp: (deps.now ?? Date.now)(),
        type: rejection.type,
        version: rejection.version,
        actor: rejection.actor,
        payload: rejection.payload,
      })
    } catch (evidenceError) {
      throw new WorkflowDriftEvidencePersistenceError({
        workflowId: error.workflowId,
        message: `Definition drift was rejected, but its evidence could not be persisted: ${evidenceError instanceof Error ? evidenceError.message : String(evidenceError)}`,
      })
    }
    throw error
  }

  let committedControl = control
  for (const { migrationId, before, after } of proofs) {
    if (after !== before) committedControl = await appendIdentityFact(committedControl, buildDefinitionIdentityMigratedFact(migrationId, before, after), deps)
  }
  if (firstChange) {
    committedControl = await appendIdentityFact(committedControl, buildDefinitionIdentityAdoptedFact(proven, current), deps)
  }

  const hydrated = replayDecodedWorkflow(committedControl)
  const result = transitionDecodedWorkflow(hydrated, event)
  return event.type === "RECOVER" && result.command.kind === "none" && result.state.lifecycle === "ready"
    ? transitionDecodedWorkflow(hydrated, { type: "START" })
    : result
}

interface IdentityAdoption {
  readonly migrationId: DefinitionIdentityMigrationId
  readonly before: DefinitionIdentity
  readonly after: DefinitionIdentity
}

/** What the identity proofs of one Resume read: the current definition, its
 *  resolved agents, and the composition revision. */
interface IdentityProofInput {
  readonly workflow: WorkflowDefinition
  readonly agents: ReadonlyMap<string, ResolvedAgent>
  readonly options: DefinitionIdentityOptions
}

/** The definition-identity migrations that Resume proves against the current definitions, in chain order. Each
 *  adoption starts from the identity the one before it produced, and an adoption whose `after` is its `before`
 *  proved nothing and records no fact. */
function provenIdentityAdoptions(recorded: DefinitionIdentity, input: IdentityProofInput): readonly IdentityAdoption[] {
  const { workflow, agents, options } = input
  const personas = options.personas ?? new Map()
  const dropped = leanPromptDroppedSkills(workflow.id, dispatchingAgents(agents), options)
  const migrations: readonly (readonly [DefinitionIdentityMigrationId, (identity: DefinitionIdentity) => DefinitionIdentity])[] = [
    [DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_ID, (identity) => withUatScratchpadRule(identity, personas)],
    [DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_ID, (identity) => withFamilyRoleGrants(identity, workflow.id, dispatchingAgents(agents), options)],
    [DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_ID, (identity) => withCapabilityMarkers(identity, personas)],
    [DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_ID, (identity) => withoutExplorerModelClaim(identity, personas)],
    [DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID, (identity) => withoutLeanPromptDependencies(withLeanPersonaText(identity, personas), dropped)],
    [DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID, (identity) => withUatReviewTrigger(identity, personas)],
  ]
  const adoptions: IdentityAdoption[] = []
  let identity = recorded
  for (const [migrationId, adopt] of migrations) {
    const after = adopt(identity)
    adoptions.push({ migrationId, before: identity, after })
    identity = after
  }
  return adoptions
}

/** Append one identity fact at the aggregate tail and fold it into control. */
async function appendIdentityFact(
  control: CommittedWorkflowControl,
  fact: WorkflowControlFact,
  deps: WorkflowReplayDeps,
): Promise<CommittedWorkflowControl> {
  const result = await deps.writer.appendGuarded({
    aggregateId: workflowAggregateId(deps.sessionId),
    sessionId: deps.sessionId,
    timestamp: (deps.now ?? Date.now)(),
    type: fact.type,
    version: fact.version,
    actor: fact.actor,
    payload: fact.payload,
    expectedSeq: control.aggregateSeq,
  })
  if (result.kind === "conflict") {
    throw new Error(`Workflow ${deps.sessionId} changed during definition identity adoption`, { cause: result.conflict })
  }
  const stored = result.events[0]
  if (!stored) throw new Error("Workflow definition identity adoption returned no fact")
  return replayWorkflowControlFrom(control, [stored])
}
