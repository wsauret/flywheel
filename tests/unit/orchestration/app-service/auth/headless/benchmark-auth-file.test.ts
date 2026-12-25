import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { existsSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js"
import { captureHeadlessSnapshotConnection, type CapturedHeadlessSnapshot, type HeadlessAuthSnapshot, consumeHeadlessAuthSnapshot } from "../../../../../../src/orchestration/app-service/auth/headless/benchmark-auth-file.js"
import type { AccessProviderCandidate } from "../../../../../../src/infra/providers/llm/access/access-provider.js"
import { candidateCredentialLineage, credentialForCandidate } from "../../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js"
import { installCustomProviders } from "../../../../../helpers/custom-providers.js"
import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { QuotaExhaustedError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js"
import { createProviderAvailability } from "../../../../../../src/orchestration/agent-runtime/llm/routing/provider-availability.js"
import { cliFailure, usageLimitRejection } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/query/sdk-events.js"
import { chain, fakeClient, served, subscriptionCandidate, textStream, throwingStream } from "../../../agent-runtime/llm/_provider-chain-harness.js"

import { apiKey } from "../../../../../../src/infra/providers/auth/auth-context.js"
import { resolveHeadlessAuth } from "../../../../../../src/orchestration/app-service/auth/headless/headless-profile-runtime.js"
import { fixture, PROVIDERS } from "./_auth-snapshot-fixtures.js"
import { resolveSessionAuthProfile } from "../../../../../../src/orchestration/auth/session-auth-profile.js"

const VERTEX_LINEAGE = crypto.randomUUID()

describe("headless auth snapshot", () => {
  test("consumes a mixed snapshot once and serves its subscription as access-only", async () => {
    const candidate = { id: "account-a", identity: "alice@example.com", label: "Personal", lineageId: crypto.randomUUID(), credential: { type: "oauth" as const, access: "oauth-a", refresh: "refresh-a", expires: 123 } }
    const bundle: HeadlessAuthSnapshot = {
      profile: "Work",
      modelAccess: [],
      credentials: {
        openai_api: { type: "api_key", key: "openai-key", lineageId: crypto.randomUUID() },
        chatgpt: [{ id: "chatgpt-primary", identity: "chatgpt@example.com", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "chatgpt-token", expires: 456 } }],
        github_copilot: [candidate],
      },
    }
    const { directory, path } = fixture(JSON.stringify(bundle))
    try {
      const consumed = consumeHeadlessAuthSnapshot(path, PROVIDERS)
      expect(consumed).toEqual({ ...bundle, profile: "work" })
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("A snapshot works for one run only")
      const snapshot = await captureHeadlessSnapshotConnection(consumed, directory, PROVIDERS)
      expect(snapshot.connection.oauthPersistence).toBe("access-only")
      const credentials = snapshot.connection.subscriptionCredentials.get("github_copilot")
      expect(credentials?.map(({ instanceId, identity, label, lineageId, credential }) => ({ instanceId, identity, label, lineageId, type: credential.type, expires: credential.type === "oauth" ? credential.expires : undefined }))).toEqual([
        { instanceId: "account-a", identity: "alice@example.com", label: "Personal", lineageId: candidate.lineageId, type: "oauth", expires: 123 },
      ])
      expect(credentials?.map(({ credential }) => credential.type === "oauth" ? [Redacted.value(credential.access), credential.refresh === undefined ? undefined : Redacted.value(credential.refresh)] : undefined)).toEqual([
        ["oauth-a", "refresh-a"],
      ])
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("serves a local provider with no credential, attributed to its endpoint, and refuses a snapshot that carries one for it", async () => {
    installCustomProviders([{ id: "ollama", section: "local_providers", displayName: "Ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined, catalogId: undefined, api: "chat-completions", sharedFacts: { contextLimit: 32_768 }, modelFacts: new Map() }])
    const providers = accessProviderRegistry(composeFirstPartyModules()).selection.definitions
    const local = providers.find(({ id }) => id === "ollama")
    const empty = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: {} }))
    const carried = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { ollama: { type: "api_key", key: "stale-key", lineageId: crypto.randomUUID() } } }))
    try {
      const snapshot = await captureHeadlessSnapshotConnection(consumeHeadlessAuthSnapshot(empty.path, providers), empty.directory, providers)
      // Usage settlement records the serving lineage, so the endpoint's identity stands in for a credential's.
      expect(candidateCredentialLineage(snapshot.connection, { kind: "singleton", providerId: "ollama", spendMode: "direct_api" })).toBe(local?.auth.kind === "none" ? local.auth.lineage : "missing")
      expect(() => consumeHeadlessAuthSnapshot(carried.path, providers)).toThrow("Headless auth snapshot content is invalid")
    } finally {
      installCustomProviders([])
      rmSync(empty.directory, { recursive: true, force: true })
      rmSync(carried.directory, { recursive: true, force: true })
    }
  })

  test("refuses a snapshot with two accounts of one subscription provider and names the provider", () => {
    const account = (id: string) => ({ id, identity: `${id}@example.com`, lineageId: crypto.randomUUID(), credential: { type: "oauth", access: `${id}-access`, expires: 1 } })
    const { directory, path } = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { chatgpt: [account("one"), account("two")] } }))
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("this profile has 2 chatgpt accounts")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("each token of a token login is its own account, and a weekly usage limit of one token moves the run to the next token, also for its next request; release removes every token's engine directory", async () => {
    const tokens = ["sk-ant-oat-first-token", "sk-ant-oat-second-token"]
    const { directory, path } = fixture(JSON.stringify({ profile: "benchmark", modelAccess: [], credentials: {}, externalLogins: { claude_agent_sdk: tokens.map((access) => ({ access })) } }))
    const owner = createProviderAvailability()
    let captured: CapturedHeadlessSnapshot | undefined
    try {
      captured = await captureHeadlessSnapshotConnection(consumeHeadlessAuthSnapshot(path, PROVIDERS), directory, PROVIDERS)
      const connection = captured.connection
      const accounts = connection.subscriptionCredentials.get("claude_agent_sdk") ?? []
      const configDirs = accounts.map(({ credential }) => credential.type === "external" ? credential.configDir : "")
      expect(accounts.map(({ credential }) => credential.type === "external" && credential.token !== undefined ? Redacted.value(credential.token) : undefined).toSorted()).toEqual(tokens)
      expect(new Set(accounts.flatMap(({ instanceId, lineageId }) => [instanceId, lineageId])).size).toBe(2)
      expect(new Set(configDirs).size).toBe(2)

      // The real availability owner and the engine's own classification of its weekly refusal decide the walk.
      const candidates = accounts.map(({ instanceId }) => subscriptionCandidate("claude_agent_sdk", instanceId))
      const availability = owner.forCandidates(captured.profileId, candidates)
      const spent = candidates[0]!
      const other = candidates[1]!
      const weekly = "You've hit your weekly limit · resets Nov 14, 9am (America/Chicago)"
      const rejection = usageLimitRejection({ status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor(Date.now() / 1000) + 3 * 86_400 })
      const builds: string[] = []
      const instanceOf = (candidate: AccessProviderCandidate) => candidate.kind === "subscription" ? candidate.instanceId : ""
      const client = chain({
        availability,
        candidates,
        build: async (provider, { candidate }) => {
          if (credentialForCandidate(connection, candidate)?.type !== "external") throw new Error("the candidate has no token login")
          builds.push(instanceOf(candidate))
          if (instanceOf(candidate) !== instanceOf(spent)) return fakeClient(provider, textStream(instanceOf(candidate)))
          const refusal = cliFailure({ error: "rate_limit", text: weekly }, { isError: true, status: 429, terminalReason: undefined, text: weekly, userMessageUuid: undefined }, (reset) => availability.markQuotaExhausted(candidate, reset), rejection)
          if (!(refusal instanceof QuotaExhaustedError)) throw new TypeError(`the weekly refusal is a ${refusal.name}`)
          return fakeClient(provider, throwingStream(refusal))
        },
      })
      expect(await served(client)).toBe(instanceOf(other))
      expect(builds.splice(0)).toEqual([instanceOf(spent), instanceOf(other)])
      expect(await served(client)).toBe(instanceOf(other))
      expect(builds).toEqual([instanceOf(other)])

      captured.release()
      for (const configDir of configDirs) expect(existsSync(configDir)).toBe(false)
    } finally {
      captured?.release()
      await owner.dispose()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  const invalidSize = "Headless auth snapshot size is invalid"
  const invalidContent = "Headless auth snapshot content is invalid"
  test.each([
    ["empty", "", invalidSize],
    ["oversized", "x".repeat(64 * 1024 + 1), invalidSize],
    ["malformed JSON", "{", invalidContent],
    ["unknown provider", JSON.stringify({ profile: "Work", modelAccess: [], credentials: { unknown_provider: { type: "api_key", key: "secret", lineageId: crypto.randomUUID() } } }), invalidContent],
    ["credential command", JSON.stringify({ profile: "Work", modelAccess: [], credentials: { openai_api: { type: "api_key", key: "!echo not-allowed", lineageId: crypto.randomUUID() } } }), invalidContent],
    ["credential variable", JSON.stringify({ profile: "Work", modelAccess: [], credentials: { openai_api: { type: "api_key", key: "$CORP_KEY", lineageId: crypto.randomUUID() } } }), invalidContent],
    ["unexpected providerCatalogs field", JSON.stringify({ profile: "Work", modelAccess: [], credentials: {}, providerCatalogs: { chatgpt: ["gpt-test"] } }), invalidContent],
    ["unknown access outcome", JSON.stringify({ profile: "Work", credentials: { google_vertex: { type: "api_key", key: "AQ.test", lineageId: VERTEX_LINEAGE } }, modelAccess: [{ account: { kind: "singleton", providerId: "google_vertex" }, lineage: VERTEX_LINEAGE, outcomes: { model: "unknown" } }] }), invalidContent],
    ["access result for another singleton credential generation", JSON.stringify({ profile: "Work", credentials: { google_vertex: { type: "api_key", key: "AQ.test", lineageId: VERTEX_LINEAGE } }, modelAccess: [{ account: { kind: "singleton", providerId: "google_vertex" }, lineage: crypto.randomUUID(), outcomes: { model: "completed" } }] }), invalidContent],
    ["access account without its credential", JSON.stringify({ profile: "Work", credentials: {}, modelAccess: [{ account: { kind: "singleton", providerId: "google_vertex" }, lineage: crypto.randomUUID(), outcomes: { model: "completed" } }] }), invalidContent],
    ["access result for another credential generation", JSON.stringify({ profile: "Work", credentials: { supergrok: [{ id: "one", identity: "person", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", expires: 123 } }] }, modelAccess: [{ account: { kind: "subscription", providerId: "supergrok", instanceId: "one" }, lineage: crypto.randomUUID(), outcomes: { model: "completed" } }] }), invalidContent],
    // An access-only run never rotates, so a snapshot (also one an older binary wrote) carries no rotating refresh token.
    ["ChatGPT refresh token", JSON.stringify({ profile: "Work", modelAccess: [], credentials: { chatgpt: [{ id: "one", identity: "person", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", refresh: "r", expires: 123 } }] } }), invalidContent],
    ["SuperGrok refresh token", JSON.stringify({ profile: "Work", modelAccess: [], credentials: { supergrok: [{ id: "one", identity: "person", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", refresh: "r", expires: 123 } }] } }), invalidContent],
    ["token login of a provider that takes none", JSON.stringify({ profile: "Work", modelAccess: [], credentials: {}, externalLogins: { chatgpt: [{ access: "token" }] } }), invalidContent],
    ["token login of an uninstalled provider", JSON.stringify({ profile: "Work", modelAccess: [], credentials: {}, externalLogins: { no_such_provider: [{ access: "token" }] } }), invalidContent],
    ["empty token login", JSON.stringify({ profile: "Work", modelAccess: [], credentials: {}, externalLogins: { claude_agent_sdk: [{ access: "" }] } }), invalidContent],
    ["token login without a token", JSON.stringify({ profile: "Work", modelAccess: [], credentials: {}, externalLogins: { claude_agent_sdk: [] } }), invalidContent],
    // A snapshot that an older binary wrote holds one token login object. It is a one-use transient file, so the
    // reader refuses it with no conversion, and the remedy is a new export.
    ["token login of one object", JSON.stringify({ profile: "Work", modelAccess: [], credentials: {}, externalLogins: { claude_agent_sdk: { access: "token" } } }), invalidContent],
  ])("rejects and consumes %s content", (_name, content, error) => {
    const { directory, path } = fixture(content)
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow(error)
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each([
    ["empty identity", { id: "one", identity: "", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", expires: 1 } }],
    ["oversized identity", { id: "one", identity: "x".repeat(1025), lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", expires: 1 } }],
    ["missing lineage", { id: "one", identity: "one@example.com", credential: { type: "oauth", access: "a", expires: 1 } }],
    ["wrong credential type", { id: "one", identity: "one@example.com", lineageId: crypto.randomUUID(), credential: { type: "api_key", key: "a" } }],
  ])("rejects and consumes a subscription instance with %s", (_name, instance) => {
    const { directory, path } = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { github_copilot: [instance] } }))
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("Headless auth snapshot content is invalid")
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each([
    ["an OAuth scalar in an API-key provider slot", { openai_api: { type: "oauth", access: "oauth", expires: 1, lineageId: crypto.randomUUID() } }],
    // A snapshot that an older binary wrote carries no singleton lineage. It is a one-use transient file, so the
    // reader refuses it with no conversion, and the remedy is a new export.
    ["a singleton credential without its lineage", { deepseek: { type: "api_key", key: "deepseek-key" } }],
  ])("rejects and consumes %s, naming the export that replaces the snapshot", (_name, credentials) => {
    const { directory, path } = fixture(JSON.stringify({ profile: "Work", credentials }))
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("Headless auth snapshot content is invalid. Export a new one with `flywheel headless snapshot-auth`")
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each([
    ["duplicate ID", [
      { id: "same", identity: "one@example.com", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", expires: 1 } },
      { id: "same", identity: "two@example.com", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "b", expires: 1 } },
    ]],
    ["duplicate identity", [
      { id: "one", identity: "same@example.com", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "a", expires: 1 } },
      { id: "two", identity: "same@example.com", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "b", expires: 1 } },
    ]],
  ])("rejects and consumes a collection with %s", (_name, instances) => {
    const { directory, path } = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { github_copilot: instances } }))
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("Headless auth snapshot content is invalid")
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("refuses to consume an unrelated private file", () => {
    const directory = mkdtempSync(join(tmpdir(), "flywheel-unrelated-private-"))
    const path = join(directory, "auth.json")
    writeFileSync(path, JSON.stringify({ profile: "Work", modelAccess: [], credentials: {} }), { mode: 0o600 })
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("dedicated stage")
      expect(existsSync(path)).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  // A file mode is the POSIX statement of privacy. Windows holds file privacy
  // through the containing stage's ACL instead, so a group-readable mode is not
  // a rejection ground there and this case has nothing to assert.
  test.skipIf(process.platform === "win32")("rejects and consumes a non-private file", () => {
    const { directory, path } = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { github_copilot: { type: "oauth", access: "a", refresh: "r", expires: 1 } } }), 0o644)
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("private, owner-controlled")
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("rejects and consumes a multiply-linked file name", () => {
    const { directory, path } = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { github_copilot: { type: "oauth", access: "a", refresh: "r", expires: 1 } } }))
    const other = join(directory, "other.json")
    linkSync(path, other)
    try {
      expect(() => consumeHeadlessAuthSnapshot(path, PROVIDERS)).toThrow("private, owner-controlled")
      expect(existsSync(path)).toBe(false)
      expect(existsSync(other)).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("refuses a symlink without deleting its target", () => {
    const { directory, path: target } = fixture(JSON.stringify({ profile: "Work", modelAccess: [], credentials: { github_copilot: { type: "oauth", access: "a", refresh: "r", expires: 1 } } }))
    const link = join(directory, "link.json")
    symlinkSync(target, link)
    try {
      expect(() => consumeHeadlessAuthSnapshot(link, PROVIDERS)).toThrow()
      expect(existsSync(target)).toBe(true)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("a run in an empty account home creates the snapshot's own profile and serves its credentials, and only with a snapshot", async () => {
    const root = mkdtempSync(join(tmpdir(), "flywheel-headless-auth-fresh-home-"))
    const userDataRoot = join(root, "fresh-home", ".flywheel")
    const { directory, path } = fixture(JSON.stringify({ profile: "benchmark", modelAccess: [], credentials: { openai_api: { type: "api_key", key: "transferred-key", lineageId: crypto.randomUUID() } } }))
    try {
      await expect(resolveHeadlessAuth({ userDataRoot, projectRoot: root }, { profile: "benchmark" }, PROVIDERS)).rejects.toThrow("auth profile does not exist: benchmark")
      const resolved = await resolveHeadlessAuth({ userDataRoot, projectRoot: root }, { profile: "benchmark", snapshotPath: path }, PROVIDERS)
      expect(resolved.profile.id).toBe("benchmark")
      expect(existsSync(resolved.profile.directory)).toBe(true)
      const key = resolved.snapshot === undefined ? undefined : apiKey(resolved.snapshot.connection.auth, "openai_api")
      expect(key === undefined ? undefined : Redacted.value(key)).toBe("transferred-key")
      expect(existsSync(path)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("refuses a run that selects another profile than its snapshot names, after consuming the snapshot, and creates no profile", async () => {
    const root = mkdtempSync(join(tmpdir(), "flywheel-headless-auth-other-profile-"))
    const userDataRoot = join(root, "fresh-home", ".flywheel")
    const { directory, path } = fixture(JSON.stringify({ profile: "benchmark", modelAccess: [], credentials: {} }))
    try {
      await expect(resolveHeadlessAuth({ userDataRoot, projectRoot: root }, { profile: "typo", snapshotPath: path }, PROVIDERS)).rejects.toThrow("The headless auth snapshot is for profile benchmark, but this run selects profile typo. Run with --auth-profile benchmark.")
      expect(existsSync(path)).toBe(false)
      for (const id of ["typo", "benchmark"]) {
        await expect(resolveHeadlessAuth({ userDataRoot, projectRoot: root }, { profile: id }, PROVIDERS)).rejects.toThrow(`auth profile does not exist: ${id}`)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("a snapshot run without a selector serves the snapshot's profile for every session, also an attached session that recorded another profile", async () => {
    const root = mkdtempSync(join(tmpdir(), "flywheel-headless-auth-bound-"))
    const userDataRoot = join(root, "home", ".flywheel")
    const other = await new AuthProfileStore(userDataRoot).create("other", "other")
    other.close()
    const { directory, path } = fixture(JSON.stringify({ profile: "benchmark", modelAccess: [], credentials: { openai_api: { type: "api_key", key: "transferred-key", lineageId: crypto.randomUUID() } } }))
    try {
      const resolved = await resolveHeadlessAuth({ userDataRoot, projectRoot: root, env: {} }, { snapshotPath: path }, PROVIDERS)
      expect(resolved.profile.id).toBe("benchmark")
      expect(resolveSessionAuthProfile({ authProfileId: "other" }, resolved.profiles.inspect()).effectiveId).toBe("benchmark")
      expect(resolveSessionAuthProfile({}, resolved.profiles.inspect()).effectiveId).toBe("benchmark")
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
