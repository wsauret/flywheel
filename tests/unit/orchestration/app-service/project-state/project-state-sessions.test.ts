import { createWorkflowController } from "../../../../../src/orchestration/workflow-host/lifecycle/controller.js"
import { afterEach, describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { createProjectStateSessionManager, createProjectStateSessionsService, type ProjectStateSessionCommand } from "../../../../../src/orchestration/app-service/project-state/project-state-sessions.js"
import { createSessionManager, type SessionManager, type SessionMetadataChange } from "../../../../../src/orchestration/session/manager.js"
import { ParentPublicationContendedError } from "../../../../../src/orchestration/session/control/children/publication-refusals.js"
import { cleanupTmpRoot, makeDeps, makeTmpDir } from "../../session/_session-manager-fixtures.js"
import { closeFixtures, fixture } from "../_project-state-worker-fixture.js"
import { createProjectExecutionState } from "../../../../../src/orchestration/app-service/project-state/project-execution-state.js"
import { createWorkflowHosts } from "../../../../../src/orchestration/modules/workflows/host-collection.js"
import { HOSTED_WORKFLOW_IN_FLIGHT_KIND, isHostedWorkflow } from "../../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { WHOLE_WORKFLOW } from "../../../../../src/orchestration/session/conversation/addressed-workflow-messages.js"
import { readOwedWork } from "../../../../../src/orchestration/session/control/owed-work.js"
import { readToolExecution } from "../../../../../src/orchestration/session/runtime-facts/tool-execution-projection.js"
import { contentEvidence } from "../../../../../src/infra/substrate/runtime-facts/content-evidence.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { cleanupProjectRoots, createDeps, fixtureSource, modelLaunch } from "../../workflow-host/_workflow-controller-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"

const PROJECT = resolve("/scratch/project")
const roles = { worker: { model: "claude-sonnet-4.5", effort: "high" } }
const assignment = roles.worker
const catalog = { sessions: [], errors: [] }
const returnedNotice = { senderSessionId: "sender", notification: { key: "returned:c:msg:sender:ask-1", text: "<returned_messages session_id=\"c\" reason=\"deleted\">" } }

function fakeManager(rows: Awaited<ReturnType<SessionManager["listMetadata"]>> = catalog) {
  const calls: unknown[][] = []
  let subscriber: ((change: SessionMetadataChange) => void) | undefined
  const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]) }
  const manager: SessionManager = {
    allocateId: () => "manager-id",
    async publishWorkflow(input) { record("publishWorkflow", input); return "workflow-id" },
    async commitWorkflow(input) { record("commitWorkflow", input); return { kind: "stored", events: [] } },
    async publishSubagent(input) { record("publishSubagent", input); return "subagent-id" },
    async createChat(input) { record("createChat", input); return "chat-id" },
    async forkChat(id) { record("forkChat", id); return "fork-id" },
    async createChatFromContext(id, messages) { record("createChatFromContext", id, messages); return "context-chat-id" },
    async listMetadata() { record("listMetadata"); return rows },
    async listActive() { record("listActive"); return rows },
    async listForIds(ids) { record("listForIds", ids); return rows },
    async read(id) { record("read", id); return null },
    async updateLifecycleState(id, state) { record("updateLifecycleState", id, state) },
    async publishActivation(id, facts, expectedSeq) { record("publishActivation", id, facts, expectedSeq) },
    async updateLabel(id, labels, source) { record("updateLabel", id, labels, source); return true },
    async updateChatMetadata(id, patch) { record("updateChatMetadata", id, patch) },
    async captureRolesIfAbsent(id, value) { record("captureRolesIfAbsent", id, value); return true },
    async captureAuthProfileIfAbsent(id, profile) { record("captureAuthProfileIfAbsent", id, profile); return true },
    async selectAuthProfile(id, profile) { record("selectAuthProfile", id, profile); return true },
    async selectAuthProfileWithRoleSnapshot(id, profile, value) { record("selectAuthProfileWithRoleSnapshot", id, profile, value); return true },
    async replaceRoleSnapshot(id, value, overrides) { record("replaceRoleSnapshot", id, value, overrides); return true },
    async updateRoleAssignment(id, roleId, value) { record("updateRoleAssignment", id, roleId, value); return true },
    async removeRoleAssignment(id, roleId) { record("removeRoleAssignment", id, roleId); return true },
    async unlinkChild(parentId, childId) { record("unlinkChild", parentId, childId) },
    async admitDeletion(id) {
      record("admitDeletion", id)
      return { rootSessionId: id, targets: [{ kind: "root", rootSessionId: id, sessionId: id }] }
    },
    async finalizeDeletionTarget(target) {
      record("finalizeDeletionTarget", target)
      return [returnedNotice]
    },
    subscribe(listener) { subscriber = listener; return () => { subscriber = undefined } },
  }
  return { manager, calls, emit: (change: SessionMetadataChange) => subscriber?.(change) }
}

function connected(manager: SessionManager, work: Parameters<typeof createProjectStateSessionsService>[1] = {}) {
  const service = createProjectStateSessionsService(manager, work)
  const client = createProjectStateSessionManager({
    request: (command) => service.request(structuredClone(command)),
    subscribe(listener) {
      return service.subscribe((change) => listener(structuredClone(change)))
    },
  })
  return { client }
}

afterEach(() => cleanupTmpRoot())

describe("project state session boundary", () => {
  test.each(["exit", "person", "refusal", "headless"] as const)("publishes and settles a model launch's hosted duty on %s", async (outcome) => {
    await using cleanup = new AsyncDisposableStack()
    cleanup.defer(closeFixtures)
    const { client, directory, store } = await fixture()
    const state = await createProjectExecutionState(client)
    cleanup.defer(() => state.eventStoreRuntime.dispose())
    const reachedAuth = Promise.withResolvers<string>()
    const releaseAuth = Promise.withResolvers<void>()
    const startFailed = Promise.withResolvers<void>()
    const served = outcome !== "headless"
    const hosts = createWorkflowHosts({
      runtime: state.eventStoreRuntime, projectionReader: client, writer: state.eventWriter, served,
      attachChildProjection: async () => { throw new Error("Unexpected workflow attempt") },
    })
    cleanup.defer(() => hosts.disposeAll("runtime"))
    cleanup.defer(cleanupProjectRoots)
    const deps = createDeps({
      ...projectFolders(directory), manager: state.sessionManager, workflowHosts: hosts,
      eventReader: client, projectionReader: client, eventWriter: state.eventWriter,
      onRunnerError: () => { startFailed.resolve() },
    })
    deps.authAdmission.admitWorkflow = async (id) => {
      reachedAuth.resolve(id)
      await releaseAuth.promise
      throw new Error("Model sign-in refused")
    }
    const controller = createWorkflowController(deps)
    const origin = await modelLaunch(deps)
    const source = fixtureSource(deps)
    const input = { source, description: "Register a workflow" }
    const evidence = contentEvidence(JSON.stringify(input))
    await state.eventWriter.append(prepareSessionFactAppend(origin.chatSessionId, {
      type: "tool.input.completed", version: 2, actor: "agent",
      payload: {
        toolUseId: origin.toolUseId, providerCallId: origin.toolUseId, providerToolName: "workflow", toolName: "workflow", input,
        inputBytes: evidence.bytes, inputSha256: evidence.sha256, inputPreview: evidence.preview,
        executionMode: "background", traceKind: "subagent", childHasOwnViewport: true, modelRequestId: "request",
      },
    }))
    let hostedAtRegistration: boolean | undefined
    const unsubscribe = store.onStored((events) => {
      const registration = events.find((event) => event.type === "workflow.run.registered")
      if (registration) hostedAtRegistration = store.readInFlight(registration.sessionId, HOSTED_WORKFLOW_IN_FLIGHT_KIND).length > 0
    })
    cleanup.defer(unsubscribe)
    const launch = controller.startWorkflow({ ...input, origin })
    let closing: Promise<void> | undefined
    try {
      const id = await Promise.race([reachedAuth.promise, launch.then(() => { throw new Error("Launch ended before workflow sign-in") })])
      expect(hostedAtRegistration).toBe(served)
      expect(await readOwedWork(client, id)).toEqual(served ? { kind: "workflow", workflowId: id } : undefined)
      if (served) expect(await controller.resumeWorkflow(id, WHOLE_WORKFLOW, { wake: "exit" })).toEqual({ kind: "already_running", sessionId: id })
      if (outcome === "exit") closing = hosts.disposeAll("exit")
      if (outcome === "person") {
        await controller.stopLaunch(id, "person")
        closing = hosts.whenClosed(id)
      }
      releaseAuth.resolve()
      const result = await launch
      await closing
      if ("error" in result) throw new Error(result.error)
      expect(result.workflowId).toBe(id)
      expect(hosts.allIds()).toEqual([])
      expect(await isHostedWorkflow(client, id)).toBe(outcome === "exit")
      expect(await readOwedWork(client, id)).toEqual(outcome === "exit" ? { kind: "workflow", workflowId: id } : undefined)
      if (outcome === "refusal" || outcome === "headless") await startFailed.promise
      if (outcome === "person") await expect(result.done).resolves.toMatchObject({ status: "stopped" })
      const tool = await readToolExecution(client, origin.chatSessionId, origin.toolUseId)
      expect(tool?.resultOutcome).toBe(({ exit: undefined, person: "stopped", refusal: "error", headless: "error" } as const)[outcome])
    } finally {
      releaseAuth.resolve()
      await Promise.allSettled([launch, closing])
    }
  })

  test("rejects malformed commands before invoking the manager", async () => {
    const fake = fakeManager()
    const service = createProjectStateSessionsService(fake.manager)

    await expect(service.request({ kind: "session.admit-child-deletion", id: "s", extra: true })).rejects.toThrow()
    await expect(service.request({ kind: "session.update-lifecycle", id: "s", lifecycleState: "paused" })).rejects.toThrow()
    expect(fake.calls).toEqual([])
  })

  test("carries a fork's history, assignment, and parent conversation through the state worker boundary", async () => {
    const fake = fakeManager()
    const { client } = connected(fake.manager)
    const forkHistory = [
      { kind: "user" as const, content: "Inspect the runtime" },
      { kind: "assistant" as const, content: [{ type: "text" as const, text: "Initial observation" }] },
    ]
    const append = {
      aggregateId: "session:child",
      type: "subagent.prompted",
      version: 1,
      timestamp: 1,
      actor: "flywheel",
      sessionId: "child",
      payload: {},
    }

    await client.publishSubagent({
      id: "child",
      conversationId: "child-conversation",
      description: "Inspect the runtime",
      launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "tool-use" },
      initialRoles: roles,
      runBinding: { ...append, type: "child_run.created" },
      promptFact: append,
      forkHistory,
      assignment: "Inspect the parser",
    })

    expect(fake.calls).toEqual([[
      "publishSubagent",
      expect.objectContaining({
        forkHistory,
        assignment: "Inspect the parser",
        launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "tool-use" },
      }),
    ]])
  })

  test("preserves launchedFrom tool identity across catalog responses", async () => {
    const launchedCatalogRow = {
      id: "w",
      kind: "workflow-agent" as const,
      workflowMembership: { kind: "attempt" as const, workflowId: "run", attemptId: "attempt" },
      lifecycleState: "active" as const,
      createdAt: "2026-09-17T00:00:00.000Z",
      lastUpdated: "2026-09-17T00:00:00.000Z",
      label: "work",
      executionCwd: "/work",
      command: "workflow-agent",
      conversationId: "agent-conversation",
      launchedFrom: { parentSessionId: "parent", toolUseId: "tool-use" },
    }
    const launched = { sessions: [launchedCatalogRow], errors: [] }
    const fake = fakeManager(launched)
    const { client } = connected(fake.manager)

    expect(await client.listMetadata()).toEqual(launched)
    expect(await client.listActive()).toEqual(launched)
    expect(await client.listForIds(["w", "missing"])).toEqual(launched)
    expect(fake.calls).toEqual([["listMetadata"], ["listActive"], ["listForIds", ["w", "missing"]]])
  })

  test("forwards manager commands, including workflow launch identity, with exact parameters and results", async () => {
    const fake = fakeManager()
    const { client } = connected(fake.manager, {
      async recoverOrphanedRuns() { fake.calls.push(["recoverOrphanedRuns"]); return 2 },
      async interruptOwed(sessionId) { fake.calls.push(["interruptOwed", sessionId]); return true },
    })
    const workflow = {
      id: "w", description: "work", summary: "Short work", workflowDefinitionId: "implementation", initialRoles: roles,
      facts: [],
      launchedFrom: { parentSessionId: "parent", conversationId: "conversation", toolUseId: "tool-use" },
    }

    expect(await client.publishWorkflow(workflow)).toBe("workflow-id")
    const commit = { workflowId: "w", events: [] }
    expect(await client.commitWorkflow(commit)).toEqual({ kind: "stored", events: [] })
    expect(await client.createChat({ id: "c", initialState: "inactive", initialRoles: roles })).toBe("chat-id")
    expect(await client.forkChat("source")).toBe("fork-id")
    const capturedContext = [
      { kind: "system" as const, content: "captured instruction" },
      { kind: "user" as const, content: "side question" },
      { kind: "assistant" as const, content: "side answer" },
    ]
    expect(await client.createChatFromContext("source", capturedContext)).toBe("context-chat-id")
    expect(await client.read("c")).toBeNull()
    await client.updateLifecycleState("c", "active")
    const activationFacts = [{
      aggregateId: "session:c",
      type: "subagent.resumed",
      version: 2,
      timestamp: 1,
      actor: "flywheel",
      sessionId: "c",
      payload: { continuation: 1 },
    }]
    await client.publishActivation("c", activationFacts, 2)
    expect(await client.updateLabel("c", { label: "Long", shortLabel: "Short" }, "user")).toBe(true)
    await client.updateChatMetadata("c", { providerConversationId: "provider" })
    expect(await client.captureRolesIfAbsent("c", roles)).toBe(true)
    expect(await client.captureAuthProfileIfAbsent("c", "profile-a")).toBe(true)
    expect(await client.selectAuthProfile("c", "profile-b")).toBe(true)
    expect(await client.selectAuthProfileWithRoleSnapshot("c", "profile-c", roles)).toBe(true)
    expect(await client.replaceRoleSnapshot("c", roles, {})).toBe(true)
    expect(await client.updateRoleAssignment("c", "worker", assignment)).toBe(true)
    expect(await client.removeRoleAssignment("c", "worker")).toBe(true)
    await client.unlinkChild("parent", "child")
    const deletion = await client.admitDeletion("c")
    const deletionTarget = deletion.targets[0]
    if (!deletionTarget) throw new Error("expected deletion root")
    // The notices the delete held reach the executor, which runs the senders.
    expect(await client.finalizeDeletionTarget(deletionTarget)).toEqual([returnedNotice])
    expect(await client.recoverOrphanedRuns()).toBe(2)
    expect(await client.interruptOwed("owed")).toBe(true)

    expect(fake.calls).toEqual([
      ["publishWorkflow", workflow],
      ["commitWorkflow", commit],
      ["createChat", { id: "c", initialState: "inactive", initialRoles: roles }],
      ["forkChat", "source"], ["createChatFromContext", "source", capturedContext],
      ["read", "c"],
      ["updateLifecycleState", "c", "active"],
      ["publishActivation", "c", activationFacts, 2],
      ["updateLabel", "c", { label: "Long", shortLabel: "Short" }, "user"],
      ["updateChatMetadata", "c", { providerConversationId: "provider" }],
      ["captureRolesIfAbsent", "c", roles], ["captureAuthProfileIfAbsent", "c", "profile-a"],
      ["selectAuthProfile", "c", "profile-b"], ["selectAuthProfileWithRoleSnapshot", "c", "profile-c", roles],
      ["replaceRoleSnapshot", "c", roles, {}], ["updateRoleAssignment", "c", "worker", assignment],
      ["removeRoleAssignment", "c", "worker"], ["unlinkChild", "parent", "child"], ["admitDeletion", "c"],
      ["finalizeDeletionTarget", { kind: "root", rootSessionId: "c", sessionId: "c" }],
      ["recoverOrphanedRuns"], ["interruptOwed", "owed"],
    ])
  })

  test("preserves historical reads and degraded catalog details", async () => {
    const fake = fakeManager()
    fake.manager.read = async () => ({
      kind: "chat", command: "chat", conversationId: "legacy", label: "Legacy", lastUpdated: "then", lifecycleState: "inactive", executionCwd: PROJECT,
    })
    fake.manager.listMetadata = async () => ({
      sessions: [{
        id: "broken", label: "Recovered", lifecycleState: "inactive", kind: "chat", command: "chat",
        lastUpdated: "then", executionCwd: "/project", degraded: true, unavailableFields: ["conversationId"],
      }],
      errors: [{ sessionId: "broken", scope: "metadata", reason: "bad historical fact" }],
    })
    const { client } = connected(fake.manager)

    expect(await client.read("legacy")).toEqual({
      kind: "chat", command: "chat", conversationId: "legacy", label: "Legacy", lastUpdated: "then", lifecycleState: "inactive", executionCwd: PROJECT,
    })
    expect(await client.listMetadata()).toEqual(await fake.manager.listMetadata())
  })

  test("forwards changed and deleted notifications without a catalog cache", () => {
    const fake = fakeManager()
    const { client } = connected(fake.manager)
    const received: SessionMetadataChange[] = []
    const unsubscribe = client.subscribe((change) => received.push(change))

    fake.emit({ kind: "changed", sessionIds: ["a", "b"] })
    fake.emit({ kind: "deleted", sessionId: "a" })
    unsubscribe()
    fake.emit({ kind: "deleted", sessionId: "b" })

    expect(received).toEqual([
      { kind: "changed", sessionIds: ["a", "b"] },
      { kind: "deleted", sessionId: "a" },
    ])
  })

  test("uses the real manager for creation, profile selection, lifecycle policy, reads, deletion, and notifications", async () => {
    const root = makeTmpDir()
    const real = createSessionManager(makeDeps(root))
    const { client } = connected(real)
    const changes: SessionMetadataChange[] = []
    const unsubscribe = client.subscribe((change) => changes.push(change))

    const id = await client.createChat({ name: "Boundary", initialRoles: roles })
    expect(await client.selectAuthProfile("missing", "profile")).toBe(false)
    expect(await client.selectAuthProfileWithRoleSnapshot(id, "profile", roles, { authProfileId: undefined })).toBe(true)
    expect(await client.selectAuthProfileWithRoleSnapshot(id, "stale", {}, { authProfileId: undefined })).toBe(false)
    expect(await client.selectAuthProfileWithRoleSnapshot(id, "stale", {}, { authProfileId: "retired" })).toBe(false)
    await client.updateLifecycleState(id, "inactive")
    const session = await client.read(id)
    expect(session?.name).toBe("Boundary")
    expect(session?.authProfileId).toBe("profile")
    expect(session?.lifecycleState).toBe("inactive")
    expect(session?.roleAssignments).toEqual({ defaults: {}, overrides: roles })
    // The catalog row carries the profile choice so auth owners never read
    // every session across the Worker boundary to learn it.
    const row = (await client.listMetadata()).sessions.find((candidate) => candidate.id === id)
    expect(row?.authProfileId).toBe("profile")
    expect(row?.lifecycleState).toBe("inactive")
    expect((await client.listActive()).sessions).toEqual([])
    await expect(client.updateLifecycleState(id, "inactive")).resolves.toBeUndefined()
    const deletion = await client.admitDeletion(id)
    const target = deletion.targets[0]
    if (!target) throw new Error("expected deletion root")
    await client.finalizeDeletionTarget(target)
    expect(await client.read(id)).toBeNull()
    unsubscribe()
    expect(changes).toEqual([
      { kind: "changed", sessionIds: [id] },
      { kind: "changed", sessionIds: [id] },
      { kind: "changed", sessionIds: [id] },
      { kind: "deleted", sessionId: id },
    ])
  })

  test("serves the reads of one tick with one request, whatever the number of readers", async () => {
    for (const readers of [3, 30]) {
      const fake = fakeManager()
      const service = createProjectStateSessionsService(fake.manager)
      const sent: ProjectStateSessionCommand[] = []
      const client = createProjectStateSessionManager({
        request(command) { sent.push(command); return service.request(structuredClone(command)) },
        subscribe: () => () => {},
      })
      const ids = Array.from({ length: readers }, (_, index) => `s${index}`)
      await Promise.all(ids.flatMap((id) => [client.listForIds([id]), client.read(id), client.listActive()]))
      expect(sent).toHaveLength(1)
      expect(fake.calls.filter(([name]) => name === "listForIds")).toEqual(ids.map((id) => ["listForIds", [id]]))
      expect(fake.calls.filter(([name]) => name === "listActive")).toHaveLength(1)
    }
  })

  test("never lets a write overtake a read issued before it, and a read after a write sees it", async () => {
    const fake = fakeManager()
    let label = "before"
    fake.manager.read = async () => ({ kind: "chat", command: "chat", conversationId: "c", label, lastUpdated: "then", lifecycleState: "inactive", executionCwd: PROJECT })
    fake.manager.updateLabel = async (_id, labels) => { label = labels.label ?? label; return true }
    const service = createProjectStateSessionsService(fake.manager)
    // The state Worker serves one request at a time, in the order they arrive.
    let served: Promise<unknown> = Promise.resolve()
    const client = createProjectStateSessionManager({
      request(command) {
        const result = served.then(() => service.request(structuredClone(command)))
        served = result
        return result
      },
      subscribe: () => () => {},
    })

    const [earlier, , later] = await Promise.all([client.read("c"), client.updateLabel("c", { label: "after" }, "user"), client.read("c")])

    expect(earlier?.label).toBe("before")
    expect(later?.label).toBe("after")
  })

  test("fails only the callers of the read that failed", async () => {
    const fake = fakeManager()
    fake.manager.listActive = async () => { throw new ParentPublicationContendedError("contended") }
    const { client } = connected(fake.manager)

    const [active, ids, session] = await Promise.allSettled([client.listActive(), client.listForIds(["a"]), client.read("a")])

    expect(active.status === "rejected" && active.reason).toBeInstanceOf(ParentPublicationContendedError)
    expect(ids).toEqual({ status: "fulfilled", value: catalog })
    expect(session).toEqual({ status: "fulfilled", value: null })
  })

  test("allocates local IDs without sending commands", () => {
    const commands: ProjectStateSessionCommand[] = []
    const client = createProjectStateSessionManager({
      async request(command) { commands.push(command); throw new Error("not used") },
      subscribe: () => () => {},
    })
    expect(client.allocateId()).toMatch(/^[0-9a-f]{12}$/)
    expect(commands).toEqual([])
  })
})
