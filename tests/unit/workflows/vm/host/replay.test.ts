import { describe, expect, it } from "bun:test"
import type { AsyncEventWriter, GuardedEventStoreAppend, StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { compileWorkflowControl } from "../../../../../src/workflows/vm/compile/compile.js"
import type { AgentDefinition } from "../../../../../src/infra/definitions/agent-definition.js"
import {
  buildDefinitionIdentity,
  DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_ID,
  DEFINITION_IDENTITY_CONTEXT_MIGRATION_ID,
  DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_ID,
  DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_ID,
  DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID,
  DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
  DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_ID,
  personaIdentitySha256,
  WorkflowDefinitionDriftError,
  type DefinitionIdentity,
  type DefinitionIdentityVersionOverride,
} from "../../../../../src/workflows/control-facts/definition-identity.js"
import { continueWorkflowReplay, type WorkflowReplayDeps } from "../../../../../src/workflows/vm/host/replay.js"
import type { WorkflowEvent } from "../../../../../src/workflows/control-facts/events.js"
import { foldWorkflowControl } from "../../../../../src/workflows/vm/recovery/fact-fold.js"
import { atCapabilityMarkers, atCapabilityTextBase, beforeExplorerModelClaim, beforeLeanPersonaText, beforeUatReviewTrigger, beforeUatScratchpadRule } from "../../../orchestration/workspace-state/migrations/_bundled-persona-history.js"
import { recoverWorkflowControl } from "../../../../../src/workflows/vm/recovery/recovery.js"
import { buildWorkflowControlInitializedFact, buildDefinitionIdentityMigratedFact } from "../../../../../src/workflows/control-facts/family.js"
import { parseWorkflowSessionFact, type WorkflowSessionFact } from "../../../../../src/workflows/vm/facts/session-facts.js"
import { initializeWorkflow, transitionDecodedWorkflow } from "../../../../../src/workflows/vm/control/transition.js"
import { resolveWorkflowAgents } from "../../../../../src/workflows/definitions/agent-resolution.js"
import { testSkill, testSkillRevision, withTestExternalSkills } from "../../../../helpers/skill-fixtures.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { loadedWorkflow } from "../../../../helpers/workflow-files.js"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"

/** One phase that composes the `work` package. */
const workPhase = { phase: "work", brief: "Follow the work method.", name: "Work", dependencies: ["work"], writes: [] }
const workflow = loadedWorkflow({
  id: "workflow",
  name: "Workflow",
  phases: [workPhase],
})
const skills = testSkillRevision([testSkill("work", { name: "Work" })])
const bindings = resolveWorkflowAgents(workflow)

/** The package as it reads today: taking a dependency changes both its own
 *  rendered hash and the identity's skill closure, which is the drift a legacy
 *  session records none of. */
const dependentSkills = testSkillRevision([testSkill("work", { name: "Work", dependencies: ["implementation"] }), testSkill("implementation")])

function storedFact(fact: WorkflowSessionFact, seq: number): StoredFact {
  return {
    id: `event-${seq}`,
    position: seq + 1,
    seq,
    aggregateId: "session:session",
    sessionId: "session",
    timestamp: 10,
    type: fact.type,
    version: fact.version,
    actor: fact.actor,
    payload: fact.payload,
  }
}

function writer(appends: GuardedEventStoreAppend[]): AsyncEventWriter {
  return refusingEventWriter({
    append: async (event) => {
      appends.push(event)
      return { ...event, id: `diagnostic-${appends.length}`, position: appends.length, seq: appends.length - 1 }
    },
    appendBatch: async () => { throw new Error("replay must not commit batches") },
    appendGuarded: async (event) => {
      appends.push(event)
      const { expectedSeq, ...persisted } = event
      return { kind: "stored", events: [{ ...persisted, id: `diagnostic-${appends.length}`, position: appends.length, seq: expectedSeq ?? appends.length - 1 }] }
    },
    appendBatchGuarded: async () => { throw new Error("replay must not commit guarded batches") },
    pruneSupersededEvents: async () => 0,
  })
}

function deps(
  appends: GuardedEventStoreAppend[],
  selectedSkills = skills,
  personas: ReadonlyMap<string, AgentDefinition> = new Map(),
  selectedWorkflow = workflow,
) {
  const captured = repoDefinitions().captureRevision()
  return {
    sessionId: "session",
    writer: writer(appends),
    definitionRevision: Object.freeze({
      ...captured,
      skills: selectedSkills,
      personas,
    }),
    workflow: selectedWorkflow,
    now: () => 10,
  }
}

/** Replays `facts` as a resumed run does: strict recovery of control, then
 *  the definition identity check and one event. */
async function replayFromFacts(facts: readonly StoredFact[], event: WorkflowEvent, replayDeps: WorkflowReplayDeps, identityOverride?: DefinitionIdentityVersionOverride) {
  const plan = recoverWorkflowControl(facts)
  if (!plan.executable) throw new Error(`The run does not replay: ${plan.reasons.map(({ kind }) => kind).join(", ")}`)
  return continueWorkflowReplay(plan.control, event, replayDeps, identityOverride)
}

describe("workflow fact replay", () => {
  it("strictly folds committed facts into a fresh machine before the next pure transition", async () => {
    const initialized = buildWorkflowControlInitializedFact(
      compileWorkflowControl(workflow, bindings, { skills }),
    )
    const committed = initialized.payload.control
    const paused = transitionDecodedWorkflow(initializeWorkflow(committed).state, {
      type: "PAUSE", reason: "operator",
    })
    if (paused.command.kind !== "commit" || !paused.state.context.pending) throw new Error("Pause must propose a commit")

    const result = await replayFromFacts(
      [
        storedFact(initialized, 0),
        ...paused.command.proposal.facts.map((fact, index) => storedFact(fact, index + 1)),
      ],
      { type: "RESUME", readers: {} },
      deps([]),
    )

    expect(result.state.lifecycle).toBe("awaiting_commit")
    expect(result.state.context.committed).toEqual(paused.state.context.pending.proposedCommitted)
    expect(result.state.context.pending?.previousCommitted).toEqual(paused.state.context.pending.proposedCommitted)
    expect(result.command.kind).toBe("commit")
  })

  it("reads a stored companion by its type and position, so its unreadable body does not stop the run", async () => {
    const initialized = buildWorkflowControlInitializedFact(
      compileWorkflowControl(workflow, bindings, { skills }),
    )
    const malformedQueueFact = {
      ...storedFact(initialized, 1),
      type: "queue.state.changed",
      payload: {},
    }

    const result = await replayFromFacts([storedFact(initialized, 0), malformedQueueFact], { type: "START" }, deps([]))
    expect(result.command.kind).toBe("commit")
    // A batch that no store positioned is a current write, so every body
    // still parses strictly.
    expect(() => foldWorkflowControl(null, [initialized, { type: "queue.state.changed", version: 1, actor: "flywheel", payload: {} }])).toThrow()
  })

  it("plans typed paused recovery without mixing malformed control", () => {
    const initialized = buildWorkflowControlInitializedFact(
      compileWorkflowControl(workflow, bindings, { skills }),
    )
    const malformed = { ...storedFact(initialized, 0), payload: { broken: true } }

    expect(recoverWorkflowControl([malformed])).toMatchObject({
      kind: "recovery",
      executable: false,
      status: "paused",
      reasons: [{ kind: "malformed_fact", seq: 0 }],
    })
    expect(recoverWorkflowControl([])).toMatchObject({
      kind: "recovery",
      executable: false,
      reasons: [{ kind: "missing_root" }],
    })
  })

  it("records definition drift and throws before calculating a transition", async () => {
    const initialized = buildWorkflowControlInitializedFact(
      compileWorkflowControl(workflow, bindings, { skills }),
    )
    const appends: GuardedEventStoreAppend[] = []
    const trailing = parseWorkflowSessionFact({
      type: "queue.deleted", version: 1, actor: "flywheel", payload: {},
    })

    await expect(replayFromFacts(
      [storedFact(initialized, 0), storedFact(trailing, 1)],
      { type: "START" },
      deps(appends),
      { vmVersion: "3" },
    )).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)

    expect(appends).toHaveLength(1)
    expect(appends[0]).toMatchObject({
      aggregateId: "workflow:session",
      sessionId: "session",
      timestamp: 10,
      type: "definition.drift_rejected",
      version: 1,
      actor: "flywheel",
      payload: {
        workflowId: "workflow",
        latestSeq: 2,
        changes: [{ component: "version", recorded: "2", current: "3" }],
      },
    })
  })

  it("adopts the recorded legacy no-skills migration and reports later drift against that identity", async () => {
    const { adopted, facts } = legacyAdoption()
    const appends: GuardedEventStoreAppend[] = []
    const replayDeps = deps(appends, dependentSkills)

    const result = await replayFromFacts(facts, { type: "START" }, replayDeps)

    expect(appends).toEqual([])
    expect(result.state.context.committed.definitionIdentity).toEqual(adopted)

    await expect(replayFromFacts(
      facts,
      { type: "START" },
      replayDeps,
      { vmVersion: "3" },
    )).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)

    expect(appends).toHaveLength(1)
    expect(appends[0]).toMatchObject({
      type: "definition.drift_rejected",
      payload: {
        workflowId: "workflow",
        latestSeq: 2,
        changes: [{ component: "version", recorded: "2", current: "3" }],
      },
    })
  })

  it("reports a run recorded before v0.1.3, whose identity names no default advisor, as drift", async () => {
    const advisor = repoDefinitions().captureRevision().personas.get("advisor")
    if (!advisor) throw new Error("Expected the bundled advisor")
    const personas = new Map<string, AgentDefinition>([["advisor", advisor]])
    const compiled = compileWorkflowControl(workflow, bindings, { skills, personas })
    const appends: GuardedEventStoreAppend[] = []

    await expect(replayFromFacts(pausedFacts(compiled, { ...compiled.definitionIdentity, personas: [] }), { type: "RESUME", readers: {} }, deps(appends, skills, personas))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(appends).toMatchObject([{ type: "definition.drift_rejected", payload: { changes: [{ component: "persona", personaName: "advisor" }] } }])
  })

  it("adopts the reviewer that a grant of its family role reaches for a run recorded before family roles once, and still reports a later reviewer edit as drift", async () => {
    const { reviewer, personas, reviewSkills } = familyReview()
    const compiled = compileWorkflowControl(generalWorkflow, resolveWorkflowAgents(generalWorkflow), { skills: reviewSkills, personas })
    expect(compiled.definitionIdentity.personas.map(({ personaName }) => personaName)).toContain("reviewer-code-quality")
    const facts = pausedFacts(compiled, {
      ...compiled.definitionIdentity,
      personas: compiled.definitionIdentity.personas.filter(({ personaName }) => personaName !== "reviewer-code-quality"),
      skills: compiled.definitionIdentity.skills.filter(({ skillId }) => skillId === "work"),
    })

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, reviewSkills, personas, generalWorkflow))
    expect(appends).toHaveLength(1)
    expect(appends[0]).toMatchObject({ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_FAMILY_ROLE_GRANTS_MIGRATION_ID } })
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)

    const [adoption] = appends
    if (!adoption) throw new Error("Expected the family grant adoption")
    const { expectedSeq: _expectedSeq, ...persisted } = adoption
    const adopted = [...facts, { ...persisted, id: "adoption", position: facts.length + 1, seq: facts.length }]
    const resumedAgain: GuardedEventStoreAppend[] = []
    await replayFromFacts(adopted, { type: "RESUME", readers: {} }, deps(resumedAgain, reviewSkills, personas, generalWorkflow))
    expect(resumedAgain).toEqual([])

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set("reviewer-code-quality", { ...reviewer, description: `${reviewer.description} Edited.` })
    await expect(replayFromFacts(adopted, { type: "RESUME", readers: {} }, deps(rejected, reviewSkills, edited, generalWorkflow))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected[0]).toMatchObject({ payload: { changes: [{ component: "persona", personaName: "reviewer-code-quality" }] } })
  })

  it("reports a family reviewer added after a run that the current build paused as drift, and records no family adoption", async () => {
    const { reviewer, personas, reviewSkills } = familyReview()
    const compiled = compileWorkflowControl(generalWorkflow, resolveWorkflowAgents(generalWorkflow), { skills: reviewSkills, personas })
    const facts = pausedFacts(compiled, compiled.definitionIdentity)
    const added = new Map(personas).set("project-security", { ...reviewer, name: "project-security", role: "reviewer-security", requiredSkills: [] })

    const rejected: GuardedEventStoreAppend[] = []
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, reviewSkills, added, generalWorkflow))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
    expect(rejected[0]).toMatchObject({ payload: { changes: [{ component: "persona", personaName: "project-security" }] } })
  })

  it("adopts the reviewer-uat hash recorded before its scratchpad rule, and keeps any other change as drift", async () => {
    const uat = repoDefinitions().captureRevision().personas.get("reviewer-uat")
    if (!uat) throw new Error("Expected the bundled reviewer-uat")
    const workflowWithUat = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: ["reviewer-uat"] }] })
    const personas = new Map<string, AgentDefinition>([["reviewer-uat", uat]])
    const uatSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("uat")])
    const compiled = compileWorkflowControl(workflowWithUat, resolveWorkflowAgents(workflowWithUat), { skills: uatSkills, personas })
    const recordedSha256 = personaIdentitySha256(beforeUatScratchpadRule(beforeLeanPersonaText(uat)))
    const recorded = { ...compiled.definitionIdentity, personas: compiled.definitionIdentity.personas.map((entry) => entry.personaName === "reviewer-uat" ? { ...entry, sha256: recordedSha256 } : entry) }
    const initialized = buildWorkflowControlInitializedFact({ ...compiled, definitionIdentity: recorded })
    const paused = transitionDecodedWorkflow(initializeWorkflow(initialized.payload.control).state, { type: "PAUSE", reason: "operator" })
    if (paused.command.kind !== "commit") throw new Error("Pause must propose a commit")
    const facts = [storedFact(initialized, 0), ...paused.command.proposal.facts.map((fact, index) => storedFact(fact, index + 1))]

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, uatSkills, personas, workflowWithUat))
    expect(appends).toHaveLength(1)
    expect(appends[0]).toMatchObject({ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_UAT_SCRATCHPAD_MIGRATION_ID } })
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set("reviewer-uat", { ...uat, description: `${uat.description} Edited.` })
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, uatSkills, edited, workflowWithUat))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })

  it.each([
    ["ship", "before its capability markers of 2026-11-07", atCapabilityTextBase],
    ["reviewer-uat", "before its capability markers of 2026-11-07", atCapabilityTextBase],
    ["reviewer-uat", "between its capability markers and its agent-type marker", atCapabilityMarkers],
    ["explorer", "before its capability markers of 2026-11-07", atCapabilityTextBase],
    ["explorer", "while it still pointed at general after its capability markers", atCapabilityMarkers],
    ["implementer", "before its capability markers of 2026-11-07", atCapabilityTextBase],
    ["implementer", "while it still pointed at general after its capability markers", atCapabilityMarkers],
  ] as const)("adopts the %s hash recorded %s on the current personas once, and keeps any other change as drift", async (name, _era, recordedForm) => {
    const persona = repoDefinitions().captureRevision().personas.get(name)
    if (!persona) throw new Error(`Expected the bundled ${name}`)
    const workflowWithPersona = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: [name] }] })
    const personas = new Map<string, AgentDefinition>([[name, persona]])
    const eraSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("uat"), testSkill("implementation"), testSkill("ship")])
    const compiled = compileWorkflowControl(workflowWithPersona, resolveWorkflowAgents(workflowWithPersona), { skills: eraSkills, personas })
    const recordedSha256 = personaIdentitySha256(recordedForm(persona))
    expect(recordedSha256).not.toBe(personaIdentitySha256(persona))
    const facts = pausedFacts(compiled, { ...compiled.definitionIdentity, personas: compiled.definitionIdentity.personas.map((entry) => entry.personaName === name ? { ...entry, sha256: recordedSha256 } : entry) })

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, eraSkills, personas, workflowWithPersona))
    expect(appends).toMatchObject([{ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_CAPABILITY_MARKERS_MIGRATION_ID } }])
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set(name, { ...persona, description: `${persona.description} Edited.` })
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, eraSkills, edited, workflowWithPersona))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })

  it("adopts the explorer hash recorded while its description claimed a cheaper model, and keeps any other change as drift", async () => {
    const explorer = repoDefinitions().captureRevision().personas.get("explorer")
    if (!explorer) throw new Error("Expected the bundled explorer")
    const workflowWithExplorer = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: ["explorer"] }] })
    const personas = new Map<string, AgentDefinition>([["explorer", explorer]])
    const compiled = compileWorkflowControl(workflowWithExplorer, resolveWorkflowAgents(workflowWithExplorer), { skills, personas })
    const facts = pausedFacts(compiled, withRecordedExplorer(compiled.definitionIdentity, personaIdentitySha256(beforeExplorerModelClaim(beforeLeanPersonaText(explorer)))))

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, skills, personas, workflowWithExplorer))
    expect(appends).toMatchObject([{ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_EXPLORER_MODEL_CLAIM_MIGRATION_ID } }])
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set("explorer", { ...explorer, description: `${explorer.description} Edited.` })
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, skills, edited, workflowWithExplorer))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })

  it.each(["explorer", "implementer", "reviewer-mechanism", "reviewer-uat", "general"] as const)("adopts the %s hash recorded before the lean-prompt edit once, and keeps any other change as drift", async (name) => {
    const agent = repoDefinitions().captureRevision().personas.get(name)
    if (!agent) throw new Error(`Expected the built-in ${name}`)
    const workflowWithAgent = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: [name] }] })
    const personas = new Map<string, AgentDefinition>([[name, agent]])
    const leanSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("uat"), testSkill("implementation"), testSkill("mechanism-verification")])
    const compiled = compileWorkflowControl(workflowWithAgent, resolveWorkflowAgents(workflowWithAgent), { skills: leanSkills, personas })
    const recordedSha256 = personaIdentitySha256(beforeLeanPersonaText(agent))
    expect(recordedSha256).not.toBe(personaIdentitySha256(agent))
    const facts = pausedFacts(compiled, { ...compiled.definitionIdentity, personas: compiled.definitionIdentity.personas.map((entry) => entry.personaName === name ? { ...entry, sha256: recordedSha256 } : entry) })

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, leanSkills, personas, workflowWithAgent))
    expect(appends).toMatchObject([{ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID } }])
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set(name, { ...agent, description: `${agent.description} Edited.` })
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, leanSkills, edited, workflowWithAgent))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })

  it("adopts the reviewer-uat hash recorded with its earlier trigger sentence once, and keeps any other change as drift", async () => {
    const uat = repoDefinitions().captureRevision().personas.get("reviewer-uat")
    if (!uat) throw new Error("Expected the bundled reviewer-uat")
    const workflowWithUat = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: ["reviewer-uat"] }] })
    const personas = new Map<string, AgentDefinition>([["reviewer-uat", uat]])
    const uatSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("uat")])
    const compiled = compileWorkflowControl(workflowWithUat, resolveWorkflowAgents(workflowWithUat), { skills: uatSkills, personas })
    const recordedSha256 = personaIdentitySha256(beforeUatReviewTrigger(uat))
    expect(recordedSha256).not.toBe(personaIdentitySha256(uat))
    const facts = pausedFacts(compiled, { ...compiled.definitionIdentity, personas: compiled.definitionIdentity.personas.map((entry) => entry.personaName === "reviewer-uat" ? { ...entry, sha256: recordedSha256 } : entry) })

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, uatSkills, personas, workflowWithUat))
    expect(appends).toMatchObject([{ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID } }])
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)
    const adoptions = appends.map(({ expectedSeq: _expectedSeq, ...persisted }, index) => ({ ...persisted, id: `adoption-${index}`, position: facts.length + index + 1, seq: facts.length + index }))
    const resumedAgain: GuardedEventStoreAppend[] = []
    await replayFromFacts([...facts, ...adoptions], { type: "RESUME", readers: {} }, deps(resumedAgain, uatSkills, personas, workflowWithUat))
    expect(resumedAgain).toEqual([])

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set("reviewer-uat", { ...uat, description: `${uat.description} Edited.` })
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, uatSkills, edited, workflowWithUat))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })

  it("drops implementation-planning that a run composed through the bundled implementation skill before the lean-prompt edit once, and keeps it as drift for another implementation", async () => {
    const planning = testSkill("implementation-planning")
    const leanSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("implementation"), planning])
    const workflowWithImplementation = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, dependencies: ["work", "implementation"] }] })
    const compiled = compileWorkflowControl(workflowWithImplementation, resolveWorkflowAgents(workflowWithImplementation), { skills: leanSkills })
    expect(compiled.definitionIdentity.skills.map(({ skillId }) => skillId)).not.toContain("implementation-planning")
    const recorded = { ...compiled.definitionIdentity, skills: [...compiled.definitionIdentity.skills, { skillId: "implementation-planning", sha256: "a".repeat(64) }] }
    const facts = pausedFacts(compiled, recorded)

    const appends: GuardedEventStoreAppend[] = []
    const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, leanSkills, new Map(), workflowWithImplementation))
    expect(appends).toMatchObject([{ type: "workflow.definition_identity.migrated", payload: { migrationId: DEFINITION_IDENTITY_LEAN_PERSONA_TEXT_MIGRATION_ID } }])
    expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)

    const rejected: GuardedEventStoreAppend[] = []
    const external = withTestExternalSkills(leanSkills, ["implementation"])
    await expect(replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(rejected, external, new Map(), workflowWithImplementation))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })
})

/** `identity` with the explorer hash a paused build recorded. The other entries stay: the advisor default is
 *  unresolved in these fixtures, so its entry equals an absent one. */
function withRecordedExplorer(identity: DefinitionIdentity, sha256: string): DefinitionIdentity {
  return { ...identity, personas: identity.personas.map((entry) => entry.personaName === "explorer" ? { ...entry, sha256 } : entry) }
}

/** The work phase, able to dispatch the general agent, whose `reviewer` grant covers the reviewer family. */
const generalWorkflow = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: ["general"] }] })

/** The general agent and one family reviewer: a project override of reviewer-code-quality that requires a skill, so
 *  a run recorded before family roles pinned neither the reviewer nor its skill. */
function familyReview() {
  const repo = repoDefinitions().captureRevision().personas
  const general = repo.get("general")
  const bundled = repo.get("reviewer-code-quality")
  if (!general || bundled?.kind !== "persona") throw new Error("Expected the bundled general agent and reviewer-code-quality")
  const reviewer = { ...bundled, requiredSkills: ["implementation"] }
  const personas = new Map<string, AgentDefinition>([["general", general], ["reviewer-code-quality", reviewer]])
  const reviewSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("implementation")])
  return { general, reviewer, personas, reviewSkills }
}

/** The facts of a session that `compiled` initialized with `definitionIdentity` recorded, then paused. */
function pausedFacts(compiled: ReturnType<typeof compileWorkflowControl>, definitionIdentity: DefinitionIdentity): StoredFact[] {
  const initialized = buildWorkflowControlInitializedFact({ ...compiled, definitionIdentity })
  const paused = transitionDecodedWorkflow(initializeWorkflow(initialized.payload.control).state, { type: "PAUSE", reason: "operator" })
  if (paused.command.kind !== "commit") throw new Error("Pause must propose a commit")
  return [storedFact(initialized, 0), ...paused.command.proposal.facts.map((fact, index) => storedFact(fact, index + 1))]
}

/** A session initialized before skill identity, whose control the workspace
 *  migration normalized and whose tail records the adoption of the identity
 *  the same definitions produce today. */
function legacyAdoption() {
  const initialized = buildWorkflowControlInitializedFact(
    compileWorkflowControl(workflow, bindings, { skills }),
  )
  const adopted = buildDefinitionIdentity(workflow, bindings, { skills: dependentSkills })
  const migration = buildDefinitionIdentityMigratedFact(DEFINITION_IDENTITY_CONTEXT_MIGRATION_ID, initialized.payload.control.definitionIdentity, adopted)
  return { adopted, facts: [storedFact(initialized, 0), storedFact(migration, 1)] }
}
