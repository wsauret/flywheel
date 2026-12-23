/** Workflow control as the last build before the step-content cutover recorded
 *  it, and the readers that the history suites use. */

import { Database } from "bun:sqlite"
import { Schema } from "effect"
import type { EventPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveWorkflowAgents, type ResolvedAgent } from "../../../../../src/workflows/definitions/agent-resolution.js"
import { hashDefinition } from "../../../../../src/workflows/provenance/definition-hash.js"
import { LEGACY_HANDOFF_CONTRACTS, legacyCaptureOf, legacyIdentityOf, type LegacyCapture } from "./_pre-cutover-control.js"
import type { WorkflowDefinition } from "../../../../../src/workflows/schema/workflow-schema.js"
import type { StepGrammarWorkflow } from "../../../../../src/workflows/schema/retired-step-grammar/schema.js"
import { createProjectDefinitionRegistry } from "../../../../../src/workflows/definitions/definition-registry.js"
import { isLegacyDefinitionIdentity, type DefinitionIdentity, type LegacyDefinitionIdentity } from "../../../../../src/workflows/control-facts/definition-identity.js"
import { retiredStepIdentity, retiredStepView } from "../../../../../src/workflows/control-facts/retired-step-grammar/retired-step-identity.js"
import { workflowAggregateId } from "../../../../../src/workflows/run/run-facts.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { prePhaseControl, type PrePhaseControl } from "./_pre-phase-control.js"
import { installedPersonaToolEntries } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js"
import { retainedProject } from "../../../../fixtures/retired-workflows/retained-project.js"
import { retiredFixtureWorkflow } from "../../../../helpers/retired-fixture-briefs.js"

export const WORKFLOW_ID = "implement"

interface EventRow {
  position: number
  id: string
  aggregateId: string
  seq: number
  type: string
  version: number
  payload: string
}

export const processRoot = retainedProject({ legacyDebug: true, legacyRaindropAudit: true })
const registries = new Map<string, ReturnType<typeof createProjectDefinitionRegistry>>()

function registryFor(projectRoot: string) {
  const cached = registries.get(projectRoot)
  if (cached) return cached
  const definitions = createProjectDefinitionRegistry({ bundles: [], ...testDirectories(projectRoot), personaToolEntries: installedPersonaToolEntries() })
  registries.set(projectRoot, definitions)
  return definitions
}

function installedWorkflow(projectRoot: string, workflowId: string): WorkflowDefinition {
  return retiredFixtureWorkflow(registryFor(projectRoot).captureRevision(), workflowId, projectRoot)
}

export function boundSkills(projectRoot: string, workflowId: string): ReadonlyMap<string, ResolvedAgent> {
  return resolveWorkflowAgents(installedWorkflow(projectRoot, workflowId))
}

/** The step-grammar view of an installed workflow: what a build before
 *  phases loaded for it. */
function installedView(projectRoot: string, workflowId: string): StepGrammarWorkflow {
  const view = retiredStepView(installedWorkflow(projectRoot, workflowId))
  if (!view) throw new Error(`Test fixture needs a step-grammar view of workflow ${workflowId}`)
  return view
}

function legacyCapture(projectRoot: string, workflowId: string): LegacyCapture {
  const capture = legacyCaptureOf(installedView(projectRoot, workflowId))
  if (!capture) throw new Error(`Test fixture needs a pre-cutover view of workflow ${workflowId}`)
  return capture
}

/** The identity evidence a pre-cutover build recorded that a current
 *  definition cannot recompute: each handoff contract at its last revision,
 *  and a hash for each former step skill, which left the catalog. */
function preCutoverEvidence(capture: LegacyCapture, vmVersion: string): LegacyDefinitionIdentity {
  return {
    workflowDefinitionId: "",
    graphSha256: capture.graphSha256,
    vmVersion,
    bindings: [],
    handoffRegistry: LEGACY_HANDOFF_CONTRACTS.map((pin) => ({ ...pin })),
    skills: [...capture.bindings.values()].map(({ skill }) => ({ skillId: skill, sha256: hashDefinition({ formerStepSkill: skill }).sha256 })),
    personas: [],
  }
}

/** Workflow control as the last pre-cutover build compiled it: the frozen
 *  graph and attempts of the last build before phases, under the identity
 *  that a pre-cutover build recorded for the current definition. */
export function compiledControl(projectRoot: string, workflowId: string): PrePhaseControl {
  const definitions = registryFor(projectRoot)
  const workflow = installedWorkflow(projectRoot, workflowId)
  const skills = definitions.skills()
  const revision = definitions.captureRevision()
  const current = retiredStepIdentity(installedView(projectRoot, workflowId), workflow, resolveWorkflowAgents(workflow), {
    skills,
    personas: revision.personas,
  })
  const capture = legacyCapture(projectRoot, workflowId)
  return prePhaseControl(workflowId, legacyIdentityOf(current, capture, preCutoverEvidence(capture, current.vmVersion), skills))
}

/** A recorded identity that must have the pre-cutover shape, as every
 *  identity these fixtures stage does. */
export function legacyIdentity(identity: DefinitionIdentity): LegacyDefinitionIdentity {
  if (!isLegacyDefinitionIdentity(identity)) throw new Error("Test fixture expected a pre-cutover identity")
  return identity
}

/** The current definition in the shape the pre-cutover build recorded. */
export function preCutoverIdentity(workflowId: string): LegacyDefinitionIdentity {
  return legacyIdentity(compiledControl(processRoot, workflowId).definitionIdentity)
}

export interface SeededFact {
  readonly type: string
  readonly version: number
  readonly payload: EventPayload
}

/** An unconditional follow-up on the first position. The core workflow authors
 *  none, and a block routes only to an authored continuation. */
export function withAuthoredFollowUp(control: PrePhaseControl): PrePhaseControl {
  const [first, second, ...rest] = control.graph.nodes
  if (first?.kind !== "step" || second?.kind !== "step") throw new Error("Test fixture needs two step positions")
  return {
    ...control,
    graph: {
      ...control.graph,
      nodes: [{ ...first, then: { step: second.definitionId, when: null, then: null } }, second, ...rest],
    },
  }
}

function readRows(dbFile: string): EventRow[] {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<EventRow, []>(
      "select position, id, aggregate_id as aggregateId, seq, type, version, payload from event order by position",
    ).all()
  } finally {
    db.close()
  }
}

/** The aggregate's committed history, in the envelope shape strict replay
 *  reads: stored sequence, type, version, actor, and decoded payload. */
export function aggregateFacts(dbFile: string, aggregateId: string): readonly unknown[] {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<{ seq: number; type: string; version: number; actor: string; payload: string }, { $aggregateId: string }>(
      "select seq, type, version, actor, payload from event where aggregate_id = $aggregateId order by seq",
    ).all({ $aggregateId: aggregateId }).map((row) => ({
      seq: row.seq,
      type: row.type,
      version: row.version,
      actor: row.actor,
      payload: JSON.parse(row.payload),
    }))
  } finally {
    db.close()
  }
}

interface RecordedFollowUp {
  readonly step: string
  readonly then: RecordedFollowUp | null
}

const RecordedFollowUpSchema: Schema.Codec<RecordedFollowUp> = Schema.Struct({
  step: Schema.String,
  then: Schema.NullOr(Schema.suspend((): Schema.Codec<RecordedFollowUp> => RecordedFollowUpSchema)),
})

const RecordedNodeSchema = Schema.Struct({
  kind: Schema.String,
  definitionId: Schema.optional(Schema.String),
  then: Schema.optional(Schema.NullOr(RecordedFollowUpSchema)),
})
type RecordedNode = typeof RecordedNodeSchema.Type

const RecordedChangeSchema = Schema.Struct({ kind: Schema.String, node: Schema.optional(RecordedNodeSchema) })
type RecordedChange = typeof RecordedChangeSchema.Type

/** The members of a historical control fact that name graph positions. The
 *  fixture decodes them with its own schema rather than the current decoder,
 *  and ignores every other member the fact records. */
const RecordedControlPayload = Schema.fromJsonString(Schema.Struct({
  control: Schema.optional(Schema.Struct({
    graph: Schema.Struct({ nodes: Schema.Array(RecordedNodeSchema) }),
    attempts: Schema.Array(Schema.Struct({ definitionId: Schema.String })),
  })),
  changes: Schema.optional(Schema.Array(RecordedChangeSchema)),
  event: Schema.optional(Schema.Struct({
    type: Schema.String,
    correctiveDefinitionId: Schema.optional(Schema.NullOr(Schema.String)),
    proposal: Schema.optional(Schema.Struct({ changes: Schema.Array(RecordedChangeSchema) })),
  })),
}))

/** Every id the recorded control facts of one aggregate use to name a graph
 *  position: the initialized graph, its follow-up chains and attempts, the
 *  corrective continuation of a block, and the node a reassessment adds. */
export function recordedPositionIds(dbFile: string, sessionId: string): string[] {
  const ids: string[] = []
  const addNode = (node: RecordedNode | undefined): void => {
    if (node?.definitionId !== undefined) ids.push(node.definitionId)
    for (let followUp = node?.then ?? null; followUp !== null; followUp = followUp.then) ids.push(followUp.step)
  }
  const addChanges = (changes: readonly RecordedChange[] = []): void => {
    for (const change of changes) if (change.kind === "add_node") addNode(change.node)
  }
  for (const row of readRows(dbFile)) {
    if (row.aggregateId !== workflowAggregateId(sessionId)) continue
    const payload = Schema.decodeUnknownSync(RecordedControlPayload)(row.payload)
    if (row.type === "workflow.control.initialized" && payload.control) {
      for (const node of payload.control.graph.nodes) addNode(node)
      for (const { definitionId } of payload.control.attempts) ids.push(definitionId)
    }
    if (row.type === "workflow.reassessed") addChanges(payload.changes)
    if (row.type === "workflow.control.committed" && payload.event) {
      if (typeof payload.event.correctiveDefinitionId === "string") ids.push(payload.event.correctiveDefinitionId)
      addChanges(payload.event.proposal?.changes)
    }
  }
  return [...new Set(ids)].sort()
}
