import { describe, expect, spyOn, test } from "bun:test"
import { Rpc } from "effect/rpc"
import { Schema } from "effect"
import { RuntimeAuthViewSchema } from "../../../../../../src/protocol/auth/auth-status-protocol-schemas.js"
import { accountStateReading } from "../../../../../../src/protocol/client/auth/auth-status-state.js"
import { createSubscriptionUsageService } from "../../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js"
import { createOmpPassUsageReader } from "../../../../../../src/orchestration/modules/provider-omp-pass/usage-reader.js"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"

import { createAuthPublicationBaseline, createAuthStatusPublisher, createProviderModelAuthPublisher } from "../../../../../../src/orchestration/app-service/auth/publication/auth-publication.js"
import { authStatusCursor, type AuthProviderStatus, type RuntimeAuthView } from "../../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { authDir } from "../../../../../../src/infra/platform/files/paths.js"
import { authScopesForProfile } from "../../../../../../src/orchestration/auth/auth-profile-scope.js"
import { createAuthStatusProjection } from "../../../../../../src/orchestration/app-service/auth/auth-status-projection.js"
import { createProviderModelPreferenceService } from "../../../../../../src/orchestration/app-service/auth/models/provider-model-preference-service.js"
import { createRuntimeUiBus } from "../../../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { createCursorIntake } from "../../../../../../src/protocol/client/runtime/cursor-intake.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { durableRow } from "../../_frontend-projection-fixtures.js"
import { fixture } from "../../_project-control-client-fixture.js"
import { fakeProjections, runtimeSupervisor } from "../../app-service-doubles.js"
import { createFlywheelAppService } from "../../../../../../src/orchestration/app-service/app-service.js"
import { createProjectControlClient } from "../../../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import type { AuthProfileResolution } from "../../../../../../src/orchestration/auth/auth-profile-manager.js"
import { processLoginObservations } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/login-observations.js"
import { LOGIN_ACCOUNTS_DIRECTORY } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js"
import { unusedProviderModelWrites } from "../../../../../helpers/provider-model-writes.js"

function provider(overrides: Partial<AuthProviderStatus> = {}): AuthProviderStatus {
  return {
    providerId: "anthropic_api",
    kind: "singleton",
    source: "unconfigured",
    expired: false,
    modelCapable: true,
    loginMethod: "api-key",
    statusRank: 0,
    group: "model",
    accounts: [],
    displayName: "Anthropic",
    ...overrides,
  }
}

function view(overrides: Partial<RuntimeAuthView> = {}): RuntimeAuthView {
  return {
    providers: [provider()],
    warnings: [],
    authFilePath: "/profiles/default/auth.json",
    profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] },
    subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
    ...overrides,
  }
}

const UNCONFIGURED = view()
const CONFIGURED = view({ providers: [provider({ source: "stored_key" })] })

/** Every session in these tests is a chat, so no workflow run is read. */
const noRuns = { read: async () => null }

describe("auth publication baseline", () => {
  test("compares views, providers and consent revisions to the last publication", () => {
    const baseline = createAuthPublicationBaseline()
    expect(baseline.delta(UNCONFIGURED)).toEqual({ view: true, providers: true })
    baseline.record(UNCONFIGURED)
    expect(baseline.delta(CONFIGURED)).toEqual({ view: true, providers: true })
    baseline.record(CONFIGURED)
    expect(baseline.delta(view({ providers: [provider({ source: "stored_key" })] }))).toEqual({ view: false, providers: false })

    const renamed = view({ providers: CONFIGURED.providers, profile: { ...CONFIGURED.profile, displayName: "Work" } })
    expect(baseline.delta(renamed)).toEqual({ view: true, providers: false })
    baseline.record(CONFIGURED, "profile-a:usage-7:authority-1:3")
    expect(baseline.delta(CONFIGURED, "profile-a:usage-7:authority-1:4")).toEqual({ view: false, providers: true })
  })
})

describe("provider-model auth publication", () => {
  const temporaryDirectory = temporaryDirectories()
  test("publishes spent and restored quota without paid modes or a credential change", async () => {
    const root = temporaryDirectory("quota-publication-")
    const access = await new AuthProfileStore(root).create("work")
    access.close()
    const profile: AuthProfileResolution = { id: "work", persistedId: "work", displayName: "Work", source: "default", directory: authDir(root, "work"), projectBinding: undefined, retirements: {}, availableProfiles: [{ id: "work", displayName: "Work" }] }
    const providerId = "omp_pass"
    writeFileSync(join(profile.directory, "auth.json"), JSON.stringify({ [providerId]: [{
      id: "pass", identity: "one", lineageId: crypto.randomUUID(), credential: { type: "api_key", key: "sk-omp-test" },
    }] }))
    const registry = accessProviderRegistry(composeFirstPartyModules())
    let spent = true
    const reader = createOmpPassUsageReader(Object.assign(async () => Response.json({ windows: {
      rolling5h: { state: spent ? "exhausted" : "ok", usedFraction: spent ? 1 : 0, resetsAt: null },
    } }), { preconnect: fetch.preconnect }))
    const usage = createSubscriptionUsageService({
      profile: () => profile, thresholds: () => [],
      registry: () => ({ ...registry, usageReaders: new Map([[providerId, reader]]) }),
    })
    const projection = createAuthStatusProjection({
      initialProfile: profile, moduleSelection: () => composeFirstPartyModules(),
      subscriptionUsage: usage.snapshot,
      subscriptionSpendConsent: () => ({ kind: "unavailable", profileId: profile.id, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE }),
    })
    const baseline = createAuthPublicationBaseline()
    const bus = createRuntimeUiBus()
    const readings: ReturnType<typeof accountStateReading>[] = []
    bus.addListener(event => {
      if (event.type !== "patch" || event.patch.payload.kind !== "auth.changed") return
      const auth = Schema.decodeUnknownSync(RuntimeAuthViewSchema)(Schema.encodeSync(RuntimeAuthViewSchema)(event.patch.payload.auth))
      readings.push(accountStateReading(auth, providerId))
    })
    const publish = createAuthStatusPublisher({
      runs: noRuns, manager: { listActive: async () => ({ sessions: [], errors: [] }), listForIds: async () => ({ sessions: [], errors: [] }) },
      defaults: () => profile, userDataRoot: root, projection, attention: { state: () => {} },
      baseline, bus, disposed: () => false, refreshChatDefault: () => {},
    })
    try {
      baseline.record(await projection.snapshot())
      for (spent of [true, false]) {
        const snapshot = await usage.check({ forceRefresh: true })
        expect(snapshot?.accounts[0]).toMatchObject({ kind: "supported", snapshot: { providerStatus: spent ? "exhausted" : "ok" } })
        const delta = baseline.delta(await projection.snapshot())
        await publish()
        await bus.drain()
        expect(readings.at(-1)).toEqual(spent ? { text: "Usage exhausted", tone: "warning" } : { text: "Connected", tone: "healthy" })
        expect(delta).toEqual({ view: true, providers: false })
      }
    } finally {
      await bus.clear()
      await usage.settled()
    }
  })
  test("publishes the same hidden-profile question and its removal to defaults and active or observed sessions", async () => {
    const root = temporaryDirectory("question-publication-")
    const defaults: AuthProfileResolution = { id: "a", persistedId: "a", displayName: "A", source: "default", directory: authDir(root, "a"), projectBinding: undefined, retirements: {}, availableProfiles: [{ id: "a", displayName: "A" }, { id: "b", displayName: "B" }] }
    const hidden = { ...defaults, id: "b", persistedId: "b", displayName: "B", directory: authDir(root, "b") }
    const account = { accountId: "account-b", identity: "person@example.com", configDir: `${hidden.directory}/${LOGIN_ACCOUNTS_DIRECTORY}/a` }
    const projection = createAuthStatusProjection({
      initialProfile: defaults, moduleSelection: () => composeFirstPartyModules(),
      resolveLoginProfile: (directory) => directory === hidden.directory ? hidden : undefined,
      subscriptionSpendConsent: (profileId) => ({ kind: "available", profileId, usageGeneration: 0, authorityIncarnation: "test", authorityRevision: 0, accounts: [] }),
    })
    const active = durableRow("active-b", { authProfileId: "b", lifecycleState: "active" })
    const observed = durableRow("observed-a", { authProfileId: "a", lifecycleState: "inactive" })
    await projection.snapshot({ kind: "session", sessionId: observed.id })
    const bus = createRuntimeUiBus()
    const publications: { scope: string; auth: RuntimeAuthView }[] = []
    bus.addListener((event) => {
      if (event.type === "patch" && event.patch.payload.kind === "auth.changed") publications.push({ scope: event.patch.cursor.scope === "session" ? event.patch.cursor.sessionId : "defaults", auth: event.patch.payload.auth })
    })
    const offered: string[] = []
    const publish = createAuthStatusPublisher({
      runs: noRuns,
      manager: { listActive: async () => ({ sessions: [active], errors: [] }), listForIds: async () => ({ sessions: [observed], errors: [] }) },
      defaults: () => defaults, userDataRoot: root, projection, attention: { state: (offeredView) => { offered.push(offeredView.profile.id) } },
      baseline: createAuthPublicationBaseline(), bus, disposed: () => false, refreshChatDefault: () => {},
    })
    processLoginObservations.recordRequest(account, "login-rejected")
    const waiting = processLoginObservations.awaitLogin(hidden.directory, account, new AbortController().signal)
    try {
      await publish()
      await bus.drain()
      expect(publications.map(({ scope }) => scope)).toEqual(["defaults", "active-b", "observed-a"])
      // Each profile's attention is offered once per publication, not once per scope.
      expect(offered).toEqual(["a", "b"])
      const question = publications[0]?.auth.loginQuestions?.[0]
      if (question === undefined) throw new Error("Missing project-wide login question")
      expect(question.profileId).toBe("b")
      expect(publications.every(({ auth }) => auth.loginQuestions?.[0]?.questionId === question.questionId)).toBe(true)
      processLoginObservations.answerLogin(question.questionId, "declined")
      await publish()
      await bus.drain()
      expect(publications.slice(3).map(({ auth }) => auth.loginQuestions)).toEqual([[], [], []])
      expect(await waiting).toBe("declined")
    } finally {
      processLoginObservations.clearRequest(account)
      await waiting
      await bus.clear()
    }
  })
  test("observes malformed storage and repair without eligibility or repeated read warnings", async () => {
    const userDataRoot = temporaryDirectory("auth-fault-publication-")
    const access = await new AuthProfileStore(userDataRoot).create("work")
    access.close()
    const profile: AuthProfileResolution = { id: "work", persistedId: "work", displayName: "Work", source: "default", directory: authDir(userDataRoot, "work"), projectBinding: undefined, retirements: {}, availableProfiles: [{ id: "work", displayName: "Work" }] }
    const projection = createAuthStatusProjection({
      initialProfile: profile, moduleSelection: () => composeFirstPartyModules(),
      subscriptionSpendConsent: () => ({ kind: "unavailable", profileId: profile.id, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE }),
    })
    const warnings = spyOn(Log.create({ service: "auth-store" }), "warn").mockImplementation(() => {})
    try {
      writeFileSync(join(profile.directory, "auth.json"), "{")
      const fault = await projection.snapshot()
      expect(JSON.stringify(fault)).toContain("malformed")
      await projection.snapshot()
      expect(warnings).toHaveBeenCalledTimes(1)
      writeFileSync(join(profile.directory, "auth.json"), "{}")
      expect(JSON.stringify(await projection.snapshot())).not.toContain("malformed")
      expect(warnings).toHaveBeenCalledTimes(1)
    } finally { warnings.mockRestore() }
  })

  test("auth publication keeps a second viewer's inactive child but drops evicted chats and disconnected viewers", async () => {
    const userDataRoot = temporaryDirectory("auth-publisher-")
    let profile: AuthProfileResolution = { id: "work", persistedId: "work", displayName: "Work", source: "default", directory: authDir(userDataRoot, "work"), projectBinding: undefined, retirements: {}, availableProfiles: [{ id: "work", displayName: "Work" }] }
    const visited = Array.from({ length: 24 }, (_, index) => durableRow(`chat-${index}`, { lifecycleState: "inactive", authProfileId: "work" }))
    const rows = [durableRow("child", { kind: "subagent", lifecycleState: "inactive", authProfileId: "work" }), ...visited]
    const sessionReads: string[] = []
    const manager = {
      listActive: async () => {
        sessionReads.push("active")
        return { sessions: rows.filter((row) => row.lifecycleState === "active"), errors: [] }
      },
      listForIds: async (ids: readonly string[]) => {
        sessionReads.push(`ids:${ids.join(",")}`)
        return { sessions: rows.filter((row) => ids.includes(row.id)), errors: [] }
      },
    }
    const bus = createRuntimeUiBus()
    const completed = Promise.withResolvers<void>()
    const models = createProviderModelPreferenceService({ ...unusedProviderModelWrites(),
      displayName: (id) => id, allowTrainingRoutes: () => false, persist: async () => "next", persistAllDeselected: async () => "next",
      publish: createProviderModelAuthPublisher({
        resolveProfile: (id) => id === profile.id ? profile : undefined,
        scopesForProfile: (resolved) => authScopesForProfile(resolved, profile, manager, noRuns, userDataRoot, projection.observedSessionIds),
        publish: async (scopes) => { await publish(scopes); completed.resolve() },
        onError: (_id, error) => { completed.reject(error) },
      }),
    })
    const projection = createAuthStatusProjection({
      initialProfile: profile, moduleSelection: () => composeFirstPartyModules([]),
      eligibilityState: models.state,
      subscriptionSpendConsent: () => ({ kind: "unavailable", profileId: profile.id, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE }),
    })
    let catalogReads = 0
    const publish = createAuthStatusPublisher({
      manager, runs: noRuns, defaults: () => { catalogReads++; return profile }, userDataRoot, projection, attention: { state: () => {} }, baseline: createAuthPublicationBaseline(),
      bus, disposed: () => false, refreshChatDefault: () => {},
    })
    const scope = { kind: "session", sessionId: "child" } as const
    const executor = createFlywheelAppService({
      ...fakeProjections(), bus, authStatusProjection: projection, projectRoot: userDataRoot, runtimeSupervisor: runtimeSupervisor(),
      projection: {
        snapshot: async () => ({ rows: [], activeRuntimeCount: 0, errors: [] }), hasLiveSession: () => false,
        liveCatalogRow: async () => null, catalogRow: async () => null, subscribe: () => () => {}, dispose() {},
      },
    })
    const project = fixture(executor)
    for (const row of rows) project.metadata.set(row.id, row)
    const client = createProjectControlClient(project.options)
    const browser = new Rpc.ServerClient(1)
    const terminal = new Rpc.ServerClient(2)
    const visit = async (connection: Rpc.ServerClient, sessionId: string) => {
      await client.query({ type: "sessionDetailSnapshot", sessionIds: [sessionId] }, { connection })
      await client.query({ type: "authStatusSnapshot", scope: { kind: "session", sessionId } }, { connection })
    }
    const cursor = authStatusCursor(scope)
    const applied: RuntimeAuthView[] = []
    const intake = createCursorIntake({ cursor, onApply: (patch) => { if (patch.payload.kind === "auth.changed") applied.push(patch.payload.auth) }, onRecover: () => { throw new Error("unexpected cursor recovery") } })
    const publications: string[] = []
    bus.addListener((event) => {
      if (event.type !== "patch" || event.patch.payload.kind !== "auth.changed") return
      const target = event.patch.cursor.scope === "session" ? event.patch.cursor.sessionId : "defaults"
      publications.push(target)
      if (target === "child") intake.accept(event.patch)
    })
    try {
      intake.seed(bus.snapshotPosition({ kind: "cursor", cursor }))
      await visit(browser, scope.sessionId)
      await visit(terminal, scope.sessionId)
      for (const row of visited) {
        await visit(browser, row.id)
        await client.dispatch({ type: "session_detail.release", sessionId: row.id }, browser)
      }
      await client.dispatch({ type: "session_detail.release", sessionId: scope.sessionId }, browser)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      models.publish(models.prepare({ profileId: profile.id, inputRevision: { auth: "a", preferences: "p" }, catalogs: new Map(), accountCatalogs: new Map(), inventoryCandidates: new Map(), releaseDates: new Map() }))
      await completed.promise
      await bus.drain()
      expect(applied).toHaveLength(1)
      expect(applied[0]?.eligibilityRevision).toBe(models.state(profile.id)?.revision)
      expect(publications).toEqual(["defaults", "child"])
      expect(rows.every((row) => row.lifecycleState === "inactive")).toBe(true)
      expect(sessionReads).toEqual(["active", "ids:child", "ids:child"])
      client.disconnect(browser)
      publications.length = 0
      profile = { ...profile, id: "successor", persistedId: "successor", displayName: "Successor", directory: authDir(userDataRoot, "successor"), retirements: { work: "successor" }, availableProfiles: [{ id: "successor", displayName: "Successor" }] }
      catalogReads = 0
      sessionReads.length = 0
      await publish()
      await bus.drain()
      expect(catalogReads).toBe(1)
      expect(sessionReads).toEqual(["active", "ids:child"])
      expect(applied.at(-1)?.profile).toMatchObject({ id: "successor", displayName: "Successor", availableProfiles: [{ id: "successor", displayName: "Successor" }] })
      expect(rows.every((row) => row.authProfileId === "work")).toBe(true)
      expect(publications).toEqual(["defaults", "child"])
      publications.length = 0
      const lastRead = client.query({ type: "authStatusSnapshot", scope: { kind: "session", sessionId: "chat-0" } }, { connection: terminal })
      client.disconnect(terminal)
      await lastRead
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      sessionReads.length = 0
      await publish(await authScopesForProfile(profile, profile, manager, noRuns, userDataRoot, projection.observedSessionIds))
      await bus.drain()
      expect(sessionReads).toEqual(["active"])
      expect(publications).toEqual(["defaults"])
      expect(project.failures).toEqual([])
      sessionReads.length = 0
      await publish([{ kind: "defaults" }])
      expect(sessionReads).toEqual([])
      await expect(publish([{ kind: "session", sessionId: "missing" }])).rejects.toThrow("Session not found: missing")
      expect(sessionReads).toEqual(["ids:missing"])
    } finally {
      intake.reset()
      await client.close()
      await models.dispose()
      await bus.clear()
    }
  })

  test("does not publish a profile this runtime does not own", async () => {
    let published = false
    const publish = createProviderModelAuthPublisher({
      resolveProfile: () => undefined,
      scopesForProfile: async () => [{ kind: "defaults" }],
      publish: async () => { published = true },
      onError: () => {},
    })

    publish({ profileId: "external" })
    await Promise.resolve()

    expect(published).toBe(false)
  })
})
