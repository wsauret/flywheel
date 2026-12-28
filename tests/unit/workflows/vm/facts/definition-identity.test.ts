import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import type { AgentDefinition } from "../../../../../src/infra/definitions/agent-definition.js"
import { resolveWorkflowAgents } from "../../../../../src/workflows/definitions/agent-resolution.js"
import { recordedWorkflow, withLoadedContent } from "../../../../../src/workflows/definitions/loader.js"
import { canonicalWorkflowRecord } from "../../../../../src/workflows/schema/definition-records.js"
import { decodeWorkflowFile } from "../../../../../src/workflows/vm/admission/workflow-file.js"
import {
  buildDefinitionIdentity,
  DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
  DefinitionIdentityMigrationSchema,
  type DefinitionIdentityMigrationId,
  definitionIdentityMigrationOrder,
  definitionIdentityMigrationReason,
  definitionIdentityMismatches,
  WorkflowDefinitionDriftError,
  type DefinitionIdentity,
} from "../../../../../src/workflows/control-facts/definition-identity.js"
import { testSkill, testSkillRevision } from "../../../../helpers/skill-fixtures.js"
import type { WorkflowDefinition, WorkflowPhase } from "../../../../../src/workflows/schema/workflow-schema.js"
import { nonEmpty } from "../../../../helpers/non-empty.js"
import { loadedWorkflow } from "../../../../helpers/workflow-files.js"

const workflow = loadedWorkflow({
  id: "workflow",
  name: "Workflow",
  phases: [{ phase: "zeta", brief: "Do the zeta work.", name: "zeta", writes: [] }, { phase: "alpha", brief: "Follow the alpha method.", name: "alpha", dependencies: ["alpha"], output: { summary: "Result", fields: { plan_path: { type: "string", description: "The plan." } } }, writes: [] }],
  provenance: { layer: "project", filePath: "/one/workflow.yaml", id: "workflow" },
})

const skills = testSkillRevision([testSkill("alpha"), testSkill("zeta")])

/** The identity of `definition` resolved against the fixture skills. */
function identityOf(definition: WorkflowDefinition): DefinitionIdentity {
  return buildDefinitionIdentity(definition, resolveWorkflowAgents(definition), { skills })
}

const baseIdentity = identityOf(workflow)

/** `workflow` with its alpha phase changed by `revise`. */
function withAlpha(revise: (phase: WorkflowPhase) => WorkflowPhase): WorkflowDefinition {
  return loadedWorkflow({ ...workflow, phases: workflow.phases.map((entry) => "phase" in entry && entry.phase === "alpha" ? revise(entry) : entry) })
}

/** The step hashes of one step id. */
function stepOf(identity: DefinitionIdentity, stepId: string) {
  const step = identity.steps.find((entry) => entry.stepId === stepId)
  if (!step) throw new Error(`Identity names no step ${stepId}`)
  return step
}

describe("workflow definition identity", () => {
  it("is canonical, sorted, and path-independent", () => {
    const first = baseIdentity
    const moved = identityOf({ ...workflow, provenance: { layer: "project", filePath: "/two/workflow.yaml", id: "workflow" } })

    expect(first).toEqual(moved)
    expect(first.steps.map(({ stepId }) => stepId)).toEqual(["alpha", "zeta"])
    expect(first.graphSha256).toHaveLength(64)
    expect(first.steps.every(({ policySha256, contentSha256, outputSha256 }) =>
      [policySha256, contentSha256, outputSha256].every((hash) => hash.length === 64))).toBe(true)
    expect(first.skills.map(({ skillId }) => skillId)).toEqual(["alpha"])
  })

  it("hashes only the phases as graph identity", () => {
    const identity = baseIdentity

    const metadata = { ...workflow, name: "Renamed", description: "New description", guardrails: { max_attempts: 12 } }
    expect(identityOf(metadata).graphSha256).toBe(identity.graphSha256)
    const record = canonicalWorkflowRecord(workflow)
    const decoded = decodeWorkflowFile({
      file: "grouped.yaml",
      content: JSON.stringify({ ...record, phases: [{ section: "alpha", phases: record.phases }] }),
    })
    if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics))
    const grouped = withLoadedContent(decoded.definition, { location: undefined, provenance: workflow.provenance })
    const saved = canonicalWorkflowRecord(grouped)
    expect(record.phases.map((phase) => ({ ...phase, section: "alpha" }))).toEqual<typeof saved.phases>(saved.phases)
    const restored = recordedWorkflow(saved, workflow.provenance)
    expect(restored.phases).toEqual(saved.phases)
    expect(identityOf(restored)).toEqual(identity)
    expect(recordedWorkflow(record, workflow.provenance).phases).toEqual(workflow.phases)
    expect(identityOf({ ...workflow, phases: nonEmpty(workflow.phases.toReversed()) }).graphSha256).not.toBe(identity.graphSha256)
  })

  it("hashes the policy, content, and output of each agent record apart", () => {
    const recorded = stepOf(baseIdentity, "alpha")
    const changed = (revise: Parameters<typeof withAlpha>[0]) => {
      const step = stepOf(identityOf(withAlpha(revise)), "alpha")
      return (["policySha256", "contentSha256", "outputSha256"] as const).filter((member) => step[member] !== recorded[member])
    }

    expect(changed((step) => ({ ...step, writes: [{ id: "plan", lifetime: "transient" }] }))).toEqual(["policySha256"])
    expect(changed((step) => ({ ...step, brief: "Follow the alpha method twice." }))).toEqual(["contentSha256"])
    expect(changed((step) => ({ ...step, name: "Alpha" }))).toEqual(["policySha256", "contentSha256"])
    expect(changed((step) => ({ ...step, output: { summary: "Result", fields: { plan_path: { type: "string", description: "Where the plan is." } } } }))).toEqual(["contentSha256"])
    expect(changed((step) => ({ ...step, output: { summary: "Result", fields: { plan_path: { type: "path", description: "The plan." } } } }))).toEqual(["contentSha256", "outputSha256"])
    expect(changed((step) => ({ ...step, persona: "explorer" }))).toEqual(["policySha256"])
  })

  it("reports deterministic graph, agent, and version mismatches", () => {
    const recorded = baseIdentity
    const current = {
      ...recorded,
      graphSha256: "1".repeat(64),
      steps: recorded.steps.map((step) => step.stepId === "alpha"
        ? { ...step, policySha256: "2".repeat(64), outputSha256: "3".repeat(64) }
        : { ...step, contentSha256: "4".repeat(64) }),
      vmVersion: "3",
    }

    const changes = definitionIdentityMismatches(recorded, current)
    expect(changes.map((change) => change.component === "agent" ? `${change.definitionId}:${change.aspect}` : change.component))
      .toEqual(["graph", "alpha:policy", "alpha:output", "zeta:content", "version"])
    expect(changes).toContainEqual({ component: "version", recorded: "2", current: "3" })
  })

  it("rejects drift errors without mismatches", () => {
    expect(() => Schema.decodeUnknownSync(WorkflowDefinitionDriftError)({
      _tag: "WorkflowDefinitionDriftError",
      workflowId: "workflow",
      changes: [],
      latestSeq: 7,
    })).toThrow()
  })

  it("rejects malformed identities before comparison", () => {
    const identity = baseIdentity
    const excessIdentity = { ...identity, excess: true }
    expect(() => definitionIdentityMismatches(identity, excessIdentity)).toThrow()
    expect(() => definitionIdentityMismatches(identity, { ...identity, graphSha256: "short" })).toThrow()
  })
})

describe("workflow persona identity", () => {
  const personaWorkflow = loadedWorkflow({
    id: "workflow",
    name: "Workflow",
    phases: [{ phase: "alpha", brief: "Follow the alpha method.", name: "alpha", dependencies: ["alpha"], subagents: ["lead"], writes: [] }],
    provenance: { layer: "project", filePath: "/one/workflow.yaml", id: "workflow" },
  })
  const personaSkills = testSkillRevision([testSkill("alpha"), testSkill("implementation")])

  function persona(overrides: Partial<Extract<AgentDefinition, { kind: "persona" }>> & { name: string }): Extract<AgentDefinition, { kind: "persona" }> {
    return {
      kind: "persona",
      description: `${overrides.name} persona`,
      systemPrompt: `Act as ${overrides.name}.`,
      tools: ["read"],
      role: overrides.name,
      maxTurns: 20,
      ...overrides,
    }
  }

  function registry(...agents: readonly AgentDefinition[]): ReadonlyMap<string, AgentDefinition> {
    return new Map(agents.map((agent) => [agent.name, agent]))
  }

  const lead = persona({ name: "lead", role: "lead", subagentRoles: ["helper"] })
  const helper = persona({ name: "helper", role: "helper", requiredSkills: ["implementation"] })
  const advisor = persona({ name: "advisor", role: "advisor" })
  const agents = resolveWorkflowAgents(personaWorkflow)

  function identity(map: ReadonlyMap<string, AgentDefinition>) {
    return buildDefinitionIdentity(personaWorkflow, agents, { skills: personaSkills, personas: map })
  }

  const recorded = identity(registry(lead, helper, advisor))

  it("pins every persona a step can reach through subagent grants and the advisor default, and their packages", () => {
    expect(recorded.personas.map(({ personaName }) => personaName)).toEqual(["advisor", "helper", "lead"])
    expect(recorded.personas.every(({ sha256 }) => sha256?.length === 64)).toBe(true)
    expect(recorded.skills.map(({ skillId }) => skillId)).toEqual(["alpha", "implementation"])
  })

  it("reports drift for a changed body, tool list, or grant on a directly selected persona", () => {
    const changedDefinitions: AgentDefinition[] = [
      { ...lead, systemPrompt: "Act differently." },
      { ...lead, tools: ["read", "bash"] },
      { ...lead, subagentRoles: [] },
    ]
    for (const changed of changedDefinitions) {
      const changes = definitionIdentityMismatches(recorded, identity(registry(changed, helper, advisor)))
      expect(changes.some((change) => change.component === "persona" && change.personaName === "lead")).toBe(true)
    }
  })

  it("reports no drift when only a persona's turn cap changes", () => {
    expect(definitionIdentityMismatches(recorded, identity(registry({ ...lead, maxTurns: lead.maxTurns + 1 }, helper, advisor)))).toEqual([])
  })

  it("reports drift for a nested persona no step names directly", () => {
    const changed = identity(registry(lead, { ...helper, systemPrompt: "Assist differently." }, advisor))

    expect(definitionIdentityMismatches(recorded, changed)).toEqual([{
      component: "persona",
      personaName: "helper",
      recorded: expect.any(String),
      current: expect.any(String),
    }])
  })

  it("terminates on mutually granting personas and excludes a persona's own role", () => {
    const first = persona({ name: "first", role: "first", subagentRoles: ["second", "first"] })
    const second = persona({ name: "second", role: "second", subagentRoles: ["first"] })

    expect(identity(registry({ ...lead, subagentRoles: ["first"] }, first, second)).personas
      .map(({ personaName }) => personaName)).toEqual(["advisor", "first", "lead", "second"])
  })

  it("records an unresolvable persona name instead of reading a live registry", () => {
    expect(identity(new Map()).personas).toEqual([{ personaName: "advisor", sha256: null }, { personaName: "lead", sha256: null }])
  })
})

describe("workflow definition identity migration", () => {
  const prior = baseIdentity
  const adopted = { ...prior, skills: [...prior.skills, { skillId: "implementation", sha256: "c".repeat(64) }] }
  const migration: typeof DefinitionIdentityMigrationSchema.Type = {
    migrationId: DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
    reason: definitionIdentityMigrationReason(DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID),
    prior,
    adopted,
    evidence: definitionIdentityMismatches(prior, adopted),
  }

  it("reports the added skill as migration evidence", () => {
    expect(prior.skills.map(({ skillId }) => skillId)).toEqual(["alpha"])
    expect(migration.evidence).toEqual([{
      component: "skill", skillId: "implementation", recorded: "<missing>", current: "c".repeat(64),
    }])
  })

  it("carries the canonical empty evidence when the two identities imply no difference", () => {
    const unchanged = { ...migration, adopted: prior, evidence: [] }
    expect(definitionIdentityMismatches(prior, prior)).toEqual([])
    expect(parseMigration(unchanged)).toEqual(unchanged)
  })

  it("rejects a foreign migration id, a foreign reason, or an excess member", () => {
    expect(() => parseMigration({ ...migration, migrationId: "other-migration" })).toThrow()
    expect(() => parseMigration({ ...migration, reason: "because" })).toThrow()
    expect(() => parseMigration({ ...migration, excess: true })).toThrow()
  })

  // The stored ids of the chain in registration order. A migration that the
  // registry adds and this list omits fails the type check below.
  const chain = [
    "workflow-definition-identity-persona-budget-v1",
    "workflow-definition-identity-retired-step-scope-v1",
    "workflow-definition-identity-tool-steering-v1",
    "workflow-definition-identity-persona-prompt-switches-v1",
    "workflow-definition-identity-scenario-budget-v1",
    "workflow-definition-identity-phase-grammar-v1",
    "workflow-definition-identity-lexicon-personas-v1",
    "workflow-definition-identity-default-advisor-v1",
    "workflow-definition-identity-uat-scratchpad-v1",
    "workflow-definition-identity-family-role-grants-v1",
    "workflow-definition-identity-capability-markers-v1",
    "workflow-definition-identity-explorer-model-claim-v1",
    "workflow-definition-identity-lean-persona-text-v1",
    DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
    "workflow-definition-identity-uat-agent-runs-v1",
  ] as const satisfies readonly DefinitionIdentityMigrationId[]
  const covered: [Exclude<DefinitionIdentityMigrationId, typeof chain[number]>] extends [never] ? true : false = true

  it("admits every registered chain migration only with its own registered reason", () => {
    expect(covered).toBe(true)
    for (const id of chain) {
      const reason = definitionIdentityMigrationReason(id)
      expect(parseMigration({ ...migration, migrationId: id, reason })).toEqual({ ...migration, migrationId: id, reason })
    }
    expect(() => parseMigration({
      ...migration,
      migrationId: "workflow-definition-identity-persona-budget-v1",
    })).toThrow()
  })

  it("orders the chain by registration so a later migration never precedes an earlier one", () => {
    expect(chain.map(definitionIdentityMigrationOrder)).toEqual(chain.map((_, index) => index))
    expect(new Set(chain.map(definitionIdentityMigrationReason)).size).toBe(chain.length)
  })
})

function parseMigration(value: unknown): typeof DefinitionIdentityMigrationSchema.Type {
  return Schema.decodeUnknownSync(DefinitionIdentityMigrationSchema, { onExcessProperty: "error" })(value)
}
