import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { hashContent } from "../../../../src/workflows/provenance/definition-hash.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { buildWorkflowCompilationFacts } from "../../../../src/workflows/definitions/definition-provenance-fact-writers.js"
import { buildDefinitionDriftRejectedFact, parseDefinitionProvenanceFact } from "../../../../src/workflows/provenance/definition-provenance-facts.js"
import { readRunDefinitionLineage } from "../../../../src/workflows/run/definition-provenance-projection.js"
import type { AttemptRow } from "../../../../src/workflows/view/types.js"
import type { WorkflowDefinition } from "../../../../src/workflows/schema/workflow-schema.js"
import { declaredAgentRecords } from "../../../../src/workflows/run/declared-agent-records.js"
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution.js"
import { testSkill } from "../../../helpers/skill-fixtures.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { canonicalWorkflowRecord } from "../../../../src/workflows/schema/definition-records.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

/** A writer of one workflow run's facts, which records them where a launch does. */
function makeWriter(workflowId: string, baseDir: string) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  const writer = createSessionFactWriter({ owner: { kind: "workflow", workflowId }, writer: asAsyncEventWriter(store) })
  return {
    writer,
    loadLineage() {
      return readRunDefinitionLineage(asAsyncEventReadSurface(store), workflowId)
    },
    dispose() {
      writer.dispose()
      store.close()
    },
  }
}

const planning = testSkill("planning")
const implementation = testSkill("implementation")

/** The resolved steps of one fixture definition. */
function resolvedAgents(workflow: WorkflowDefinition) {
  return [...resolveWorkflowAgents(workflow).values()]
}

describe("definition provenance facts", () => {
  it("records definitions, content hashes, and compiled workflow shape", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-definition-lineage-"))
    try {
      const handle = makeWriter("session-1", projectRoot)
      const workflow = workflowDefinition("/defs/workflow.yaml")
      for (const fact of buildWorkflowCompilationFacts({
        workflow,
        agents: resolvedAgents(workflow),
        skills: [planning, implementation],
        attempts: [attempt("runtime-plan", "plan", "wf.plan"), attempt("runtime-implement", "implement", "wf.implement")],
        userRequestSha256: hashContent("Build the feature").sha256,
        worstCaseAttempts: 2,
        verification: null,
        warnings: [],
      })) {
        if (fact.type === "definition.loaded") {
          expect(fact.version).toBe(9)
          if (fact.payload.kind === "workflow") {
            for (const key of ["use_when", "confirmation_template", "requires_description", "user-invocable", "disable-model-invocation"]) {
              expect(fact.payload.definition).not.toHaveProperty(key)
            }
          }
        }
        await handle.writer.record(fact)
      }

      const lineage = await handle.loadLineage()
      expect(lineage.definitionOrder).toEqual([
        "workflow:wf",
        "agent:plan",
        "agent:implement",
        "skill:planning",
        "skill:implementation",
      ])
      expect(lineage.definitions["workflow:wf"]?.provenance?.filePath).toBe("/defs/workflow.yaml")
      // An inline brief is authored inside the workflow file, so its agent
      // carries the workflow's provenance and never one of its own.
      expect(lineage.definitions["agent:plan"]?.provenance?.filePath).toBe("/defs/workflow.yaml")
      expect(lineage.definitions["agent:plan"]?.definition).toMatchObject({
        definitionId: "plan", briefId: "wf.plan", policy: { name: "Plan" },
        output: { summary: "The plan." },
      })
      expect(lineage.definitions["skill:planning"]?.provenance).toBeUndefined()
      expect(lineage.compiledWorkflow?.workflowDefinitionId).toBe("wf")
      const compiled = lineage.compiledWorkflow
      if (!compiled) throw new Error("expected a compilation row")
      expect(compiled.definitionIds).toEqual(["plan", "implement"])
      expect(compiled.skillIds).toEqual(["planning", "implementation"])
      expect(compiled.attempts.map((row) => row.id)).toEqual(["runtime-plan", "runtime-implement"])
      expect(compiled.attempts.map((row) => row.briefId)).toEqual(["wf.plan", "wf.implement"])
      expect(compiled).not.toHaveProperty("userDescription")
      expect(compiled.userRequestSha256).toBe(hashContent("Build the feature").sha256)
      // A registered launch ran no verifier, so its launch names the layer and
      // the worst case alone.
      expect(compiled).toMatchObject({ worstCaseAttempts: 2, verification: null, warnings: [] })
      expect(lineage.definitions["workflow:wf"]?.provenance).toMatchObject({ layer: "project" })
      handle.dispose()

      const reopened = makeWriter("session-1", projectRoot)
      expect((await reopened.loadLineage()).compiledWorkflow).toMatchObject({
        userRequestArtifactId: "user-request",
        userRequestSha256: hashContent("Build the feature").sha256,
      })
      reopened.dispose()
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  // Compatibility: last written by v0.1.7.
  it("reads a stored workflow row that holds the source record of a file from before phases, and declares its agents", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-definition-step-source-"))
    try {
      using cleanup = new DisposableStack()
      const handle = makeWriter("step-source", projectRoot)
      cleanup.defer(handle.dispose)
      const authored = workflowDefinition("/session/scratch/workflows/wf.workflow.yaml")
      const workflow = { ...authored, provenance: { ...authored.provenance, layer: "session" as const } }
      for (const fact of buildWorkflowCompilationFacts({
        workflow,
        agents: resolvedAgents(workflow),
        skills: [planning, implementation],
        attempts: [attempt("runtime-plan", "plan", "wf.plan"), attempt("runtime-implement", "implement", "wf.implement")],
        userRequestSha256: hashContent("Old task").sha256,
        worstCaseAttempts: 2,
        verification: null,
        warnings: [],
      })) {
        const stored = fact.type === "definition.loaded" && fact.payload.kind === "workflow"
          ? { ...fact, payload: { ...fact.payload, retiredStepGrammar: { id: "wf", name: "Workflow", steps: { plan: { instructions: "Plan the work." } }, flow: [{ step: "plan" }] } } }
          : fact
        await handle.writer.record(parseDefinitionProvenanceFact(stored))
      }

      const lineage = await handle.loadLineage()
      expect(lineage.definitions["workflow:wf"]?.definition).toEqual(canonicalWorkflowRecord(workflow))
      expect(declaredAgentRecords(lineage, "wf").map(({ definitionId }) => definitionId)).toEqual(["plan", "implement"])
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it("records the module bundle a workflow was loaded from", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-definition-lineage-"))
    try {
      const handle = makeWriter("session-1", projectRoot)
      const workflow = { ...workflowDefinition("/bundle/workflows/wf.yaml"), provenance: { layer: "bundled" as const, filePath: "/bundle/workflows/wf.yaml", id: "wf", bundle: "development" } }
      for (const fact of buildWorkflowCompilationFacts({
        workflow,
        agents: resolvedAgents(workflow),
        skills: [planning, implementation],
        attempts: [attempt("runtime-plan", "plan", "wf.plan"), attempt("runtime-implement", "implement", "wf.implement")],
        userRequestSha256: hashContent("Build the feature").sha256,
        worstCaseAttempts: 2,
        verification: null,
        warnings: [],
      })) {
        await handle.writer.record(fact)
      }

      expect((await handle.loadLineage()).definitions["workflow:wf"]?.provenance?.bundle).toBe("development")
      handle.dispose()
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it("records a workflow file's launch: its file, its verifier result, its worst case, and its warnings", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-definition-launch-"))
    try {
      const handle = makeWriter("session-1", projectRoot)
      const filePath = "/repo/.flywheel/sessions/chat-1/scratch/workflows/review.workflow.yaml"
      const workflow = { ...workflowDefinition(filePath), provenance: { layer: "session" as const, filePath, id: "wf" } }
      for (const fact of buildWorkflowCompilationFacts({
        workflow,
        agents: resolvedAgents(workflow),
        skills: [planning, implementation],
        attempts: [attempt("runtime-plan", "plan", "wf.plan")],
        userRequestSha256: hashContent("Review the files").sha256,
        worstCaseAttempts: 14,
        verification: "invalid",
        warnings: ["Step 0, flow.0: unreachable_work: the node cannot run."],
      })) {
        await handle.writer.record(fact)
      }

      const lineage = await handle.loadLineage()
      expect(lineage.definitions["workflow:wf"]?.provenance).toEqual({ layer: "session", filePath, id: "wf" })
      expect(lineage.compiledWorkflow).toMatchObject({
        verification: "invalid",
        worstCaseAttempts: 14,
        warnings: ["Step 0, flow.0: unreachable_work: the node cannot run."],
      })
      handle.dispose()
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it("hashes workflow and agent content independently of the workflow path", () => {
    const hashes = (filePath: string) => {
      const workflow = workflowDefinition(filePath)
      return buildWorkflowCompilationFacts({
        workflow,
        agents: resolvedAgents(workflow),
        skills: [planning, implementation],
        attempts: [attempt("runtime-plan", "plan", "wf.plan")],
        userRequestSha256: hashContent("Same task").sha256,
        worstCaseAttempts: 2,
        verification: null,
        warnings: [],
      }).flatMap((fact) => fact.type === "definition.hash_recorded" ? [fact.payload.sha256] : [])
    }
    const original = hashes("/defs/one.yaml")
    expect(original).toHaveLength(5)
    expect(hashes("/defs/two.yaml")).toEqual(original)
  })

  it("strictly records and projects definition drift rejection", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-definition-drift-"))
    try {
      const handle = makeWriter("drift", projectRoot)
      await handle.writer.record(buildDefinitionDriftRejectedFact({
        workflowId: "wf",
        changes: [{
          component: "agent",
          definitionId: "plan",
          aspect: "policy",
          recorded: "a".repeat(64),
          current: "b".repeat(64),
        }],
        latestSeq: 7,
      }))
      expect((await handle.loadLineage()).driftRejections).toEqual([{
        workflowId: "wf",
        changes: [{
          component: "agent",
          definitionId: "plan",
          aspect: "policy",
          recorded: "a".repeat(64),
          current: "b".repeat(64),
        }],
        latestSeq: 7,
      }])
      handle.dispose()
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  it("rejects drift facts without mismatches", () => {
    expect(() => parseDefinitionProvenanceFact({
      type: "definition.drift_rejected",
      version: 1,
      actor: "flywheel",
      payload: { workflowId: "wf", changes: [], latestSeq: 7 },
    })).toThrow()
  })
})

function workflowDefinition(filePath: string): WorkflowDefinition {
  return loadedWorkflow({
    id: "wf",
    name: "Workflow",
    phases: [{ phase: "plan", brief: "Plan the work.", name: "Plan", dependencies: [planning.id], output: { summary: "The plan." }, writes: [] }, { phase: "implement", brief: "Implement the plan.", name: "Implement", dependencies: [implementation.id], writes: [] }],
    provenance: { layer: "project", filePath, id: "wf" },
  })
}

function attempt(id: string, definitionId: string, briefId: string): AttemptRow {
  return {
    id,
    definitionId,
    briefId,
    workflowDefinitionId: "wf",
    name: definitionId,
    status: "pending",
    writes: [],
    resumeRevertCount: 0,
  }
}
