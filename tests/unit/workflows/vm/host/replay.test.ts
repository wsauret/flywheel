import { describe, expect, it } from "bun:test"
import type { AsyncEventWriter, GuardedEventStoreAppend, StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { compileWorkflowControl } from "../../../../../src/workflows/vm/compile/compile.js"
import type { AgentDefinition } from "../../../../../src/infra/definitions/agent-definition.js"
import {
  DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID,
  DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
  personaIdentitySha256,
  WorkflowDefinitionDriftError,
  type DefinitionIdentity,
  type DefinitionIdentityVersionOverride,
} from "../../../../../src/workflows/control-facts/definition-identity.js"
import { continueWorkflowReplay, type WorkflowReplayDeps } from "../../../../../src/workflows/vm/host/replay.js"
import type { WorkflowEvent } from "../../../../../src/workflows/control-facts/events.js"
import { foldWorkflowControl } from "../../../../../src/workflows/vm/recovery/fact-fold.js"
import { recoverWorkflowControl } from "../../../../../src/workflows/vm/recovery/recovery.js"
import { buildWorkflowControlInitializedFact } from "../../../../../src/workflows/control-facts/family.js"
import { parseWorkflowSessionFact, type WorkflowSessionFact } from "../../../../../src/workflows/vm/facts/session-facts.js"
import { initializeWorkflow, transitionDecodedWorkflow } from "../../../../../src/workflows/vm/control/transition.js"
import { resolveWorkflowAgents } from "../../../../../src/workflows/definitions/agent-resolution.js"
import { testSkill, testSkillRevision } from "../../../../helpers/skill-fixtures.js"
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

  it("reports a run recorded before v0.1.3, whose identity names no default advisor, as drift", async () => {
    const advisor = repoDefinitions().captureRevision().personas.get("advisor")
    if (!advisor) throw new Error("Expected the bundled advisor")
    const personas = new Map<string, AgentDefinition>([["advisor", advisor]])
    const compiled = compileWorkflowControl(workflow, bindings, { skills, personas })
    const appends: GuardedEventStoreAppend[] = []

    await expect(replayFromFacts(pausedFacts(compiled, { ...compiled.definitionIdentity, personas: [] }), { type: "RESUME", readers: {} }, deps(appends, skills, personas))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(appends).toMatchObject([{ type: "definition.drift_rejected", payload: { changes: [{ component: "persona", personaName: "advisor" }] } }])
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

  it("adopts each later edit of the reviewer-uat persona that a run recorded once, and keeps any other change as drift", async () => {
    const uat = repoDefinitions().captureRevision().personas.get("reviewer-uat")
    if (uat?.kind !== "persona") throw new Error("Expected the bundled reviewer-uat")
    const workflowWithUat = loadedWorkflow({ ...workflow, phases: [{ ...workPhase, subagents: ["reviewer-uat"] }] })
    const personas = new Map<string, AgentDefinition>([["reviewer-uat", uat]])
    const uatSkills = testSkillRevision([testSkill("work", { name: "Work" }), testSkill("uat")])
    const compiled = compileWorkflowControl(workflowWithUat, resolveWorkflowAgents(workflowWithUat), { skills: uatSkills, personas })
    const recordedBy = (persona: AgentDefinition): StoredFact[] => pausedFacts(compiled, { ...compiled.definitionIdentity, personas: compiled.definitionIdentity.personas.map((entry) => entry.personaName === "reviewer-uat" ? { ...entry, sha256: personaIdentitySha256(persona) } : entry) })
    const beforeAgentRuns = { ...uat, systemPrompt: uat.systemPrompt.replace("Long model responses or agent runs do not justify", "Long model responses or agents of a workflow do not justify") }
    const beforeReviewTrigger = { ...beforeAgentRuns, description: uat.description.replace(
      "Use it when an acceptance requirement needs direct observation or a user-facing behavior stays unproven, not for a changed surface alone.",
      "Use it when the change touches an exercisable surface (CLI, UI, HTTP, file output), not for internal refactors.",
    ) }
    expect(new Set([uat, beforeAgentRuns, beforeReviewTrigger].map(personaIdentitySha256)).size).toBe(3)

    for (const [recorded, migrationIds] of [
      [beforeReviewTrigger, [DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID, DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID]],
      [beforeAgentRuns, [DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID]],
    ] as const) {
      const facts = recordedBy(recorded)
      const appends: GuardedEventStoreAppend[] = []
      const result = await replayFromFacts(facts, { type: "RESUME", readers: {} }, deps(appends, uatSkills, personas, workflowWithUat))
      expect(appends).toMatchObject(migrationIds.map((migrationId) => ({ type: "workflow.definition_identity.migrated", payload: { migrationId } })))
      expect(result.state.context.committed.definitionIdentity).toEqual(compiled.definitionIdentity)
      const adoptions = appends.map(({ expectedSeq: _expectedSeq, ...persisted }, index) => ({ ...persisted, id: `adoption-${index}`, position: facts.length + index + 1, seq: facts.length + index }))
      const resumedAgain: GuardedEventStoreAppend[] = []
      await replayFromFacts([...facts, ...adoptions], { type: "RESUME", readers: {} }, deps(resumedAgain, uatSkills, personas, workflowWithUat))
      expect(resumedAgain).toEqual([])
    }

    const rejected: GuardedEventStoreAppend[] = []
    const edited = new Map(personas).set("reviewer-uat", { ...uat, description: `${uat.description} Edited.` })
    await expect(replayFromFacts(recordedBy(beforeReviewTrigger), { type: "RESUME", readers: {} }, deps(rejected, uatSkills, edited, workflowWithUat))).rejects.toBeInstanceOf(WorkflowDefinitionDriftError)
    expect(rejected.map(({ type }) => type)).toEqual(["definition.drift_rejected"])
  })

  it("resumes a run that recorded the ship skill in the shared agent skills after the skill moved to the shell's module", async () => {
    const { skills: revision, personas } = repoDefinitions().captureRevision()
    const ship = revision.skills.get("ship")
    if (ship?.source.kind !== "filesystem") throw new Error("Expected the bundled ship skill")
    const { bundle, ...source } = ship.source
    expect(bundle).toBeDefined()
    const sharedDirectory = "/scratch/src/agent-skills/ship"
    const before = { ...revision, skills: new Map(revision.skills).set("ship", { ...ship, source: { ...source, packageDir: sharedDirectory, canonicalDir: sharedDirectory } }) }
    const publishing = loadedWorkflow({ ...workflow, phases: [{ phase: "publish", brief: "Publish the files.", name: "Publish", persona: "ship", writes: [] }] })
    const compiled = compileWorkflowControl(publishing, resolveWorkflowAgents(publishing), { skills: before, personas })
    expect(compiled.definitionIdentity.skills.map(({ skillId }) => skillId)).toContain("ship")

    const appends: GuardedEventStoreAppend[] = []
    await replayFromFacts(pausedFacts(compiled, compiled.definitionIdentity), { type: "RESUME", readers: {} }, deps(appends, revision, personas, publishing))
    expect(appends).toEqual([])
  })
})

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
