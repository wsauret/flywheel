import assert from "node:assert/strict"
import { test } from "node:test"
import { createRuntimeSession } from "../session.js"
import { authView, fakeConnection, provider, settle } from "../../../test-support/session-connection-fixture.js"
import type { FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeAuthStatusSnapshotResult } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { configView, modulesView } from "../../../../../tests/helpers/runtime-views.js"
import { selectionConnection } from "../session-selection-fixture.js"
import { createViewProjection } from "../view-state.js"

test("the shown chat owns auth and profile settings across late reads, patches and returns", async () => {
  const base = selectionConnection()
  const listeners = new Set<(event: FrontendEvent) => void>()
  const pending = Promise.withResolvers<RuntimeAuthStatusSnapshotResult>()
  const reads: string[] = []
  const work = {
    ...authView([provider()]),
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
      profiles: { work: { gitAiAttribution: true, allowTrainingRoutes: true, providers: {}, roles: {} } },
    }) }),
  }, base.query)
  const session = createRuntimeSession({ connection: {
    ...base, query,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  } })
  try {
    await settle()
    assert.equal(session.sessionId, "cold-chat")
    const current = () => session.settings
    assert.equal(current(), undefined, "never show defaults while chat auth is pending")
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
    assert.equal(frame.authStatus?.auth.subscriptionSpendConsent.profileId, "work")
    assert.equal(frame.defaultAuthStatus?.auth.profile.id, "default")
    assert.equal(session.providerSetup, "usable")
    for (const listener of listeners) listener({ type: "patch", patch: {
      cursor: { scope: "session", domain: "auth", sessionId: "cold-chat" },
      position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth: authView([]) },
    } })
    assert.equal(current()?.profileId, "default")
    assert.equal(current()?.gitAiAttribution, false)
    assert.equal(session.providerSetup, "none")
    assert.deepEqual(reads, ["defaults", "cold-chat", "cold-workflow"])
    await session.refreshAuth({ kind: "session", sessionId: "cold-workflow" })
    assert.equal(reads.at(-1), "cold-workflow", "a late save refreshes the original tab")
    assert.equal(session.authStatus?.snapshotPosition, 1)
  } finally { session.dispose() }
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
  const session = createRuntimeSession({ connection })
  const status = () => session.authStatus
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
  session.dispose()
})

test("an unanswered auth read is not treated as no providers", async () => {
  const session = createRuntimeSession({ connection: fakeConnection("never-answers") })
  await settle()
  // Otherwise every user sees the setup screen for as long as the read takes,
  // including the ones who connected a provider months ago.
  assert.equal(session.providerSetup, "loading")
  assert.deepEqual(session.providers, [])
  session.dispose()
})

test("a read that finds nothing connected opens the setup screen", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([provider({ source: "unconfigured" })]),
  })
  await settle()
  assert.equal(session.providerSetup, "none")
  assert.equal(session.providers.length, 1)
  assert.equal(session.providers[0]?.connected, false)
  session.dispose()
})

test("an expired credential does not count as usable", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([provider({ source: "oauth", expired: true })]),
  })
  await settle()
  // The panel must send this user back through login rather than let them ask a
  // question that will fail on the first token.
  assert.equal(session.providerSetup, "none")
  assert.equal(session.providers[0]?.expired, true)
  session.dispose()
})

test("one working provider is enough, alongside broken ones", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([
      provider({ providerId: "openai", displayName: "OpenAI", source: "unconfigured" }),
      provider({ providerId: "anthropic", displayName: "Anthropic", source: "stored_key" }),
    ]),
  })
  await settle()
  assert.equal(session.providerSetup, "usable")
  session.dispose()
})

test("a rejected credential is reported as rejected, not as never connected", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([provider({ source: "invalid" })]),
  })
  await settle()
  assert.equal(session.providerSetup, "none")
  assert.equal(session.providers[0]?.source, "invalid")
  session.dispose()
})

test("a misconfigured provider carries the loader's reason", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([provider({ source: "misconfigured", detail: "missing base_url" })]),
  })
  await settle()
  // Telling this user to "paste an API key" sends them to do something that
  // cannot fix it.
  assert.equal(session.providers[0]?.detail, "missing base_url")
  session.dispose()
})

test("only model providers are offered", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([
      provider({ providerId: "tavily", displayName: "Tavily", group: "web", source: "unconfigured" }),
    ]),
  })
  await settle()
  // A search key in the "connect a model provider" list sends the user to
  // configure something that will not make the panel work.
  assert.deepEqual(session.providers, [])
  session.dispose()
})

test("providers are listed in a stable order", async () => {
  const session = createRuntimeSession({
    connection: fakeConnection([
      provider({ providerId: "openai", displayName: "OpenAI", source: "unconfigured" }),
      provider({ providerId: "anthropic", displayName: "Anthropic", source: "unconfigured" }),
    ]),
  })
  await settle()
  // The runtime does not promise an order, and a list that reshuffles under the
  // cursor is a list people mis-click.
  assert.deepEqual(session.providers.map((entry) => entry.displayName), ["Anthropic", "OpenAI"])
  session.dispose()
})
