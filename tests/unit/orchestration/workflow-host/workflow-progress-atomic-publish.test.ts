import { afterEach, describe, expect, it } from "bun:test"
import { fixtureDefinitions, FIXTURE_WORKFLOW_ID } from "../../../helpers/project-definitions.js"
import { readWorkflowControl } from "../../../../src/workflows/vm/recovery/recovery-fold.js"
import { renderSkillContext } from "../../../../src/workflows/skills/skill-render.js"
import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view.js"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { readRunDefinitionLineage } from "../../../../src/workflows/run/definition-provenance-projection.js"
import { hashContent } from "../../../../src/workflows/provenance/definition-hash.js"
import { readStoredSession } from "../session/_session-metadata-test-helpers.js"
import { seedModelWorkflowCall } from "./_workflow-progress-fixtures.js"
import { cleanupProjectRoots, trackProjectRoot, trackEventStore, createDeps, fixtureSource } from "./_workflow-controller-fixtures.js"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller.js"
import { createMockWorkflowHosts } from "./_workflow-host-fixtures.js"
import { createWorkflowRunReader } from "../../../../src/orchestration/modules/workflows/runs/run-record.js"
import { fullAuthority } from "../../../helpers/launch-authority.js"
import { modelWorkflowLaunchOrigin } from "../../../../src/orchestration/workflow-host/lifecycle/launch-origin.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

function origin(parentId: string, conversationId: string) {
  return modelWorkflowLaunchOrigin(parentId, { conversationId, toolUseId: "tool-1", confirmation: { kind: "absent" }, authority: fullAuthority() })
}

function observingWriter(store: LocalSqliteEventStore, batches: string[][]): AsyncEventWriter {
  return {
    ...asAsyncEventWriter(store),
    append: async () => { throw new Error("workflow launch must use appendBatch") },
    appendBatch: async (events) => store.appendBatch(events),
    appendGuarded: async (event) => store.appendGuarded(event),
    appendBatchGuarded: async (events) => {
      batches.push(events.map((event) => event.type))
      return store.appendBatchGuarded(events)
    },
    pruneSupersededEvents: async (...args) => store.pruneSupersededEvents(...args),
  }
}

afterEach(() => {
  cleanupProjectRoots()
})

// Atomic publish: a crash mid-publish must leave either a fully-linked
// resumable workflow or no published launch at all. Tests use a real
// SessionManager (durable SQLite metadata) and observe disk state so that
// queue projection presence vs absence reflects the published boundary.
describe("startWorkflow atomic publish", () => {
  it("publishes run settings, parent binding, lineage, and queue in one SQLite batch that survives host start failure", async () => {
    const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-atomic-transaction-")))
    trackProjectRoot(projectRoot)
    let store: LocalSqliteEventStore | undefined
    try {
      store = trackEventStore(createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot))))
      const parentManager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentId = await parentManager.createChat({ name: "Chat", authProfileId: "default" })
      const parent = await parentManager.read(parentId)
      if (parent?.kind !== "chat") throw new Error("expected parent chat")
      await seedModelWorkflowCall({ eventWriter: asAsyncEventWriter(store) }, parentId, "tool-1", "x")
      const batches: string[][] = []
      const writer = observingWriter(store, batches)
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store, writer })
      await manager.listMetadata()
      const hosts = createMockWorkflowHosts()
      const failure = Promise.withResolvers<{ id: string; message: string }>()
      let batchesAtStart: string[][] = []
      hosts.start = async () => {
        // Failure reconciliation writes a separate result for the parent.
        batchesAtStart = batches.slice()
        throw new Error("runner boom")
      }
      const result = await createWorkflowController(createDeps({
        manager, ...projectFolders(projectRoot), eventWriter: writer, workflowHosts: hosts,
        onRunnerError: (id, message) => failure.resolve({ id, message }),
      }))
        .startWorkflow({ source: fixtureSource({ projectRoot }, parentId), description: "x", origin: origin(parentId, parent.conversationId) })
      if ("error" in result) throw new Error(result.error)
      expect(await failure.promise).toEqual({ id: result.workflowId, message: "runner boom" })

      expect(batchesAtStart).toHaveLength(1)
      const published = batchesAtStart[0] ?? []
      expect(published).toEqual(expect.arrayContaining([
        "workflow.run.registered",
        "definition.loaded",
        "definition.hash_recorded",
        "workflow.compiled",
        "context.input.seeded",
        "workflow.control.initialized",
        "queue.created",
      ]))
      const compiled = published.indexOf("workflow.compiled")
      const seeded = published.indexOf("context.input.seeded")
      const initialized = published.indexOf("workflow.control.initialized")
      const queued = published.indexOf("queue.created")
      expect(compiled).toBeLessThan(seeded)
      expect(seeded).toBeLessThan(initialized)
      expect(initialized).toBeLessThan(queued)
      const reader = createWorkflowRunReader(asAsyncEventReadSurface(store))
      expect((await readStoredSession(parentId, projectRoot))?.childSessionIds ?? []).toEqual([])
      expect(await readStoredSession(result.workflowId, projectRoot)).toBeNull()
      expect(await reader.read(result.workflowId)).toMatchObject({ launchedFrom: { parentSessionId: parentId }, roleAssignments: expect.any(Object) })
      const catalog = (await manager.listMetadata()).sessions
      expect(catalog.some(({ id }) => id === result.workflowId)).toBe(false)
      expect((await reader.listForParent(parentId)).map(run => run.workflowId)).toEqual([result.workflowId])
      const queue = await loadQueueSnapshotFromReader(asAsyncEventReadSurface(store), result.workflowId)
      const lineage = await readRunDefinitionLineage(asAsyncEventReadSurface(store), result.workflowId)
      expect(queue).not.toBeNull()
      expect(lineage.compiledWorkflow).toMatchObject({
        workflowDefinitionId: FIXTURE_WORKFLOW_ID,
        userRequestArtifactId: "user-request",
        userRequestSha256: hashContent("x").sha256,
      })
      expect(lineage.compiledWorkflow).not.toHaveProperty("userDescription")
      expect(lineage.definitions["workflow:repair"]).toBeDefined()
      expect(lineage.definitions["agent:investigate"]).toBeDefined()
      expect(lineage.definitions["agent:fix"]).toBeDefined()
      expect(lineage.definitions["agent:verify"]).toBeDefined()
      const { definitionIdentity } = await readWorkflowControl(asAsyncEventReadSurface(store), result.workflowId)
      const skills = fixtureDefinitions().skills().skills
      for (const id of ["root-cause-analysis", "test-driven-development", "verification"]) {
        const skill = skills.get(id)
        if (!skill) throw new Error(`bundled package not installed: ${id}`)
        expect(lineage.definitions[`skill:${id}`]).toBeDefined()
        expect(definitionIdentity.skills).toContainEqual(expect.objectContaining({ skillId: id, sha256: hashContent(renderSkillContext(skill)).sha256 }))
      }
    } finally {
      store?.close()
      // Removal is the shared cleanup's: it closes every tracked store first.
    }
  })

  it("leaves no child aggregate or parent link when the publication transaction fails", async () => {
    const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-atomic-q-fail-")))
    trackProjectRoot(projectRoot)
    let store: LocalSqliteEventStore | undefined
    try {
      store = trackEventStore(createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot))))
      const parentManager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store })
      const parentId = await parentManager.createChat({ name: "Chat", authProfileId: "default" })
      const parent = await parentManager.read(parentId)
      if (parent?.kind !== "chat") throw new Error("expected parent chat")
      await seedModelWorkflowCall({ eventWriter: asAsyncEventWriter(store) }, parentId, "tool-1", "x")
      const batches: string[][] = []
      let childId: string | undefined
      const writer = observingWriter(store, batches)
      writer.appendBatchGuarded = async (events) => {
        batches.push(events.map((event) => event.type))
        childId = events.find(({ type }) => type === "queue.created")?.sessionId
        throw new Error("launch batch boom")
      }
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store, writer })

      const hosts = createMockWorkflowHosts()
      const result = await createWorkflowController(createDeps({ manager, ...projectFolders(projectRoot), eventWriter: writer, workflowHosts: hosts }))
        .startWorkflow({ source: fixtureSource({ projectRoot }, parentId), description: "x", origin: origin(parentId, parent.conversationId) })

      expect(result).toEqual({ error: "Workflow publish error: launch batch boom" })
      if (!childId) throw new Error("publication did not attempt a child")
      expect(batches).toHaveLength(1)
      expect(store.read({ aggregateId: `session:${childId}` })).toEqual([])
      expect(store.read({ aggregateId: `workflow:${childId}` })).toEqual([])
      expect((await readStoredSession(parentId, projectRoot))?.childSessionIds ?? []).toEqual([])
      expect(hosts._startCalls).toHaveLength(0)
    } finally {
      store?.close()
      // Removal is the shared cleanup's: it closes every tracked store first.
    }
  })
})
