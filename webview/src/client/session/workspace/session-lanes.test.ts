import assert from "node:assert/strict"
import { test } from "node:test"
import type { FrontendEvent, RuntimeQuery, RuntimeQueryResult, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { RuntimeCallTimeout } from "../../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { jest } from "bun:test"
import { fakeLanes, LANE_BREAK } from "../../../../../tests/helpers/fake-lanes.js"
import { Layer } from "effect"
import { Socket } from "effect/socket"
import { createWorkspace } from "../client-workspace.js"
import { headlessClient } from "../../../session-host-loader-fixture.js"
import { memoryStorage } from "../../../test-support/browser-storage-fixture.js"
import { fakeConnection } from "../../../test-support/session-connection-fixture.js"
import type { HostCapabilities } from "../../../host.js"
import { detailView, tailWindow } from "../../../../../tests/helpers/runtime-views.js"
import { runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"

const CHAT: SessionCatalogRow = { id: "chat-1", kind: "chat", title: "Chat", lifecycleState: "inactive", inputMode: { kind: "chat" }, notices: [], lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/project", totalsLoading: true }

/** A runtime whose lanes the test opens and breaks. `hold` names the reads
 *  that never answer, `lose` the reads that fail with their lane, `catalog`
 *  holds the catalog read until it resolves, and `gone` names the sessions
 *  whose detail says the runtime does not have them. */
function laneConnection(options: { readonly hold?: readonly string[]; readonly lose?: readonly string[]; readonly catalog?: Promise<void>; readonly gone?: readonly string[] } = {}) {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const lanes = fakeLanes({ open: false })
  const reads: string[] = []
  const base = fakeConnection([])
  const answer = runtimeQuery({
    snapshot: async () => {
      await options.catalog
      return { rows: [CHAT], activeRuntimeCount: 0, errors: [], snapshotPosition: 0, runtimeVersion: "test", runtimeBuildId: null, projectRoot: "/project", projectShell: "Bash", chatDefault: { kind: "none" }, executor: { kind: "serving" }, service: { kind: "serving" } }
    },
    sessionDetailSnapshot: async (request) => ({ snapshotPosition: 0, views: request.sessionIds.map((sessionId) => ({ sessionId, view: options.gone?.includes(sessionId) ? null : detailView({ ...CHAT, id: sessionId }) })) }),
    updateSnapshot: async () => ({ update: { revision: 1, autoInstall: { persisted: true, forcedOff: false, effective: true }, status: { kind: "installed", version: "1.0.0" } }, snapshotPosition: 0 }),
    modelAssignments: async () => [],
    outputWindow: async () => tailWindow([], { consistencyToken: "lanes" }),
  }, base.query)
  function query<Q extends RuntimeQuery>(request: Q): Promise<RuntimeQueryResult<Q>> {
    reads.push(request.type)
    if (options.hold?.includes(request.type)) return new Promise<never>(() => {})
    if (options.lose?.includes(request.type)) return Promise.reject(new RuntimeLaneLost(new Error("the runtime event lane ended")))
    return answer(request)
  }
  const connection: RuntimeConnection = {
    ...base,
    ...lanes.client,
    state: "connecting",
    query,
    resume() {},
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return {
    connection,
    lanes,
    count: (type: string) => reads.filter((read) => read === type).length,
    reads,
    breakLane() {
      lanes.end()
      for (const listener of listeners) listener(LANE_BREAK)
    },
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

test("the page reads nothing before its first lane, and the first lane reads each workspace reading once", async () => {
  const fake = laneConnection()
  const session = createWorkspace({ connection: fake.connection }).openView()
  await settle()
  assert.deepEqual(fake.reads, [])

  fake.lanes.open()
  await settle()
  assert.equal(fake.count("commandUsageSnapshot"), 0)
  for (const type of ["snapshot", "updateSnapshot", "commandCatalog", "gitSnapshot", "waitingSessionsSnapshot", "unreadChatsSnapshot"]) assert.equal(fake.count(type), 1, type)
  session.workspace.dispose()
})

test("a lane break reads nothing, and the next lane reads the workspace again", async () => {
  const fake = laneConnection()
  const original = fake.connection.query
  let snapshots = 0
  fake.connection.query = async request => {
    if (request.type === "snapshot" && ++snapshots === 1) throw RuntimeCallTimeout.forDeadline(5_000)
    return original(request)
  }
  // The fake clock holds recovery callbacks until the test advances them.
  jest.useFakeTimers()
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    fake.lanes.open()
    await settle()
    assert.equal(snapshots, 1)
    assert.ok(jest.getTimerCount() > 0, "the timed-out catalog waits for backoff")
    const before = fake.reads.length

    fake.breakLane()
    await settle()
    assert.equal(fake.reads.length, before)

    fake.lanes.open()
    await settle()
    assert.equal(snapshots, 2, "the next lane reads the catalog without advancing the backoff clock")
    for (const type of ["updateSnapshot", "commandCatalog"]) assert.equal(fake.count(type), 2, type)
  } finally { session.workspace.dispose(); jest.useRealTimers() }
})

// The page that a reload or a reopened tab replaced handed over messages it
// had not delivered. Their chat shows them queued at once, not after the
// first lane, which a connection that stays down never opens.
test("a reloaded page that took over waiting messages shows their chat with them queued before any lane opens", async () => {
  const fake = laneConnection()
  const unsent = [{ sessionId: "chat-1", id: "u1", input: { text: "still waiting", submissionIds: ["u1"] }, timestamp: 0 }]
  const session = createWorkspace({ connection: fake.connection, unsent }).openView({ initialSessionId: "chat-1" })
  await settle()
  assert.equal(session.sessionId, "chat-1")
  assert.deepEqual(session.localSubmissions.map((entry) => [entry.input.text, entry.delivery.kind]), [["still waiting", "waiting"]])
  assert.equal(session.opening?.failure, undefined)

  fake.lanes.open()
  await settle()
  assert.equal(session.sessionId, "chat-1")
  assert.equal(fake.count("snapshot"), 1)
  session.workspace.dispose()
})

test("a cold load whose session the detail says is gone before the catalog answers stays opening, then opens the default chat and says so", async () => {
  const catalog = Promise.withResolvers<void>()
  const fake = laneConnection({ catalog: catalog.promise, gone: ["gone"] })
  const session = createWorkspace({ connection: fake.connection }).openView({ initialSessionId: "gone" })
  fake.lanes.open()
  await settle()
  // The session the pane opens instead is a catalog row, so the pane waits
  // for the catalog rather than saying that the project has no other chat.
  assert.equal(session.sessionId, "gone")
  assert.notEqual(session.opening, undefined)
  assert.deepEqual(session.notices, [])

  catalog.resolve()
  await settle()
  assert.equal(session.sessionId, "chat-1")
  assert.equal(session.opening, undefined)
  assert.deepEqual(session.notices.map(({ title, message }) => ({ title, message })), [
    { title: "Session not found", message: "Flywheel could not find that session, so it opened another one." },
  ])
  session.workspace.dispose()
})

const relayCapability: NonNullable<HostCapabilities["remote"]> = {
  deviceId: "phone",
  snapshot: () => ({ deviceLabel: "Phone", selected: undefined, pairing: { status: "idle" }, runtimes: [] }),
  onChange: () => () => {}, pair: async () => {}, setLabel: async () => {}, select() {}, forget: async () => {},
  createProject: async (runtimeId) => ({ runtimeId, placementId: "created" }),
}

/** A browser page for whole mounts, with its own session storage. Answers the restore. */
function pageGlobals() {
  const saved = ["document", "sessionStorage"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: memoryStorage() })
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    visibilityState: "visible", addEventListener() {}, removeEventListener() {},
  } })
  return {
    restore() {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

/** Mounts the whole client on `fake`, as a host does on a page load. */
function mountPage(fake: ReturnType<typeof laneConnection>, capabilities: HostCapabilities = {}) {
  headlessClient.setConnection(fake.connection)
  return headlessClient.mountForTest({
    socket: Socket.layerWebSocket("ws://localhost").pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    capabilities,
  })
}

// The page goes away as a browser unloads it: one pagehide, which the host
// answers only through its capability, never by disposing the client itself.
test("a reloaded page reads the transcript of the session it showed in its first burst, before the catalog answers", async () => {
  const page = pageGlobals()
  try {
    const before = laneConnection()
    let closes = 0
    const close = before.connection.close
    before.connection.close = async () => { closes += 1; await close.call(before.connection) }
    mountPage(before, { releaseOnPageHide: true })
    before.lanes.open()
    await settle()
    assert.equal(headlessClient.session.sessionId, "chat-1")
    dispatchEvent(new Event("pagehide"))
    assert.equal(closes, 1, "the page lets its client go when it hides")

    const after = laneConnection({ hold: ["snapshot"] })
    const second = mountPage(after)
    after.lanes.open()
    await settle()
    assert.equal(headlessClient.session.sessionId, "chat-1")
    assert.equal(after.count("outputWindow"), 1, "the transcript read does not wait for the catalog")
    assert.equal(after.count("snapshot"), 1)
    second.dispose()
  } finally { page.restore() }
})

test("a page that ends with no event reopens the chat its tab read last, and a page of a relay opens only what it is asked for", async () => {
  const page = pageGlobals()
  try {
    const before = laneConnection()
    const first = mountPage(before)
    before.lanes.open()
    await settle()
    assert.equal(headlessClient.session.sessionId, "chat-1")
    first.dispose()

    // The tab of a relay page can have read another project's chat last.
    for (const [capabilities, opened] of [[{}, "chat-1"], [{ remote: relayCapability }, undefined]] as const) {
      const after = laneConnection({ hold: ["snapshot"] })
      const next = mountPage(after, capabilities)
      after.lanes.open()
      await settle()
      assert.equal(headlessClient.session.sessionId, opened)
      assert.equal(after.count("outputWindow"), opened === undefined ? 0 : 1)
      next.dispose()
    }
  } finally { page.restore() }
})

test("a workspace read lost with its lane shows no failure", async () => {
  const diagnostics: string[] = []
  const fake = laneConnection({ lose: [
    "snapshot", "authStatusSnapshot", "updateSnapshot", "commandCatalog", "configSnapshot", "gitSnapshot", "waitingSessionsSnapshot", "unreadChatsSnapshot", "modelAssignments",
    "moduleSnapshot", "gitAiAttributionSnapshot", "definitionStalenessSnapshot", "githubStatusSnapshot", "mcpStatusSnapshot", "papercutCountSnapshot", "projectNotificationSnapshot", "remoteSnapshot", "storageSnapshot", "cloudAgentsSnapshot", "triggerSnapshot",
  ] })
  const session = createWorkspace({ connection: fake.connection, onDiagnostic: (message) => { diagnostics.push(message) } }).openView()
  fake.lanes.open()
  await settle()
  assert.deepEqual(diagnostics, [])
  session.workspace.dispose()
})
