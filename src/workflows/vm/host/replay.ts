import type { AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { buildDefinitionDriftRejectedFact } from "../../provenance/definition-provenance-facts.js"
import { resolveWorkflowAgents } from "../../definitions/agent-resolution.js"
import type { ProjectDefinitionRegistryRevision } from "../../definitions/definition-registry.js"
import type { WorkflowDefinition } from "../../schema/workflow-schema.js"
import type { WorkflowTransitionResult } from "../control/commands.js"
import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js"
import {
  buildDefinitionIdentity,
  definitionIdentityMismatches,
  isContentOnlyIdentityChange,
  WorkflowDefinitionDriftError,
  type DefinitionIdentityOptions,
  type DefinitionIdentityVersionOverride,
} from "../../control-facts/definition-identity.js"
import { personaEditAdoptions } from "../../control-facts/persona-identity-proofs.js"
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
  const options: DefinitionIdentityOptions = { skills: revision.skills, personas: revision.personas }
  const current = buildDefinitionIdentity(workflow, resolveWorkflowAgents(workflow), options, identityOverride)
  const recorded = control.definitionIdentity
  const migrations = personaEditAdoptions(recorded, revision.personas)
  const proven = migrations.at(-1)?.adopted ?? recorded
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
  for (const { migrationId, adopted } of migrations) {
    committedControl = await appendIdentityFact(committedControl, buildDefinitionIdentityMigratedFact(migrationId, committedControl.definitionIdentity, adopted), deps)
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
