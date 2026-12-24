import { Schema } from "effect"
import { DefinitionIdentityMismatchSchema, type DefinitionIdentityMismatch } from "../provenance/definition-identity-mismatch.js"
import type { AgentDefinition } from "../../infra/definitions/agent-definition.js"
import { reachableAgentNames, workflowAgentSubagents } from "../agents/subagent-reachability.js"
import type { ResolvedAgent } from "../definitions/agent-resolution.js"
import { hashContent, hashDefinition, Sha256Schema } from "../provenance/definition-hash.js"
import { canonicalAgentPolicy, canonicalWorkflowRecord, phaseStructure } from "../schema/definition-records.js"
import { skillClosureIds } from "../skills/skill-closure.js"
import { renderSkillContext } from "../skills/skill-render.js"
import type { SkillRegistryRevision } from "../skills/skill-schema.js"
import { agentRecords, type WorkflowDefinition } from "../schema/workflow-schema.js"
import type { WorkflowDefinitionChange, WorkflowDefinitionDrift } from "../../protocol/runtime/app-service-types.js"

const IdSchema = Schema.NonEmptyString

const WORKFLOW_VM_VERSION = "2" as const

/** Content identity of one agent record: three hashes, so a resume can
 *  tell an edited brief from a changed policy or a changed payload shape.
 *  `stepId` holds the record's definition id. It is a stored key of control,
 *  whose roots and adoption facts hold this identity.
 *  - `policySha256` covers what only the workflow means for this agent (refer
 *    to `canonicalAgentPolicy`).
 *  - `contentSha256` covers the brief after precedence (refer to
 *    {@link briefContentSha256}).
 *  - `outputSha256` is the output's `schemaSha256`: what a payload must look
 *    like, without descriptions. VM field reads on stored payloads depend on
 *    it, so a change to it stops the run. */
const StepIdentitySchema = Schema.Struct({
  stepId: IdSchema, // stored key of control
  policySha256: Sha256Schema,
  contentSha256: Sha256Schema,
  outputSha256: Sha256Schema,
})

/** Content identity of a skill package an agent composes, directly, through a
 *  dependency, or through a persona it can dispatch: the hash is taken over the
 *  canonical context the package renders into the prompt, not over its body
 *  alone, because the header carries version, source, resources, related ids, and
 *  the shadowed source. A package whose metadata, precedence, or resource list
 *  changed composes a different prompt, so a resumed attempt would run a
 *  different procedure. */
const SkillIdentitySchema = Schema.Struct({
  skillId: IdSchema,
  sha256: Schema.NullOr(Sha256Schema),
})

/** Content identity of one persona an agent can dispatch, directly or
 *  through the `subagentRoles` grants that persona chain. The hash is
 *  `personaIdentitySha256`. A name the registry does not resolve records a
 *  null hash. */
const PersonaIdentitySchema = Schema.Struct({
  personaName: IdSchema,
  sha256: Schema.NullOr(Sha256Schema),
})

/** The definition that a run executes: the graph, one entry for each agent
 *  record, keyed by its definition id in the stored key `stepId`, and the
 *  skills and personas the agents compose. */
export const DefinitionIdentitySchema = Schema.Struct({
  workflowDefinitionId: IdSchema,
  vmVersion: IdSchema,
  skills: Schema.Array(SkillIdentitySchema),
  personas: Schema.Array(PersonaIdentitySchema),
  graphSha256: Sha256Schema,
  steps: Schema.Array(StepIdentitySchema), // stored key of control
})

export type DefinitionIdentity = typeof DefinitionIdentitySchema.Type

/** Whether a resume may adopt `adopted` on its own: every difference is an
 *  edited method. That is a skill whose content hash changed, or an agent
 *  record whose content hash changed while its policy and output hashes
 *  stayed equal. A
 *  policy or output change shows as its own evidence entry, so it fails the
 *  test. A field description edit is therefore an ordinary method edit
 *  (PI-AGENT-015), and a field, type, or requiredness change stops the run. */
export function isContentOnlyIdentityChange(
  prior: DefinitionIdentity,
  adopted: DefinitionIdentity,
  evidence: readonly DefinitionIdentityMismatch[] = definitionIdentityMismatches(prior, adopted),
): boolean {
  if (evidence.length === 0) return false
  const present = (hash: string): boolean => hash !== MISSING
  return evidence.every((change) =>
    (change.component === "skill" || (change.component === "agent" && change.aspect === "content"))
    && present(change.recorded) && present(change.current) && change.recorded !== change.current)
}

// The next thirteen adoptions have no writer any more. Replay reads them from the runs that recorded them.

/** Persona identity stopped covering the turn cap. */
const DEFINITION_IDENTITY_PERSONA_BUDGET_MIGRATION_ID = "workflow-definition-identity-persona-budget-v1"
const DEFINITION_IDENTITY_PERSONA_BUDGET_MIGRATION_REASON =
  "Control recorded persona hashes that covered the turn cap; the session adopts the hashes of the same personas without it, because the current definitions prove the turn cap is the only difference."

/** Agent records stopped reading the retired `toolScoping` and `kind`. */
const DEFINITION_IDENTITY_RETIRED_STEP_SCOPE_MIGRATION_ID = "workflow-definition-identity-retired-step-scope-v1"
const DEFINITION_IDENTITY_RETIRED_STEP_SCOPE_MIGRATION_REASON =
  "Control recorded step policy hashes that covered the retired toolScoping and kind keys; the session adopts the hashes of the same steps without them, because every step now gets the same tools and system prompt and the current definition proves those keys are the only difference."

/** Explorer and Advisor stopped steering agents to the file tools over the shell. */
const DEFINITION_IDENTITY_TOOL_STEERING_MIGRATION_ID = "workflow-definition-identity-tool-steering-v1"
const DEFINITION_IDENTITY_TOOL_STEERING_MIGRATION_REASON =
  "Control recorded explorer and advisor personas that steered agents to the file tools over the shell; the session adopts the same personas without those clauses, because the current definitions prove the clauses are the only difference."

/** Personas stopped setting a child's stable system prompt apart with keys of their own. */
const DEFINITION_IDENTITY_PERSONA_PROMPT_SWITCHES_MIGRATION_ID = "workflow-definition-identity-persona-prompt-switches-v1"
const DEFINITION_IDENTITY_PERSONA_PROMPT_SWITCHES_MIGRATION_REASON =
  "Control recorded personas that set the retired projectContext or engineeringDoctrine keys; the session adopts the same personas without them, because every subagent now shares a workflow step's system prompt and the current definitions prove those keys are the only difference."

/** The reviewer-uat persona stopped capping a live scenario at ten minutes of wall-clock time. */
const DEFINITION_IDENTITY_SCENARIO_BUDGET_MIGRATION_ID = "workflow-definition-identity-scenario-budget-v1"
const DEFINITION_IDENTITY_SCENARIO_BUDGET_MIGRATION_REASON =
  "Control recorded a reviewer-uat persona that capped a live scenario at ten minutes of wall-clock time; the session adopts the same persona without that cap, because the current definitions prove the budget clauses are the only difference."

/** Workflows moved from the retired step grammar to the phase grammar. */
const DEFINITION_IDENTITY_PHASE_GRAMMAR_MIGRATION_ID = "workflow-definition-identity-phase-grammar-v1"
const DEFINITION_IDENTITY_PHASE_GRAMMAR_MIGRATION_REASON =
  "Control recorded the identity of a step-grammar definition; the session adopts the identity of the same definition in the phase grammar, because the identity that the last step-grammar build computes for the definition before conversion equals the recorded identity, apart from edited briefs and skills and the renamed implementation plan contract." // stored reason text

/** Explorer, reviewer-uat, and reviewer-plan-elegance moved to the workflow lexicon. */
const DEFINITION_IDENTITY_LEXICON_PERSONAS_MIGRATION_ID = "workflow-definition-identity-lexicon-personas-v1"
const DEFINITION_IDENTITY_LEXICON_PERSONAS_MIGRATION_REASON =
  "Control recorded explorer, reviewer-uat, and reviewer-plan-elegance personas whose text used the retired workflow words; the session adopts the same personas in the workflow lexicon, because the current definitions prove those words are the only difference."

/** Every agent of a workflow can dispatch the advisor without a grant, on trial (PI-AGENT-044), so identity pins
 *  the advisor for every run. */
const DEFINITION_IDENTITY_DEFAULT_ADVISOR_MIGRATION_ID = "workflow-definition-identity-default-advisor-v1"
const DEFINITION_IDENTITY_DEFAULT_ADVISOR_MIGRATION_REASON =
  "Control recorded the personas that the agents could dispatch before every agent could dispatch the advisor; the session adopts the same identity with the current advisor persona added, because the advisor is the only difference."

/** The reviewer-uat persona started to tell the reviewer to write only in its scratchpad, at literal paths. */
const DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_ID = "workflow-definition-identity-uat-scratchpad-v1"
const DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_REASON =
  "Control recorded a reviewer-uat persona without the rule that it writes only in its scratchpad at literal paths; the session adopts the same persona with that rule, because the current definitions prove the rule is the only difference."

/** A grant of a family role, such as the `reviewer` grant of the general agent, started to reach the personas of
 *  every member role. */
const DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_ID = "workflow-definition-identity-family-role-grants-v1"
const DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_REASON =
  "Control recorded the personas that the agents could dispatch while a role grant matched only the exact persona role; the session adopts the same identity with the personas that a grant reaches through their family role added, because those personas and the skills they require are the only difference."

/** Bundled personas started to carry capability markers on 2026-11-07, which persona identity covers with the
 *  bundled mark, and reviewer-uat named its fellow reviewers behind an agent-type marker on 2026-11-10, when explorer
 *  and implementer stopped pointing at general. */
const DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_ID = "workflow-definition-identity-capability-markers-v1"
const DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_REASON =
  "Control recorded bundled personas as they read before the capability-marker edits of 2026-11-07 or 2026-11-10; the session adopts the same personas as they read now, because the current definitions prove the clauses those edits rewrote and the bundled mark are the only difference."

/** The explorer persona stopped claiming that it runs on a cheaper model. */
const DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_ID = "workflow-definition-identity-explorer-model-claim-v1"
const DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_REASON =
  "Control recorded an explorer persona whose description claimed a cheaper model; the session adopts the same persona without that claim, because the current definitions prove the claim is the only difference."

/** Explorer, implementer, reviewer-mechanism, reviewer-uat, and the general agent lost text that other parts of the
 *  prompt already state, and the bundled implementation skill stopped composing implementation-planning. */
const DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID = "workflow-definition-identity-lean-persona-text-v1"
const DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_REASON =
  "Control recorded built-in agents and bundled skill dependencies as they read before the lean-prompt edit of 2026-11-14; the session adopts them as they read now, because the current definitions prove the clauses and dependencies that edit removed are the only difference."

/** The description of the reviewer-uat persona took the trigger that the `code-review` skill states, in place of one
 *  that the skill contradicts.
 *  Resume records this adoption through `personaEditAdoptions`. The id outlives that proof, because replay decodes
 *  each recorded adoption. */
export const DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID = "workflow-definition-identity-uat-review-trigger-v1"
const DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_REASON =
  "Control recorded a reviewer-uat persona whose description named a trigger that the code-review skill contradicts; the session adopts the same persona with the trigger that the skill states, because the current definitions prove that sentence is the only difference."

/** The reviewer-uat persona stopped naming workflows in its live scenario budget. Resume records this adoption through
 *  `personaEditAdoptions`, and the id outlives that proof for the same reason. */
export const DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID = "workflow-definition-identity-uat-agent-runs-v1"
const DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_REASON =
  "Control recorded a reviewer-uat persona whose live scenario budget named the agents of a workflow; the session adopts the same persona that names agent runs, because the current definitions prove that sentence is the only difference."

/** The strict ordered chain of definition-identity adoptions. Replay accepts
 * recorded adoptions only in increasing order and only once each, so a session
 * that already adopted an earlier migration can still receive a later one.
 * Append a new migration at the end and never reorder or remove one: a recorded
 * fact names its position in the chain by id alone. */
const DEFINITION_IDENTITY_MIGRATIONS = [
  { id: DEFINITION_IDENTITY_PERSONA_BUDGET_MIGRATION_ID, reason: DEFINITION_IDENTITY_PERSONA_BUDGET_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_RETIRED_STEP_SCOPE_MIGRATION_ID, reason: DEFINITION_IDENTITY_RETIRED_STEP_SCOPE_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_TOOL_STEERING_MIGRATION_ID, reason: DEFINITION_IDENTITY_TOOL_STEERING_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_PERSONA_PROMPT_SWITCHES_MIGRATION_ID, reason: DEFINITION_IDENTITY_PERSONA_PROMPT_SWITCHES_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_SCENARIO_BUDGET_MIGRATION_ID, reason: DEFINITION_IDENTITY_SCENARIO_BUDGET_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_PHASE_GRAMMAR_MIGRATION_ID, reason: DEFINITION_IDENTITY_PHASE_GRAMMAR_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_LEXICON_PERSONAS_MIGRATION_ID, reason: DEFINITION_IDENTITY_LEXICON_PERSONAS_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_DEFAULT_ADVISOR_MIGRATION_ID, reason: DEFINITION_IDENTITY_DEFAULT_ADVISOR_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_ID, reason: DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_ID, reason: DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_ID, reason: DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_ID, reason: DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID, reason: DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID, reason: DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_REASON },
  { id: DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID, reason: DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_REASON },
] as const

export type DefinitionIdentityMigrationId = typeof DEFINITION_IDENTITY_MIGRATIONS[number]["id"]

const MIGRATION_REASONS: ReadonlyMap<string, string> = new Map(
  DEFINITION_IDENTITY_MIGRATIONS.map(({ id, reason }) => [id, reason]),
)

/** Position of one registered migration in the chain. Replay compares positions
 *  to reject a repeated or out-of-order adoption; the id is decoded against the
 *  registry before its order is read, so an unregistered id cannot reach here. */
export function definitionIdentityMigrationOrder(migrationId: DefinitionIdentityMigrationId): number {
  return DEFINITION_IDENTITY_MIGRATIONS.findIndex(({ id }) => id === migrationId)
}

/** The reason one registered migration states. The recorded fact carries it, so
 *  a reader of the store learns what was adopted without a build of Flywheel. */
export function definitionIdentityMigrationReason(migrationId: DefinitionIdentityMigrationId): string {
  const reason = MIGRATION_REASONS.get(migrationId)
  if (reason === undefined) throw new Error(`Unregistered definition identity migration "${migrationId}"`)
  return reason
}

export const DefinitionIdentityMigrationSchema = Schema.Struct({
  migrationId: Schema.Literals(DEFINITION_IDENTITY_MIGRATIONS.map(({ id }) => id)),
  reason: Schema.NonEmptyString,
  prior: DefinitionIdentitySchema,
  adopted: DefinitionIdentitySchema,
  evidence: Schema.Array(DefinitionIdentityMismatchSchema),
}).check(Schema.makeFilter((payload) =>
  payload.reason === MIGRATION_REASONS.get(payload.migrationId)
  || `reason must be the registered reason of migration "${payload.migrationId}"`))
export type DefinitionIdentityMigration = typeof DefinitionIdentityMigrationSchema.Type

export class WorkflowDefinitionDriftError extends Schema.TaggedError<WorkflowDefinitionDriftError>()(
  "WorkflowDefinitionDriftError",
  {
    workflowId: IdSchema,
    changes: Schema.NonEmptyArray(DefinitionIdentityMismatchSchema),
    latestSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  },
) {}

/** A drift rejection as the published contract states it: which parts
 *  changed, by kind and id, without the content hashes that prove it. */
export function publishedDefinitionDrift(workflowId: string, changes: readonly DefinitionIdentityMismatch[]): WorkflowDefinitionDrift {
  return { workflowDefinitionId: workflowId, changes: changes.map(publishedDefinitionChange) }
}

function publishedDefinitionChange(change: DefinitionIdentityMismatch): WorkflowDefinitionChange {
  switch (change.component) {
    case "graph":
    case "version": return { component: change.component }
    case "agent": return { component: "agent", id: change.definitionId, aspect: change.aspect }
    case "skill": return { component: change.component, id: change.skillId }
    case "persona": return { component: change.component, id: change.personaName }
  }
}

export interface DefinitionIdentityOptions {
  /** Revision the composed skill context is hashed from. The caller's registry
   *  owns it; identity is never derived from a live registry read. */
  readonly skills: SkillRegistryRevision
  /** Personas an agent can dispatch, resolved from the same registry
   *  the dispatch uses. An absent map records every selected persona as
   *  unresolved; no consumer may fall back to a live registry read, because a
   *  read taken from the process working directory would pin a different
   *  project's personas. */
  readonly personas?: ReadonlyMap<string, AgentDefinition>
}

export interface DefinitionIdentityVersionOverride {
  readonly vmVersion: string
}

/** The graph hash of one workflow: the hash of its phase structure (refer
 *  to `phaseStructure`). A workflow with an input contract hashes the
 *  structure together with the contract's schema hash, because the contract
 *  decides which launches it admits and which lists a phase over the launch
 *  input reads. A change to the contract is a graph drift; a change to its
 *  descriptions or examples is not. */
function graphSha256(workflow: WorkflowDefinition): string {
  const contract = workflow.inputContract
  const phases = phaseStructure(workflow.phases)
  return hashDefinition(contract === null ? { phases } : { phases, input: contract.schemaSha256 }).sha256
}

/** The content hash of one agent's brief (refer to the `contentSha256` of
 *  {@link StepIdentitySchema}): the brief id, the effective name, the
 *  description, the dependencies, the personas it may dispatch, the body
 *  with every reference expanded, and the canonical output. */
function briefContentSha256(agent: ResolvedAgent): string {
  return hashDefinition({
    contentId: agent.briefId, // stored hash key: a new key would change every brief hash
    name: agent.name,
    description: agent.description,
    dependencies: agent.dependencies,
    agents: agent.subagents,
    body: agent.body,
    output: agent.output.canonical,
  }).sha256
}

/** The skills and personas that a set of agents composes, each with its
 *  hash. Dispatch reachability decides the personas, not the agents' own
 *  lists: a persona that an agent can dispatch, or that runs an agent,
 *  composes its grantees' prompts too, so every persona the run can reach
 *  participates in identity and contributes its required packages. */
function composedIdentity(
  workflowId: string,
  agents: readonly Pick<ResolvedAgent, "subagents" | "persona" | "dependencies">[],
  options: DefinitionIdentityOptions,
): Pick<DefinitionIdentity, "skills" | "personas"> {
  const personas: ReadonlyMap<string, AgentDefinition> = options.personas ?? new Map()
  const personaNames = reachableAgentNames(agents.flatMap(({ subagents, persona }) => persona === undefined ? subagents : [persona, ...subagents]), personas)
  const personaSkillIds = personaNames.flatMap((name) => {
    const persona = personas.get(name)
    return persona?.kind === "persona" ? persona.requiredSkills ?? [] : []
  })
  const { skills } = options
  // One closure resolver serves prompt assembly and identity alike, so the
  // packages a worker reads are exactly the packages this contract pins.
  const skillIds = [...new Set(skillClosureIds(
    [...agents.flatMap(({ dependencies }) => dependencies), ...personaSkillIds],
    skills,
    `Workflow "${workflowId}"`,
  ))].sort()
  return {
    skills: skillIds.map((skillId) => {
      const skill = skills.skills.get(skillId)
      return { skillId, sha256: skill ? hashContent(renderSkillContext(skill)).sha256 : null }
    }),
    personas: personaNames.map((personaName) => {
      const persona = personas.get(personaName)
      return { personaName, sha256: persona ? personaIdentitySha256(persona) : null }
    }),
  }
}

/** The identity of one phase grammar definition: its graph, one entry for
 *  each agent record keyed by its definition id, and the skills and
 *  personas its agents compose. */
export function buildDefinitionIdentity(
  workflow: WorkflowDefinition,
  agents: ReadonlyMap<string, ResolvedAgent>,
  options: DefinitionIdentityOptions,
  versionOverride?: DefinitionIdentityVersionOverride,
): DefinitionIdentity {
  const canonicalWorkflow = canonicalWorkflowRecord(workflow)
  const records = agentRecords(canonicalWorkflow)
  const entries = [...agents.values()]
    .sort((left, right) => left.definitionId.localeCompare(right.definitionId))
    .map((agent) => {
      const record = records.get(agent.definitionId)
      if (!record) throw new Error(`Workflow "${workflow.id}" identity references unknown agent: ${agent.definitionId}`)
      return {
        stepId: agent.definitionId, // stored key of control
        policySha256: hashDefinition(canonicalAgentPolicy(record)).sha256,
        contentSha256: briefContentSha256(agent),
        outputSha256: agent.output.schemaSha256,
      }
    })
  return Schema.decodeUnknownSync(DefinitionIdentitySchema, { onExcessProperty: "error" })({
    workflowDefinitionId: canonicalWorkflow.id,
    graphSha256: graphSha256(workflow),
    vmVersion: versionOverride?.vmVersion ?? WORKFLOW_VM_VERSION,
    steps: entries, // stored key of control
    // Identity pins every persona that dispatch can reach, so each agent composes what it may dispatch, not only
    // its authored list.
    ...composedIdentity(workflow.id, dispatchingAgents(agents), options),
  })
}

/** The agents of a workflow as its identity composes them: each with the personas its record may dispatch (refer to
 *  `workflowAgentSubagents`), not only its authored list. */
function dispatchingAgents(agents: ReadonlyMap<string, ResolvedAgent>): readonly ResolvedAgent[] {
  return [...agents.values()].map((agent) => ({ ...agent, subagents: workflowAgentSubagents(agent) }))
}

/** The identity hash of one persona. It covers every field that shapes what
 *  the dispatch does - kind, name, description, system prompt, tools, role,
 *  grants, required packages, and the bundled mark that decides whether its
 *  capability markers render - so an edited persona body, a widened tool
 *  list, a new grant, or an override of a bundled persona reports as definition
 *  drift instead of running as a silently different procedure. The turn cap
 *  is left out: it is an execution budget, so a paused run resumes under a
 *  changed budget with the same procedure. */
export function personaIdentitySha256(persona: AgentDefinition): string {
  const { maxTurns: _budget, ...procedure } = persona
  return hashDefinition(procedure).sha256
}

const MISSING = "<missing>"

export function definitionIdentityMismatches(
  recorded: DefinitionIdentity,
  current: DefinitionIdentity,
): readonly DefinitionIdentityMismatch[] {
  const previous = parseDefinitionIdentity(recorded)
  const next = parseDefinitionIdentity(current)
  const changes: DefinitionIdentityMismatch[] = []
  if (previous.workflowDefinitionId !== next.workflowDefinitionId || previous.graphSha256 !== next.graphSha256) {
    changes.push({ component: "graph", definitionId: next.workflowDefinitionId, recorded: previous.graphSha256, current: next.graphSha256 })
  }
  changes.push(...agentMismatches(previous, next))
  if (previous.vmVersion !== next.vmVersion) {
    changes.push({ component: "version", recorded: previous.vmVersion, current: next.vmVersion })
  }
  compareRecords(previous.skills, next.skills, ({ skillId }) => skillId, (skillId, oldHash, newHash) => {
    changes.push({ component: "skill", skillId, recorded: oldHash, current: newHash })
  }, ({ sha256 }) => sha256 ?? MISSING)
  compareRecords(previous.personas, next.personas, ({ personaName }) => personaName, (personaName, oldHash, newHash) => {
    changes.push({ component: "persona", personaName, recorded: oldHash, current: newHash })
  }, ({ sha256 }) => sha256 ?? MISSING)
  return changes
}

/** The changed aspects of each agent record, grouped by record. */
function agentMismatches(previous: DefinitionIdentity, next: DefinitionIdentity): readonly DefinitionIdentityMismatch[] {
  const changes: Extract<DefinitionIdentityMismatch, { component: "agent" }>[] = []
  for (const aspect of ["policy", "content", "output"] as const) {
    const member = `${aspect}Sha256` as const
    compareRecords(recordsOf(previous), recordsOf(next), ({ definitionId }) => definitionId, (definitionId, oldHash, newHash) => {
      changes.push({ component: "agent", definitionId, aspect, recorded: oldHash, current: newHash })
    }, (record) => record[member])
  }
  return changes.sort((left, right) => left.definitionId.localeCompare(right.definitionId))
}

/** The record hashes of an identity, each named by its definition id. */
function recordsOf(identity: DefinitionIdentity) {
  return identity.steps.map(({ stepId, ...hashes }) => ({ definitionId: stepId, ...hashes })) // stored keys of control
}

function parseDefinitionIdentity(value: unknown): DefinitionIdentity {
  return Schema.decodeUnknownSync(DefinitionIdentitySchema, { onExcessProperty: "error" })(value)
}

function compareRecords<T>(
  recorded: readonly T[],
  current: readonly T[],
  key: (record: T) => string,
  mismatch: (id: string, recorded: string, current: string) => void,
  value: (record: T) => string,
): void {
  const previous = new Map(recorded.map((record) => [key(record), value(record)]))
  const next = new Map(current.map((record) => [key(record), value(record)]))
  for (const id of [...new Set([...previous.keys(), ...next.keys()])].sort()) {
    const oldValue = previous.get(id) ?? MISSING
    const newValue = next.get(id) ?? MISSING
    if (oldValue !== newValue) mismatch(id, oldValue, newValue)
  }
}
