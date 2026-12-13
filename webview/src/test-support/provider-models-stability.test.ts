import assert from "node:assert/strict"
import { test } from "node:test"
import type { ProviderModelRow } from "../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import { loadStabilityFixture } from "../modules/workflows/stability-fixture-loader.js"
import { authView } from "./session-connection-fixture.js"

const fixture = await loadStabilityFixture()

test("Available models filters without narrowing Deselect all, serializes account controls and recovers a stale write", async () => {
  const mounted = fixture.mountProviderModels({ kind: "provider-models", profileId: "work", scope: { kind: "defaults" } })
  try {
    const rows = ["Alpha", "Beta"].map(modelId => ({ modelId, checked: true, optInAvailable: true, configured: true }))
    mounted.resolveRows(rows)
    await mounted.ready()
    assert.match(mounted.text(), /Work/)
    const alpha = mounted.rowNamed("Alpha")
    mounted.filter("ALP")
    assert.equal(mounted.rowNamed("Alpha"), alpha)
    assert.equal(mounted.rowNamed("Beta"), undefined)
    assert.ok(mounted.press("Deselect all"))
    await mounted.ready()
    const target = { kind: "singleton", providerId: "default-provider" }
    assert.deepEqual(mounted.mutations(), [{ type: "provider_models.deselect_all", target, queriedProfileId: "work", queriedEligibilityRevision: 1 }])
    mounted.settleDispatch("stale provider-model preference mutation")
    await mounted.ready()
    assert.match(mounted.reports().at(-1) ?? "", /review/i)
    mounted.resolveRows(rows)
    await mounted.ready()
    assert.equal(mounted.rowNamed("Alpha"), alpha)
    mounted.toggle("Include and prefer free routes")
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1), { type: "provider_free_routes.set", target, enabled: true, queriedProfileId: "work", queriedEligibilityRevision: 2 })
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolveRows(rows)
    await mounted.ready()
    mounted.toggle("Auto-enable new models")
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1), { type: "provider_models.set_auto_enable", target, enabled: false, queriedProfileId: "work", queriedEligibilityRevision: 3 })
  } finally { mounted.dispose() }
})

for (const [order, returnsList, reads] of [
  ["reply first", true, 1],
  ["patch first", true, 2],
  ["reply first", false, 2],
  ["patch first", false, 2],
] as const) {
  test(`Available models reads the committed free-route catalog at most once (${order}, ${returnsList ? "list" : "hidden"})`, async () => {
    const mounted = fixture.mountProviderModels()
    try {
      const target = { kind: "singleton", providerId: "openai" } as const
      const alpha = { modelId: "alpha", checked: false, optInAvailable: true, configured: true }
      mounted.resolveRows([alpha])
      await mounted.ready()
      const row = mounted.rowNamed("alpha")
      mounted.toggle("Include and prefer free routes")
      await mounted.ready()
      assert.ok(mounted.press("alpha"))
      assert.equal(mounted.dispatchCount(), 1)
      if (order === "patch first") await mounted.authRevision()
      const rows = [alpha, { ...alpha, modelId: "free" }]
      mounted.settleDispatch(returnsList ? {
        profileId: "personal", target, eligibilityRevision: 2, rows, providerDisplayName: "OpenAI", autoEnableNewModels: true,
        catalog: { kind: "available", provenance: "static", liveOutcome: "valid" }, freeRoutes: { enabled: true },
      } : undefined)
      await mounted.ready()
      if (order === "reply first") await mounted.authRevision()
      assert.equal(mounted.queryCount(), reads)
      if (reads === 2) mounted.resolveRows(rows)
      await mounted.ready()
      assert.equal(mounted.rowNamed("alpha"), row)
      assert.ok(mounted.rowNamed("free"))
      assert.deepEqual(mounted.mutations().at(-1), {
        type: "provider_model.set", target, modelId: "alpha", checked: true, queriedProfileId: "personal", queriedEligibilityRevision: 2,
      })
    } finally { mounted.dispose() }
  })
}

function subscriptions(names: string[], id = "personal"): ReturnType<typeof authView> {
  const auth = authView([])
  return { ...auth, eligibilityRevision: 1, profile: { ...auth.profile, id, displayName: "Personal" }, providers: [{
    providerId: "chatgpt", kind: "subscription", source: "oauth", expired: false, modelCapable: true, loginMethod: "browser-auth",
    statusRank: 0, group: "model", displayName: "ChatGPT",
    accounts: names.map(name => ({ instanceId: name, accountCorrelationId: `opaque-${name}`, identity: name, displayLabel: `Account ${name}`, expired: false, source: "oauth" })),
  }] }
}

test("Available models shares a pending provider switch across logins and refreshes it in place", async () => {
  const mounted = fixture.mountProviderModels(undefined, subscriptions(["a", "b"]))
  const label = "Auto-enable new models"
  try {
    assert.ok(mounted.press("ChatGPTAccount b"))
    mounted.resolve("alpha", true, false)
    await mounted.ready()
    assert.match(mounted.text(), /Auto-enable new modelsPersonal.*all chatgpt logins/i)
    assert.equal(mounted.switchNamed(label)?.properties["aria-checked"], false)
    mounted.toggle(label)
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{
      type: "provider_models.set_auto_enable", enabled: true, queriedProfileId: "personal", queriedEligibilityRevision: 1,
      target: { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "opaque-b" },
    }])
    assert.ok(mounted.press("Change account"))
    assert.ok(mounted.press("ChatGPTAccount a"))
    mounted.resolve("beta", true, false)
    await mounted.ready()
    const control = mounted.switchNamed(label)
    assert.ok(control)
    assert.equal(control.properties["aria-busy"], true)
    mounted.settleDispatch()
    await mounted.ready()
    assert.equal(mounted.queryCount(), 2)
    await mounted.authRevision()
    mounted.resolve("beta")
    await mounted.ready()
    assert.equal(mounted.switchNamed(label), control)
    assert.equal(control.properties["aria-checked"], true)
    assert.equal(control.properties["aria-busy"], undefined)
  } finally { mounted.dispose() }
})

test("Available models opens the first connected account but requires a choice after replacement", async () => {
  const mounted = fixture.mountProviderModels(undefined, subscriptions([]))
  try {
    assert.match(mounted.text(), /Connect a provider first/)
    mounted.publishAuth({ snapshotPosition: 2, auth: subscriptions(["a"]) })
    mounted.resolve()
    await mounted.ready()
    assert.match(mounted.text(), /Account a.*model-1/)
    mounted.publishAuth({ snapshotPosition: 3, auth: subscriptions(["b"]) })
    assert.equal(mounted.queryCount(), 1)
    assert.match(mounted.text(), /no longer available.*Which account/)
    assert.equal(mounted.mutate(), false)
    assert.ok(mounted.press("ChatGPTAccount b"))
    mounted.resolve()
    await mounted.ready()
    assert.ok(mounted.mutate())
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{
      type: "provider_model.set", target: { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "opaque-b" },
      queriedProfileId: "personal", queriedEligibilityRevision: 2, modelId: "model-2", checked: false,
    }])
  } finally { mounted.dispose() }
})

test("Available models never substitutes the last remaining account or another profile for an explicit target", async () => {
  const target = { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "opaque-b" } as const
  const mounted = fixture.mountProviderModels({ kind: "provider-models", scope: { kind: "session", sessionId: "chat" }, profileId: "personal", target })
  try {
    const publish = (names: string[], id = "personal") => mounted.publishAuth({ snapshotPosition: 2, auth: subscriptions(names, id) })
    publish(["a", "b"], "another")
    assert.equal(mounted.queryCount(), 0)
    publish(["a", "b"])
    mounted.resolve()
    await mounted.ready()
    assert.match(mounted.text(), /Account b/)
    assert.ok(mounted.mutate())
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{ type: "provider_model.set", target, queriedProfileId: "personal", queriedEligibilityRevision: 1, modelId: "model-1", checked: false }])
    publish(["a"])
    mounted.settleDispatch()
    await mounted.ready()
    assert.equal(mounted.queryCount(), 1)
    assert.match(mounted.text(), /no longer available/)
    assert.equal(mounted.row(), undefined)
  } finally { mounted.dispose() }
})

test("Provider Models reacts only to semantic auth revisions and explicit mutation", async () => {
  const mounted = fixture.mountProviderModels()
  try {
    assert.equal(mounted.queryCount(), 1)
    mounted.resolve()
    await mounted.ready()
    assert.match(mounted.text(), /model-1/)
    const row = mounted.row()
    const body = mounted.body()
    assert.ok(row)
    assert.ok(body)
    row.focus()
    body.scrollTop = 91
    await mounted.equivalent()
    assert.equal(mounted.queryCount(), 1)
    await mounted.authRevision(false)
    assert.equal(mounted.queryCount(), 1)
    await mounted.authRevision()
    assert.equal(mounted.queryCount(), 2)
    assert.match(mounted.text(), /model-1/)
    assert.equal(row.properties["aria-disabled"], undefined)
    assert.equal(mounted.mutate(), true)
    assert.equal(mounted.dispatchCount(), 0)
    assert.equal(mounted.mutate(), true)
    assert.equal(mounted.dispatchCount(), 0)
    mounted.resolve("model-1", false)
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{
      type: "provider_model.set",
      queriedProfileId: "personal",
      queriedEligibilityRevision: 2,
      target: { kind: "singleton", providerId: "openai" },
      modelId: "model-1",
      checked: false,
    }])
    assert.equal(mounted.row(), row)
    assert.equal(row.properties.focused, true)
    assert.equal(mounted.body(), body)
    assert.equal(body.scrollTop, 91)
    assert.deepEqual(mounted.refreshes(), [{ type: "auth.catalog.refresh", scope: { kind: "profile", profileId: "personal" } }])
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolve("model-1")
    await mounted.ready()
    assert.equal(mounted.mutate(), true)
    await mounted.ready()
    assert.equal(mounted.dispatchCount(), 2)
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolve("model-1")
    await mounted.ready()
    await mounted.switchTarget()
    assert.equal(mounted.queryCount(), 4)
    assert.ok(mounted.press("OpenAI"))
    assert.equal(mounted.queryCount(), 5)
    assert.match(mounted.text(), /Reading/)
    assert.doesNotMatch(mounted.text(), /model-2/)
    mounted.resolve()
    await mounted.ready()
    assert.match(mounted.text(), /model-5/)
    assert.equal(mounted.mutate(), true)
    assert.equal(mounted.mutate(), true)
    await mounted.ready()
    assert.equal(mounted.dispatchCount(), 3)
    mounted.settleDispatch()
    await mounted.ready()
    assert.equal(mounted.queryCount(), 6)
    assert.match(mounted.text(), /model-5/)
    mounted.resolve()
    await mounted.ready()
  } finally {
    mounted.dispose()
  }
})

test("Provider Models rechecks access explicitly and moves focus to the nearest surviving row", async () => {
  const mounted = fixture.mountProviderModels()
  try {
    mounted.resolveRows([
      { modelId: "alpha", checked: false, optInAvailable: true, configured: true, accessState: "verified" },
      { modelId: "beta", checked: false, optInAvailable: true, configured: true, accessState: "pending" },
      { modelId: "gamma", checked: false, optInAvailable: true, configured: true, accessState: "pending" },
    ], { remaining: 2, refused: 0 })
    await mounted.ready()
    assert.match(mounted.text(), /beta.*Access pending/)
    assert.match(mounted.text(), /2 access checks pending/)
    assert.equal(mounted.dispatchCount(), 0)
    const beta = mounted.rowNamed("beta")
    const gamma = mounted.rowNamed("gamma")
    assert.ok(beta)
    assert.ok(gamma)
    beta.dispatch("focus")
    assert.equal(mounted.press("Recheck access"), true)
    await mounted.ready()
    assert.deepEqual(mounted.mutations(), [{
      type: "provider_models.recheck",
      queriedProfileId: "personal",
      queriedEligibilityRevision: 1,
      target: { kind: "singleton", providerId: "openai" },
    }])
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolveRows([
      { modelId: "alpha", checked: false, optInAvailable: true, configured: true, accessState: "verified" },
      { modelId: "gamma", checked: false, optInAvailable: true, configured: true, accessState: "verified" },
    ], { remaining: 1, refused: 1 })
    await mounted.ready()
    assert.equal(mounted.rowNamed("beta"), undefined)
    assert.equal(mounted.rowNamed("gamma"), gamma)
    assert.equal(gamma.properties.focused, true)
    assert.doesNotMatch(mounted.text(), /Access pending/)
    assert.match(mounted.text(), /1 access check pending/)
    gamma.dispatch("focus")
    await mounted.authRevision()
    mounted.resolveRows([], { remaining: 0, refused: 3 })
    await mounted.ready()
    assert.match(mounted.text(), /No models are currently available for this account/)
    assert.equal(mounted.rowNamed("Recheck access")?.properties.focused, true)
  } finally {
    mounted.dispose()
  }
})

test("Provider Models runs a model tapped during another write after it, with the revision that write left, and shows each tapped row working", async () => {
  const mounted = fixture.mountProviderModels()
  try {
    const rows = (checked: boolean): readonly ProviderModelRow[] => [
      { modelId: "alpha", checked, optInAvailable: true, configured: true },
      { modelId: "beta", checked: false, optInAvailable: true, configured: true },
    ]
    mounted.resolveRows(rows(false))
    await mounted.ready()
    assert.equal(mounted.press("alpha"), true)
    await mounted.ready()
    assert.equal(mounted.press("beta"), true)
    mounted.press("Recheck access")
    await mounted.ready()
    assert.equal(mounted.dispatchCount(), 1)
    assert.equal(mounted.working("alpha"), true)
    assert.equal(mounted.working("beta"), true)
    assert.equal(mounted.working("Recheck access"), true)
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolveRows(rows(true))
    await mounted.ready()
    assert.equal(mounted.dispatchCount(), 2)
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolveRows(rows(true))
    await mounted.ready()
    await mounted.ready()
    const target = { kind: "singleton", providerId: "openai" }
    assert.deepEqual(mounted.mutations(), [
      { type: "provider_model.set", queriedProfileId: "personal", queriedEligibilityRevision: 1, target, modelId: "alpha", checked: true },
      { type: "provider_model.set", queriedProfileId: "personal", queriedEligibilityRevision: 2, target, modelId: "beta", checked: true },
      { type: "provider_models.recheck", queriedProfileId: "personal", queriedEligibilityRevision: 3, target },
    ])
    mounted.settleDispatch()
    await mounted.ready()
    mounted.resolveRows(rows(true))
    await mounted.ready()
    assert.equal(mounted.working("beta"), false)
    assert.deepEqual(mounted.reports(), [])
  } finally {
    mounted.dispose()
  }
})

test("Provider Models renders initial failure and retains rows after refresh failure", async () => {
  const initial = fixture.mountProviderModels()
  try {
    initial.reject("offline")
    await initial.ready()
    assert.match(initial.text(), /Could not read the catalog: offline/)
  } finally {
    initial.dispose()
  }

  const refresh = fixture.mountProviderModels()
  try {
    refresh.resolve()
    await refresh.ready()
    assert.ok(refresh.mutate())
    await refresh.ready()
    refresh.settleDispatch()
    await refresh.ready()
    await refresh.authRevision()
    refresh.reject("refresh failed")
    await refresh.ready()
    assert.match(refresh.text(), /model-1/)
    assert.equal(refresh.reports().length, 1)
    assert.match(refresh.reports().at(-1) ?? "", /refresh failed/)
    assert.equal(refresh.press("Retry"), true)
    refresh.resolve("recovered")
    await refresh.ready()
    assert.match(refresh.text(), /recovered/)
  } finally {
    refresh.dispose()
  }
})

test("Provider Models cancels a queued toggle on navigation or disposal and reports a missing model", async () => {
  for (const boundary of ["navigation", "disposal", "missing", "failure", "superseded"] as const) {
    const mounted = fixture.mountProviderModels()
    try {
      mounted.resolve()
      await mounted.ready()
      await mounted.authRevision()
      mounted.mutate()
      assert.equal(mounted.dispatchCount(), 0)
      if (boundary === "navigation") await mounted.switchTarget()
      if (boundary === "disposal") mounted.dispose()
      if (boundary === "superseded") await mounted.authRevision()
      if (boundary === "failure") mounted.reject("offline")
      else mounted.resolve(boundary === "missing" ? "model-other" : "model-1")
      await mounted.ready()
      assert.equal(mounted.dispatchCount(), 0)
      if (boundary === "missing") assert.match(mounted.reports().at(-1) ?? "", /model-1 is not available/)
      if (boundary === "failure") assert.match(mounted.reports().at(-1) ?? "", /offline/)
      if (boundary === "superseded") {
        mounted.resolve("model-1")
        await mounted.ready()
        assert.deepEqual(mounted.mutations(), [{
          type: "provider_model.set", queriedProfileId: "personal", queriedEligibilityRevision: 3,
          target: { kind: "singleton", providerId: "openai" }, modelId: "model-1", checked: false,
        }])
      }
    } finally {
      mounted.dispose()
    }
  }
})
