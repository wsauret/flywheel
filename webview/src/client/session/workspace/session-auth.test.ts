import { currentOf, shownOf } from "../../../../../src/protocol/runtime/reading.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkspace } from "../client-workspace.js"
import { authView, fakeConnection, provider, settle } from "../../../test-support/session-connection-fixture.js"
import type { FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeAuthStatusSnapshotResult } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { configView, modulesView } from "../../../../../tests/helpers/runtime-views.js"
import { selectionConnection } from "../navigation/session-selection-fixture.js"
import { createViewProjection } from "../view-state.js"

test("the shown chat owns auth and profile settings across late reads, patches and returns", async () => {
  const base = selectionConnection()
  const listeners = new Set<(event: FrontendEvent) => void>()
  const pending = Promise.withResolvers<RuntimeAuthStatusSnapshotResult>()
  const reads: string[] = []
  const work = {
    ...authView([provider({ providerId: "openai", source: "unconfigured", displayName: "OpenAI" }), provider()]),
    profile: { ...authView([]).profile, id: "work", displayName: "Work" },
    subscriptionSpendConsent: { ...authView([]).subscriptionSpendConsent, profileId: "work" },
  }
  const query = runtimeQuery({
    authStatusSnapshot: ({ scope }) => {
      reads.push(scope.kind === "session" ? scope.sessionId : "defaults")
      if (scope.kind === "session" && scope.sessionId === "cold-chat") return pending.promise
      return { snapshotPosition: 0, auth: authView([]) }
    },
    moduleSnapshot: () => ({ snapshotPosition: 0, capabilities: modulesView() }),
    configSnapshot: () => ({ snapshotPosition: 0, config: configView({
      theme: "nord",
      profiles: { work: { gitAiAttribution: true, allowTrainingRoutes: true, providers: {}, roles: {} } },
    }) }),
  }, base.query)
  const session = createWorkspace({ connection: {
    ...base, query,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  } }).openView()
  try {
    await settle()
    assert.equal(session.sessionId, "cold-chat")
    const current = () => currentOf(session.panelSettings)?.value
    assert.equal(current(), undefined, "never show defaults while chat auth is pending")
    assert.equal(session.workspace.settings?.theme, "nord", "what holds for every chat waits for no login")
    await session.select("cold-workflow")
    await settle()
    pending.resolve({ snapshotPosition: 0, auth: work })
    await settle()
    assert.equal(current()?.profileId, "default")
    assert.equal(session.providerSetup, "none")
    await session.select("cold-chat")
    assert.equal(current()?.profileId, "work")
    assert.equal(current()?.profile.displayName, "Work")
    assert.equal(current()?.gitAiAttribution, true)
    const frame = createViewProjection()(session)
    assert.equal(shownOf(frame.authStatus)?.auth.subscriptionSpendConsent.profileId, "work")
    assert.equal(frame.defaultAuthStatus.kind === "ready" && frame.defaultAuthStatus.value.auth.profile.id, "default")
    assert.equal(session.providerSetup, "usable")
    for (const listener of listeners) listener({ type: "patch", patch: {
      cursor: { scope: "session", domain: "auth", sessionId: "cold-chat" },
      position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth: authView([]) },
    } })
    assert.equal(current()?.profileId, "default")
    assert.equal(current()?.gitAiAttribution, false)
    assert.equal(session.providerSetup, "none")
    assert.deepEqual(reads, ["defaults", "cold-chat", "cold-workflow"])
    await session.workspace.refreshAuth({ kind: "session", sessionId: "cold-workflow" })
    assert.equal(reads.at(-1), "cold-workflow", "a late save refreshes the original tab")
    assert.equal(shownOf(session.authStatus)?.snapshotPosition, 1)
  } finally { session.workspace.dispose() }
})

test("auth intake holds early settlement patches and rejects stale ones", async () => {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const authSnapshot = Promise.withResolvers<RuntimeAuthStatusSnapshotResult>()
  const base = fakeConnection([])
  let authReads = 0
  const query = runtimeQuery({ authStatusSnapshot: async () => {
    authReads += 1
    return await authSnapshot.promise
  } }, base.query)
  const connection: RuntimeConnection = {
    ...base,
    query,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const session = createWorkspace({ connection }).openView()
  const status = () => shownOf(session.authStatus)
  const settlement = { kind: "failed" as const, operationId: "oauth-operation", providerId: "chatgpt", message: "OAuth state mismatch" }
  const auth = { ...authView([]), settlement }

  for (const listener of listeners) {
    listener({
      type: "patch",
      patch: {
        cursor: { scope: "workspace", domain: "auth" },
        position: 2,
        prevPosition: 1,
        payload: { kind: "auth.changed", auth },
      },
    })
  }

  assert.equal(status(), undefined)
  await settle()
  assert.equal(session.providerSetup, "loading", "an unanswered auth read is not an empty provider list")
  assert.deepEqual(session.providers, [])
  authSnapshot.resolve({ auth: authView([]), snapshotPosition: 1 })
  await settle()
  assert.equal(authReads, 1)
  assert.equal(status()?.snapshotPosition, 2)
  assert.deepEqual(status()?.auth.settlement, settlement)

  for (const listener of listeners) {
    listener({
      type: "patch",
      patch: {
        cursor: { scope: "workspace", domain: "auth" },
        position: 1,
        prevPosition: 0,
        payload: { kind: "auth.changed", auth: { ...auth, settlement: { kind: "completed", operationId: "stale", providerId: "chatgpt" } } },
      },
    })
  }
  assert.equal(authReads, 1)
  assert.deepEqual(status()?.auth.settlement, settlement)
  session.workspace.dispose()
})

test("a login's notice outlives the views that follow it before the next paint, until another notice replaces it", async () => {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const session = createWorkspace({ connection: {
    ...fakeConnection([]),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  } }).openView()
  try {
    await settle()
    let position = shownOf(session.authStatus)?.snapshotPosition ?? 0
    const publish = (auth: RuntimeAuthStatusSnapshotResult["auth"]) => {
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: { scope: "workspace", domain: "auth" }, position: position + 1, prevPosition: position, payload: { kind: "auth.changed", auth },
      } })
      position += 1
    }
    const login = { operationId: "login", providerId: "chatgpt" }
    const inputRefusal = { ...login, kind: "input-refused" as const, message: "Refused.", attempt: 1 }
    const settlement = { ...login, kind: "completed" as const }
    publish({ ...authView([]), inputRefusal })
    publish({ ...authView([]), settlement })
    // The runtime publishes the login's end and the renewed provider list within a few milliseconds.
    publish(authView([provider({ providerId: "chatgpt" })]))
    assert.equal(shownOf(session.authStatus)?.snapshotPosition, position)
    assert.deepEqual(shownOf(session.authStatus)?.auth.providers.map(({ providerId }) => providerId), ["chatgpt"])
    assert.deepEqual(shownOf(session.authStatus)?.auth.settlement, settlement)
    assert.equal(shownOf(session.authStatus)?.auth.inputRefusal, undefined)
  } finally { session.workspace.dispose() }
})

test("only model providers appear in display order, and none of these credentials can serve a chat", async () => {
  const session = createWorkspace({ connection: fakeConnection([
      provider({ providerId: "tavily", displayName: "Tavily", group: "web", source: "stored_key" }),
      provider({ providerId: "openai", displayName: "OpenAI", source: "unconfigured" }),
      provider({ providerId: "chatgpt", displayName: "ChatGPT", source: "oauth", expired: true }),
      provider({ providerId: "custom", displayName: "Custom", source: "misconfigured", detail: "missing base_url" }),
      provider({ source: "invalid" }),
    ]) }).openView()
  try {
    await settle()
    assert.equal(session.providerSetup, "none")
    assert.deepEqual(session.providers.map(entry => entry.displayName), ["Anthropic", "ChatGPT", "Custom", "OpenAI"])
    assert.equal(session.providers[0]?.source, "invalid")
    assert.equal(session.providers[1]?.expired, true)
    assert.equal(session.providers[2]?.detail, "missing base_url")
    assert.equal(session.providers[3]?.connected, false)
  } finally { session.workspace.dispose() }
})
