import { afterEach, describe, expect, test } from "bun:test"
import type { RuntimeUiPatch, RuntimeUiPatchInput } from "../../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { composeRoleProtocolProjection } from "../../../../../../src/orchestration/app-service/auth/models/role-protocol-projection.js"
import { createRuntimeOwnership } from "../../../../../../src/orchestration/app-service/runtime/runtime-ownership.js"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager.js"
import { createWorkflowRunWriter } from "../../../../../../src/orchestration/modules/workflows/run-facts.js"
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestWorkflow } from "../../../session/_session-manager-fixtures.js"
import type { SessionManager, SessionMetadataChange } from "../../../../../../src/orchestration/session/manager.js"
import type { Session } from "../../../../../../src/orchestration/session/metadata/schemas.js"
import { roleCapture } from "../../../../../helpers/role-capture.js"
import { sessionServingLabel } from "../../../../../../src/protocol/auth/role-protocol-types.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { inMemoryEventReader } from "../../../../../helpers/in-memory-event-reader.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import type { ProviderConnectionCapture } from "../../../../../../src/orchestration/agent-runtime/request/model-runtime-capture.js"
import { buildDurableSubagentCreated } from "../../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { prepareSessionFactAppend } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { repoDefinitions } from "../../../../../helpers/project-definitions.js"
import type { FrontendEvent } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { authStatusCursor } from "../../../../../../src/protocol/auth/auth-status-protocol-types.js"

function chat(model: string): Session {
  return {
    label: "Chat",
    lastUpdated: "2026-08-31T00:00:00.000Z",
    lifecycleState: "active",
    executionCwd: "/scratch/flywheel-test",
    kind: "chat",
    command: "chat",
    conversationId: "conversation-1",
    roleAssignments: { defaults: {}, overrides: { chat: { model, effort: "medium" } } },
  }
}

afterEach(cleanupTmpRoot)

/** The role projection as the runtime composes it, over `manager`, with no
 *  workflow history, auth publication, profile edit, or, by default,
 *  availability move. */
function composedProjection(deps: {
  readonly manager: Pick<SessionManager, "subscribe" | "read">
  readonly publish: (input: RuntimeUiPatchInput) => RuntimeUiPatch
  readonly capture?: ProviderConnectionCapture
  readonly reader?: Parameters<typeof composeRoleProtocolProjection>[1]["reader"]
  readonly onAvailabilityMoved?: Parameters<typeof composeRoleProtocolProjection>[1]["onAvailabilityMoved"]
}) {
  const capture = deps.capture ?? roleCapture(["gpt-5", "gpt-6", "chat-model"])
  return composeRoleProtocolProjection(createRuntimeOwnership(() => {}), {
    manager: deps.manager,
    publish: deps.publish,
    reader: deps.reader ?? asAsyncEventReadSurface(inMemoryEventReader([])),
    userDataRoot: "/scratch",
    capture: async () => capture,
    definitions: repoDefinitions(),
    bus: { addListener: () => {}, removeListener: () => {} },
    onStored: () => () => {},
    onProfilesChanged: () => async () => {},
    onAvailabilityMoved: deps.onAvailabilityMoved ?? (() => () => {}),
  })
}

/** Chats over one route whose Fast offer the test switches, with the availability moves that announce the switch. */
function availabilityFixture() {
  const offered = new Set<string>()
  const asking = new Set<string>()
  const watchers = new Set<() => void>()
  let onChange: ((change: SessionMetadataChange) => void) | undefined
  let reads: string[] = []
  let published: [sessionId: string, label: string | undefined][] = []
  let drained = Promise.withResolvers<void>()
  const projection = composedProjection({
    manager: {
      subscribe: (listener) => { onChange = listener; return () => {} },
      read: async (sessionId) => {
        reads.push(sessionId)
        return { ...chat("gpt-6"), roleAssignments: { defaults: {}, overrides: { chat: { model: "gpt-6", effort: "medium", ...(asking.has(sessionId) ? { speed: "fast" } : {}) } } } }
      },
    },
    publish: (input) => {
      if (input.cursor.domain === "roles") {
        if (input.cursor.sessionId === "sentinel") drained.resolve()
        else published.push([input.cursor.sessionId, input.payload.kind === "roles.updated" ? sessionServingLabel(input.payload.roles) : undefined])
      }
      return { ...input, position: 1, prevPosition: 0 }
    },
    capture: roleCapture(["gpt-6"], {}, false, offered),
    onAvailabilityMoved: (onMove) => { watchers.add(onMove); return () => { watchers.delete(onMove) } },
  })
  // A deletion queues behind every refresh on the same lane, so its patch
  // marks the point after which no refresh push remains.
  const after = async (trigger: () => void) => {
    reads = []
    published = []
    drained = Promise.withResolvers<void>()
    trigger()
    onChange?.({ kind: "deleted", sessionId: "sentinel" })
    await drained.promise
    return { reads, published }
  }
  return {
    projection, offered, asking, watchers,
    move: () => after(() => { for (const watcher of watchers) watcher() }),
    change: (change: SessionMetadataChange) => after(() => onChange?.(change)),
  }
}

describe("role protocol projection", () => {
  test("the label names an effort and fast only while the model in use takes them, and the saved choice stays through a model that does not", async () => {
    let model = "gpt-6"
    const projection = composedProjection({
      manager: {
        subscribe: () => () => {},
        read: async () => ({ ...chat(model), roleAssignments: { defaults: {}, overrides: { chat: { model, effort: "medium", speed: "fast" } } } }),
      },
      publish: (input) => ({ ...input, position: 1, prevPosition: 0 }),
      capture: roleCapture(["gpt-5", "gpt-6", "gpt-plain"], {}, false, new Set(["gpt-6"]), new Set(["gpt-plain"])),
    })
    const labels: (string | undefined)[] = []
    for (const next of ["gpt-6", "gpt-5", "gpt-plain", "gpt-6"]) {
      model = next
      const view = await projection.snapshot("chat-1") ?? undefined
      expect(view?.assignments.chat).toEqual(view?.serving?.selection)
      expect(view?.serving?.selection?.speed).toBe("fast")
      labels.push(sessionServingLabel(view))
    }
    expect(labels).toEqual(["gpt-6 medium fast", "gpt-5 medium", "gpt-plain", "gpt-6 medium fast"])
    await projection.dispose()
  })

  test("does not publish a delayed read after disposal", async () => {
    const read = Promise.withResolvers<Session | null>()
    const started = Promise.withResolvers<void>()
    let listener: ((change: SessionMetadataChange) => void) | undefined
    let held = false
    const published: RuntimeUiPatchInput[] = []
    const projection = composedProjection({
      manager: {
        subscribe: (onChange) => { listener = onChange; return () => { listener = undefined } },
        read: async () => {
          if (!held) return null
          started.resolve()
          return await read.promise
        },
      },
      publish: (input) => { published.push(input); return { ...input, position: 1, prevPosition: 0 } },
    })
    await projection.snapshot("session-1")
    held = true
    listener?.({ kind: "changed", sessionIds: ["session-1"] })
    await started.promise
    const disposing = projection.dispose()
    read.resolve(chat("gpt-5"))
    await disposing
    expect(published).toEqual([])
    expect(listener).toBeUndefined()
  })
  test("publishes the current role snapshot for metadata changes and removals", async () => {
    const sessions = new Map<string, Session>([["session-1", chat("gpt-5")]])
    const listeners = new Set<(change: SessionMetadataChange) => void>()
    const published: RuntimeUiPatchInput[] = []
    const projection = composedProjection({
      manager: {
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        read: async (sessionId) => sessions.get(sessionId) ?? null,
      },
      publish: (input) => {
        published.push(input)
        return { ...input, position: published.length, prevPosition: published.length - 1 }
      },
    })

    expect(await projection.snapshot("session-1")).toMatchObject({ assignments: { chat: { model: "gpt-5", effort: "medium" } } })

    sessions.set("session-1", chat("gpt-6"))
    for (const listener of listeners) listener({ kind: "changed", sessionIds: ["session-1"] })
    await Bun.sleep(0)
    sessions.delete("session-1")
    for (const listener of listeners) listener({ kind: "deleted", sessionId: "session-1" })
    await Bun.sleep(0)

    expect(published).toMatchObject([
      {
        cursor: { scope: "session", domain: "roles", sessionId: "session-1" },
        payload: { kind: "roles.updated", roles: { assignments: { chat: { model: "gpt-6", effort: "medium" } } } },
      },
      {
        cursor: { scope: "session", domain: "roles", sessionId: "session-1" },
        payload: { kind: "roles.removed" },
      },
    ])

    await projection.dispose()
    expect(listeners.size).toBe(0)
  })
  test.each(["explorer", "chat"])("publishes the %s child's runner selection and a viewer edit on the same cursor", async (roleId) => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    try {
      // The child's run names the agent that serves it: a persona with its
      // own role, or the general agent, which the chat role serves.
      await asAsyncEventWriter(store).append(prepareSessionFactAppend("child", buildDurableSubagentCreated({
        childSessionId: "child", childRunId: "run", conversationId: "child-conversation",
        parentSessionId: "parent", parentConversationId: "parent-conversation", parentToolCallId: "parent-tool",
        persona: roleId === "chat" ? { name: "general", kind: "general" } : { name: "explorer", kind: "persona" },
        capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "test" },
        admittedModuleIds: [], skillsRevision: 1, model: "persona-model", tools: [], executionCwd: "/scratch/flywheel-test",
        budget: { maxTurns: 10, maxTokens: 1000 }, parentDepth: 0, description: "child",
      })))
      let snapshot = { defaults: {}, overrides: {} }
      let listener: ((change: SessionMetadataChange) => void) | undefined
      const published: RuntimeUiPatchInput[] = []
      const changed = Promise.withResolvers<void>()
      const projection = composedProjection({
        manager: {
          subscribe: (fn) => { listener = fn; return () => {} },
          read: async (sessionId) => sessionId !== "child" ? null : {
            label: "Child", lastUpdated: "2026-08-31T00:00:00.000Z", lifecycleState: "active", executionCwd: "/scratch/flywheel-test",
            kind: "subagent", command: "subagent", conversationId: "child-conversation",
            launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "parent-tool" },
            roleAssignments: snapshot,
          },
        },
        reader: deps.projectionReader,
        capture: roleCapture(["chat-model", "persona-model", "edited-model"], {
          chat: { model: "chat-model", effort: "low" },
          explorer: { model: "persona-model", effort: "high" },
        }),
        publish: (input) => { published.push(input); changed.resolve(); return { ...input, position: 1, prevPosition: 0 } },
      })
      expect(sessionServingLabel(await projection.snapshot("child") ?? undefined)).toBe(roleId === "chat" ? "chat-model low" : "persona-model high")
      expect((await projection.snapshot("child"))?.serving?.slot).toEqual({ kind: "role", roleId })
      snapshot = { defaults: {}, overrides: { [roleId]: { model: "edited-model", effort: "medium" } } }
      listener?.({ kind: "changed", sessionIds: ["child"] })
      await changed.promise
      expect(published).toMatchObject([{
        cursor: { scope: "session", domain: "roles", sessionId: "child" },
        payload: { kind: "roles.updated", roles: { serving: { selection: { model: "edited-model", effort: "medium" } } } },
      }])
      expect(sessionServingLabel(await projection.snapshot("child") ?? undefined)).toBe("edited-model medium")
      // A session Chat setting takes over a persona child, and becomes its serving seat.
      snapshot = { defaults: {}, overrides: { chat: { model: "chat-model", effort: "high" } } }
      expect((await projection.snapshot("child"))?.serving).toEqual({ slot: { kind: "role", roleId: "chat" }, selection: { model: "chat-model", effort: "high" } })
      await projection.dispose()
    } finally {
      store.close()
    }
  })
  test.each([3, 30])("a run settings change reads the run policy once for %s card rows", async (members) => {
    const { deps, store } = makeDepsWithStore(makeTmpDir())
    try {
      const manager = createSessionManager(deps)
      const workflowId = await publishTestWorkflow(manager)
      const requests = countStateRequests(deps.projectionReader)
      const ids = Array.from({ length: members }, (_, index) => `agent-${index}`)
      const published: string[] = []
      const settled = Promise.withResolvers<void>()
      const projection = composeRoleProtocolProjection(createRuntimeOwnership(() => {}), {
        manager: {
          subscribe: () => () => {},
          read: async (sessionId) => ({
            label: sessionId, lastUpdated: "2026-08-31T00:00:00.000Z", lifecycleState: "active", kind: "workflow-agent", command: "workflow-agent",
            conversationId: `${sessionId}-conversation`, launchedFrom: { parentSessionId: workflowId, toolUseId: "launch" },
            workflowMembership: { kind: "attempt", workflowId, attemptId: `${workflowId}:node:1:attempt:1` }, roleAssignments: { defaults: {}, overrides: {} },
          }),
        },
        publish: (input) => {
          if (input.cursor.domain === "roles") published.push(input.cursor.sessionId)
          if (published.length === members) settled.resolve()
          return { ...input, position: 1, prevPosition: 0 }
        },
        reader: requests.reader,
        userDataRoot: "/scratch",
        capture: async () => roleCapture(["chat-model"]),
        definitions: { personas: () => new Map() },
        bus: { addListener: () => {}, removeListener: () => {} },
        onStored: (listener) => store.onStored(listener),
        onProfilesChanged: () => async () => {},
        onAvailabilityMoved: () => () => {},
      })
      for (const id of ids) await projection.snapshot(id)
      requests.take()
      const writer = createWorkflowRunWriter(deps.projectionReader, (...args) => manager.commitWorkflow(...args))
      expect(await writer.update(workflowId, (run) => ({ ...run, roleAssignments: { ...run.roleAssignments, overrides: { "workflow-agent": { model: "chat-model", effort: "high" } } } }))).toBeTruthy()
      await settled.promise
      expect(published.toSorted()).toEqual(ids.toSorted())
      expect(requests.take().map(({ method, aggregateId }) => [method, aggregateId])).toEqual([["readPage", `workflow:${workflowId}`]])
      await projection.dispose()
    } finally {
      store.close()
    }
  })
  test("a profile role edit and an auth publication burst each push every held reading once", async () => {
    const ids = ["chat-1", "chat-2", "chat-3"]
    let profiles: (() => void) | undefined
    let onPatch: ((event: FrontendEvent) => void) | undefined
    let onChange: ((change: SessionMetadataChange) => void) | undefined
    let published: string[] = []
    let drained = Promise.withResolvers<void>()
    const projection = composeRoleProtocolProjection(createRuntimeOwnership(() => {}), {
      manager: { subscribe: (listener) => { onChange = listener; return () => {} }, read: async () => chat("chat-model") },
      publish: (input) => {
        if (input.cursor.domain !== "roles") return { ...input, position: 1, prevPosition: 0 }
        if (input.cursor.sessionId === "sentinel") drained.resolve()
        else published.push(input.cursor.sessionId)
        return { ...input, position: 1, prevPosition: 0 }
      },
      reader: asAsyncEventReadSurface(inMemoryEventReader([])),
      userDataRoot: "/scratch",
      capture: async () => roleCapture(["chat-model"]),
      definitions: { personas: () => new Map() },
      bus: { addListener: (listener) => { onPatch = listener }, removeListener: () => {} },
      onStored: () => () => {},
      onProfilesChanged: (changed) => { profiles = changed; return async () => {} },
      onAvailabilityMoved: () => () => {},
    })
    // A deletion queues behind every refresh on the same lane, so its patch
    // marks the point after which no refresh push remains.
    const pushes = async (trigger: () => void) => {
      published = []
      drained = Promise.withResolvers<void>()
      trigger()
      onChange?.({ kind: "deleted", sessionId: "sentinel" })
      await drained.promise
      return published.toSorted()
    }
    for (const id of ids) await projection.snapshot(id)
    expect(await pushes(() => profiles?.())).toEqual(ids)
    // One unscoped auth publication patches the defaults and then every session.
    expect(await pushes(() => {
      for (const scope of [{ kind: "defaults" } as const, ...ids.map((sessionId) => ({ kind: "session" as const, sessionId }))]) {
        onPatch?.({ type: "patch", patch: { cursor: authStatusCursor(scope), position: 1, prevPosition: 0, payload: { kind: "roles.removed" } } })
      }
    })).toEqual(ids)
    await projection.dispose()
  })
  test.each([3, 30])("an availability move reads only the held session that asks for Fast among %s, and pushes only a changed label", async (members) => {
    const { projection, offered, asking, move } = availabilityFixture()
    asking.add("chat-0")
    for (let index = 0; index < members; index++) await projection.snapshot(`chat-${index}`)
    expect(await move()).toEqual({ reads: ["chat-0"], published: [] })
    offered.add("gpt-6")
    expect(await move()).toEqual({ reads: ["chat-0"], published: [["chat-0", "gpt-6 medium fast"]] })
    expect(await move()).toEqual({ reads: ["chat-0"], published: [] })
    offered.clear()
    expect(await move()).toEqual({ reads: ["chat-0"], published: [["chat-0", "gpt-6 medium"]] })
    await projection.dispose()
  })
  test("availability is watched only while a held session asks for Fast", async () => {
    const { projection, asking, watchers, change } = availabilityFixture()
    await projection.snapshot("chat-1")
    expect(watchers.size).toBe(0)
    asking.add("chat-1").add("chat-2")
    await change({ kind: "changed", sessionIds: ["chat-1"] })
    await projection.snapshot("chat-2")
    expect(watchers.size).toBe(1)
    asking.delete("chat-1")
    await change({ kind: "changed", sessionIds: ["chat-1"] })
    expect(watchers.size).toBe(1)
    await change({ kind: "deleted", sessionId: "chat-2" })
    expect(watchers.size).toBe(0)
    await projection.snapshot("chat-2")
    expect(watchers.size).toBe(1)
    await projection.dispose()
    expect(watchers.size).toBe(0)
    await projection.snapshot("chat-2")
    expect(watchers.size).toBe(0)
  })
  test("a move still corrects one client's label after another client read the newer one", async () => {
    const { projection, offered, asking, move } = availabilityFixture()
    asking.add("chat-1")
    expect(sessionServingLabel(await projection.snapshot("chat-1") ?? undefined)).toBe("gpt-6 medium")
    offered.add("gpt-6")
    expect(sessionServingLabel(await projection.snapshot("chat-1") ?? undefined)).toBe("gpt-6 medium fast")
    expect((await move()).published).toEqual([["chat-1", "gpt-6 medium fast"]])
    expect((await move()).published).toEqual([])
    await projection.dispose()
  })
  test.each([3, 30])("a local edit reads only the changed session among %s card rows", async (members) => {
    let listener: ((change: SessionMetadataChange) => void) | undefined
    const requests = countStateRequests(asAsyncEventReadSurface(inMemoryEventReader([])))
    const reads: string[] = []
    const completed = Promise.withResolvers<void>()
    const projection = composedProjection({
      manager: {
        subscribe: (fn) => { listener = fn; return () => {} },
        read: async (sessionId) => { reads.push(sessionId); return chat("chat-model") },
      },
      reader: requests.reader,
      publish: (input) => { completed.resolve(); return { ...input, position: 1, prevPosition: 0 } },
    })
    for (let index = 0; index < members; index++) await projection.snapshot(`agent-${index}`)
    requests.take()
    reads.length = 0
    listener?.({ kind: "changed", sessionIds: ["agent-0"] })
    await completed.promise
    expect(reads).toEqual(["agent-0"])
    expect(requests.take()).toEqual([])
    await projection.dispose()
  })
})
