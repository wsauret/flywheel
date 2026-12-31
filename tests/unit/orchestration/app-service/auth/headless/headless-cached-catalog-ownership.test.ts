import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Redacted } from "effect";
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import { apiKey, captureProviderConnection } from "../../../../../../src/infra/providers/auth/auth-context.js";
import { writeProviderModelCatalog } from "../../../../../../src/infra/providers/auth/provider-models/provider-model-catalog-store.js";
import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS, type CatalogCanonicalRow } from "../../../../../../src/infra/providers/model-catalog-rows.js";
import { accessProviderAccountKey } from "../../../../../../src/infra/providers/auth/provider-account.js";
import { createModelListingClient } from "../../../../../../src/infra/providers/llm/access/model-listing.js";
import { credentialSlotClassifier, installedModules } from "../../../../../../src/orchestration/module-contract/module-catalog.js";
import { modelsSnapshotFile } from "../../../../../../src/infra/platform/files/paths.js";
import { createHeadlessProfileRuntime } from "../../../../../../src/orchestration/app-service/auth/headless/headless-profile-runtime.js";
import { clearSharedModelListingClients, getSharedModelsClient } from "../../../../../../src/orchestration/config/models/llm-clients.js";
import { combinedModelsDevJson, combinedModelsDevProviders, modelsDevDocument, type MutableModelsDevProviders } from "../../../../../helpers/model-catalog-fixtures.js";
import { testAuthContext } from "../../../../../helpers/auth-context.js";
import { catalogProfile } from "../../../../../helpers/catalog-profile.js";
import { testCapabilityModules } from "../../../../../helpers/provider-authority.js";
import { testRuntimeConfigCapture } from "../../../../../helpers/request-tool-surface.js";
import { prepareWorkflowDeps } from "../../../../../../src/orchestration/agent-runtime/runner/workflow-deps.js";
import type { ProfileRequestWorkflowPreparation } from "../../../../../../src/orchestration/auth/profile-request-service.js";
import { chmodSync } from "node:fs";
import { captureHeadlessSnapshotConnection, consumeHeadlessAuthSnapshot } from "../../../../../../src/orchestration/app-service/auth/headless/benchmark-auth-file.js";
import { applyWindowsPrivateDirectoryAcl } from "../../../../../../src/infra/platform/files/windows/windows-private-directory-acl.js";
import { testAccountHome } from "../../../../../helpers/directories.js";
import { repoDefinitions } from "../../../../../helpers/project-definitions.js";
import { createClaudeAgentSdkModule } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/module.js";
import { CLAUDE_AGENT_SDK_MODULE_ID, CLAUDE_AGENT_SDK_PROVIDER_ID } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js";
import { connectionEligibilitySources } from "../../../../../../src/orchestration/app-service/auth/headless/snapshot-eligibility.js";
import type { LauncherScope } from "../../../../../../src/infra/process-supervisor.js";

const originalFetch = globalThis.fetch;

/** A headless run's workflow preparation with no launch authority. Its fixed
 *  model listing keeps the production builder from reading or refreshing the
 *  profile catalog that these tests observe. */
function workflowPreparation(userDataRoot: string): ProfileRequestWorkflowPreparation {
  return {
    onNotification: () => {},
    userDataRoot,
    accountHome: testAccountHome(),
    definitions: repoDefinitions(),
    moduleSelection: testCapabilityModules,
    resolveKey: async () => undefined,
    overrides: { availableModels: new Map() },
  };
}

// Listing generations are process-shared; a file that ran earlier in this
// process may have left one behind.
beforeEach(() => {
  clearSharedModelListingClients();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearSharedModelListingClients();
});

describe("headless cached catalog ownership", () => {
  test.each([false, true])("access-only preparation leaves the source profile cache untouched and uses only transferred credentials, carried results=%s", async (carried) => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "flywheel-headless-access-only-"));
    const store = new AuthProfileStore(userDataRoot);
    const access = await store.create("default");
    const profileDirectory = access.authDirectory;
    const openAiLineage = "00000000-0000-4000-8000-000000000011";
    const cachedModel = "gpt-source-profile-only";
    const cachedRows: readonly CatalogCanonicalRow[] = [{
      modelId: cachedModel,
      offerings: [{ wireModelId: cachedModel, metadata: null, dataUse: "standard", transport: "openai-responses" }],
    }];
    access.writeFile("auth.json", JSON.stringify({
      openai_api: { type: "api_key", key: "source-key", lineageId: openAiLineage },
    }));
    expect(await writeProviderModelCatalog(
      catalogProfile(access, accessProviderRegistry(composeFirstPartyModules()).selection.definitions),
      { account: { kind: "singleton", providerId: "openai_api" }, lineage: openAiLineage },
      cachedRows,
      DEFAULT_DYNAMIC_CATALOG_LIMITS,
    )).toBe(true);
    const preferenceBytes = `${JSON.stringify(carried ? { version: 5, manualProviders: ["supergrok"], accounts: [] } : { version: 2, accounts: [] }, null, 2)}\n`;
    access.writeFile("model-preferences.json", preferenceBytes);
    access.close();

    const transferredAuthDirectory = join(userDataRoot, "transferred-credentials");
    await mkdir(transferredAuthDirectory, { recursive: true });
    const stage = join(userDataRoot, "flywheel-auth-bundle-test");
    await mkdir(stage, { mode: 0o700 });
    if (process.platform === "win32") applyWindowsPrivateDirectoryAcl(stage);
    else chmodSync(stage, 0o700);
    const snapshotFile = modelsSnapshotFile(userDataRoot);
    await mkdir(dirname(snapshotFile), { recursive: true });
    const vertexModel = "gemini-snapshot-only";
    const document: MutableModelsDevProviders = {
      ...modelsDevDocument(),
      "google-vertex": {
        name: "Google Vertex",
        npm: "@ai-sdk/google-vertex",
        models: {
          [vertexModel]: {
            id: vertexModel,
            name: vertexModel,
            family: "gemini",
            reasoning: true,
            tool_call: true,
            attachment: true,
            temperature: true,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: 128_000, output: 8_192 },
            cost: { input: 1, output: 2 },
          },
        },
      },
    };
    const vertexRows = document["google-vertex"]!.models;
    vertexRows["gemini-refused"] = { ...vertexRows[vertexModel], id: "gemini-refused" };
    await writeFile(snapshotFile, JSON.stringify(combinedModelsDevProviders({
      ...document,
      xai: { name: "xAI", models: Object.fromEntries(["grok-allowed", "grok-refused"].map((id) => [id, { ...vertexRows[vertexModel], id, family: "grok" }])) },
    })));
    expect((getSharedModelsClient(userDataRoot).getProviderCatalog(["google-vertex"], 10)).map(({ wireModelId }) => wireModelId))
      .toContain(vertexModel);
    const catalogBefore = await readFile(join(profileDirectory, "provider-model-catalogs.json"));
    const preferencesBefore = await readFile(join(profileDirectory, "model-preferences.json"));
    const authBefore = await readFile(join(profileDirectory, "auth.json"));

    const requests: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requests.push(String(input));
        return new Response("unavailable", { status: 503 });
      },
      { preconnect: originalFetch.preconnect },
    );
    const authFile = join(stage, "auth.json");
    await writeFile(authFile, JSON.stringify({
      profile: "default",
      credentials: {
        openai_api: { type: "api_key", key: "transferred-openai-key", lineageId: openAiLineage },
        google_vertex: { type: "api_key", key: "AQ.transferred-vertex-key", lineageId: "00000000-0000-4000-8000-000000000012" },
        supergrok: [{ id: "primary", identity: "person", lineageId: "00000000-0000-4000-8000-000000000013", credential: { type: "oauth", access: "grok-token", expires: 4_000_000_000_000 } }],
      },
      modelAccess: carried ? [
        { account: { kind: "singleton", providerId: "google_vertex" }, lineage: "00000000-0000-4000-8000-000000000012", outcomes: { [vertexModel]: "completed", "gemini-refused": "refused" } },
        { account: { kind: "subscription", providerId: "supergrok", instanceId: "primary" }, lineage: "00000000-0000-4000-8000-000000000013", outcomes: { "grok-allowed": "completed", "grok-refused": "refused" } },
      ] : [],
    }), { mode: 0o600 });
    const providers = accessProviderRegistry(testCapabilityModules()).selection.definitions;
    const { connection } = await captureHeadlessSnapshotConnection(consumeHeadlessAuthSnapshot(authFile, providers), transferredAuthDirectory, providers);
    const { auth } = connection;
    const transferredKey = apiKey(auth, "openai_api");
    expect(transferredKey === undefined ? undefined : Redacted.value(transferredKey)).toBe("transferred-openai-key");
    const vertexKey = apiKey(auth, "google_vertex");
    expect(vertexKey === undefined ? undefined : Redacted.value(vertexKey)).toBe("AQ.transferred-vertex-key");
    let cachedSourceOffering: unknown;
    let vertexSnapshotOffering: unknown;
    let accessPending: boolean | undefined;
    const runtime = await createHeadlessProfileRuntime({
      userDataRoot,
      modelsClient: getSharedModelsClient(userDataRoot),
      profile: { id: "default", directory: profileDirectory },
      moduleSelection: testCapabilityModules,
      allowTrainingRoutes: false,
      resolveKey: async () => undefined,
      connection,
      workflowPreparation: workflowPreparation(userDataRoot),
      captureRuntimeConfig: testRuntimeConfigCapture,
      captureSubscriptionAdmission: async () => { throw new Error("Subscription admission is outside this access-only catalog test"); },
      acquireUsageSettlementAuthority: async () => ({
        profileId: "default",
        authorityIncarnation: "test",
        append: async () => ({ kind: "appended" as const }),
        release: async () => {},
      }),
      prepareWorkflowDeps: async (input) => {
        const eligibility = input.providerModelEligibility?.();
        cachedSourceOffering = eligibility?.candidateOfferings({ kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }, cachedModel, false)[0];
        vertexSnapshotOffering = eligibility?.candidateOfferings({ kind: "singleton", providerId: "google_vertex", spendMode: "direct_api" }, vertexModel, false)[0];
        accessPending = eligibility?.accessPending();
        expect(input.capturedAuth?.providers).toEqual(auth.providers);
        return prepareWorkflowDeps(input);
      },
    });

    try {
      await runtime.prepare();
      expect(cachedSourceOffering).toBeUndefined();
      if (carried) expect(vertexSnapshotOffering).toBeDefined();
      else expect(vertexSnapshotOffering).toBeUndefined();
      expect(accessPending).toBe(!carried);
      const catalogs = await createModelListingClient({
        authDir: connection.authDir,
        classifySlot: credentialSlotClassifier(testCapabilityModules()),
        providers: accessProviderRegistry(testCapabilityModules()).selection,
        modelsClient: getSharedModelsClient(userDataRoot),
        oauthPersistence: "access-only",
        modelAccess: connection.modelAccess,
        captureSubscriptions: () => connection.subscriptionCredentials,
      }).getModelCatalogs(auth, { mode: "audit" });
      const vertex = catalogs.candidates.get(accessProviderAccountKey({ kind: "singleton", providerId: "google_vertex" }));
      expect(vertex?.visibleModels?.has(vertexModel)).toBe(true);
      expect(vertex?.models?.has(vertexModel) ?? false).toBe(carried);
      expect(vertex?.visibleModels?.has("gemini-refused")).toBe(!carried);
      const grok = catalogs.candidates.get(accessProviderAccountKey({ kind: "subscription", providerId: "supergrok", instanceId: "primary" }));
      expect(grok?.models?.has("grok-allowed") ?? false).toBe(carried);
      expect(grok?.visibleModels?.has("grok-refused")).toBe(!carried);
      // The run's own audit lists fresh, and the transferred outcomes still decide what serves.
      const audited = await connectionEligibilitySources(connection, profileDirectory, testCapabilityModules, getSharedModelsClient(userDataRoot)).resolveCatalog({
        userDataRoot, authDirectory: () => profileDirectory, moduleSelection: testCapabilityModules, auth, discoveryMode: "audit",
      });
      expect([...audited.inventoryCandidates.get(accessProviderAccountKey({ kind: "singleton", providerId: "google_vertex" }))?.enabledOfferings?.keys() ?? []])
        .toEqual(carried ? [vertexModel] : []);
      if (carried) {
        const auditedGrok = audited.accounts.get(accessProviderAccountKey({ kind: "subscription", providerId: "supergrok", instanceId: "primary" }));
        expect(auditedGrok?.catalog.has("grok-allowed")).toBe(true);
        expect(auditedGrok?.effective.has("grok-allowed")).toBe(false);
      }
      expect(requests.some((url) => url.includes(":countTokens") || url.includes("/responses"))).toBe(false);
      expect(await readFile(join(profileDirectory, "provider-model-catalogs.json"))).toEqual(catalogBefore);
      expect(await readFile(join(profileDirectory, "model-preferences.json"))).toEqual(preferencesBefore);
      expect(await readdir(profileDirectory)).not.toContain("model-preferences-v5.json");
      expect(await readFile(join(profileDirectory, "auth.json"))).toEqual(authBefore);
      expect(await readdir(transferredAuthDirectory)).toEqual([]);
    } finally {
      await runtime.dispose();
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("an access-only audit serves the Claude token login's own fresh lineup, which no saved row or probe can replace", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "flywheel-headless-access-only-audit-"));
    const access = await new AuthProfileStore(userDataRoot).create("default");
    const profileDirectory = access.authDirectory;
    access.close();
    const snapshotFile = modelsSnapshotFile(userDataRoot);
    await mkdir(dirname(snapshotFile), { recursive: true });
    // models.dev prices the listed Haiku and offers Opus 4.8, which the CLI lineup omits and only a probe could admit.
    const anthropicRow = (id: string) => [id, {
      id, name: id, family: "claude", reasoning: true, tool_call: true, attachment: true, temperature: true,
      modalities: { input: ["text"], output: ["text"] }, limit: { context: 200_000, output: 32_000 }, cost: { input: 1, output: 5 },
    }] as const;
    await writeFile(snapshotFile, JSON.stringify(combinedModelsDevProviders({
      ...modelsDevDocument(),
      anthropic: { name: "Anthropic", npm: "@ai-sdk/anthropic", models: Object.fromEntries(["claude-haiku-5-5", "claude-opus-4-8"].map(anthropicRow)) },
    })));
    const stage = join(userDataRoot, "flywheel-auth-bundle-test");
    await mkdir(stage, { mode: 0o700 });
    if (process.platform === "win32") applyWindowsPrivateDirectoryAcl(stage);
    else chmodSync(stage, 0o700);
    const authFile = join(stage, "auth.json");
    await writeFile(authFile, JSON.stringify({ profile: "default", modelAccess: [], credentials: {}, externalLogins: { claude_agent_sdk: [{ access: "sk-ant-oat-token" }] } }), { mode: 0o600 });

    const listings: string[] = [];
    const claude = createClaudeAgentSdkModule({
      account: () => ({ home: testAccountHome(), user: "flywheel-test" }),
      describeLogin: async ({ configDir }) => {
        listings.push(configDir);
        return { loggedIn: true, models: [{ value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5" }] };
      },
      probeModel: async () => { throw new Error("an access-only connection probes nothing"); },
    });
    const catalog = installedModules().map((module) => module.id === CLAUDE_AGENT_SDK_MODULE_ID ? claude : module);
    const moduleSelection = () => composeFirstPartyModules(catalog);
    const providers = accessProviderRegistry(moduleSelection()).selection.definitions;
    const { connection, release } = await captureHeadlessSnapshotConnection(consumeHeadlessAuthSnapshot(authFile, providers), join(userDataRoot, "transferred"), providers);
    const [account] = connection.subscriptionCredentials.get(CLAUDE_AGENT_SDK_PROVIDER_ID) ?? [];
    const launcher: LauncherScope = {
      spawnOwned: () => Promise.reject(new Error("no launch in a unit test")),
      adoptOwned: () => Promise.reject(new Error("no adoption in a unit test")),
      open: () => launcher,
      close: async () => ({ settled: true }),
    };

    try {
      const resolved = await connectionEligibilitySources(connection, profileDirectory, moduleSelection, getSharedModelsClient(userDataRoot)).resolveCatalog({
        userDataRoot,
        authDirectory: () => profileDirectory,
        moduleSelection,
        auth: connection.auth,
        discoveryMode: "audit",
        launcher,
      });
      const candidate = resolved.inventoryCandidates.get(accessProviderAccountKey({ kind: "subscription", providerId: CLAUDE_AGENT_SDK_PROVIDER_ID, instanceId: account!.instanceId }));
      expect(candidate?.outcome).toMatchObject({ kind: "catalog", liveOutcome: "valid" });
      expect(listings).toHaveLength(1);
      expect([...candidate?.enabledOfferings?.values() ?? []].flat().map(({ wireModelId }) => wireModelId)).toContain("claude-haiku-5-5");
    } finally {
      release();
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test.each([false, true])("owns background refresh and cancels a discovery that waits for a key command=%s", async (cancelDiscovery) => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "flywheel-headless-catalog-owner-"));
    const store = new AuthProfileStore(userDataRoot);
    const access = await store.create("default");
    const profileDirectory = access.authDirectory;
    access.writeFile("auth.json", JSON.stringify({ openai_api: { type: "api_key", key: "!helper", lineageId: "00000000-0000-4000-8000-000000000001" } }));
    // Without a saved catalog, the first run waits for discovery, which reads the key.
    if (!cancelDiscovery) access.writeFile("provider-model-catalogs.json", JSON.stringify({
      version: 6,
      accounts: [{
        account: { kind: "singleton", providerId: "openai_api" },
        lineage: "00000000-0000-4000-8000-000000000001",
        rows: [{ modelId: "gpt-5.5", offerings: [{ wireModelId: "gpt-5.5", metadata: null, dataUse: "standard", transport: "openai-responses" }] }],
      }],
    }));
    access.close();
    const snapshotFile = modelsSnapshotFile(userDataRoot);
    await mkdir(dirname(snapshotFile), { recursive: true });
    await writeFile(snapshotFile, combinedModelsDevJson());

    let networkInvoked = false;
    let networkSettled = false;
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== "https://models.dev/catalog.json") {
        return new Response("unavailable", { status: 503 });
      }
      networkInvoked = true;
      try {
        await new Promise<never>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      } finally {
        networkSettled = true;
      }
      return new Response();
    }, { preconnect: originalFetch.preconnect });

    const auth = testAuthContext({
      apiKeys: { openai_api: "test-key" },
      credentialLineages: { openai_api: "00000000-0000-4000-8000-000000000001" },
    });
    const connection = captureProviderConnection({ authDir: profileDirectory, auth });
    let workflowPublications = 0;
    let usageAcquisitions = 0;
    const keyRead = Promise.withResolvers<void>();
    const releaseKey = Promise.withResolvers<void>();
    const runtime = await createHeadlessProfileRuntime({
      userDataRoot,
      modelsClient: getSharedModelsClient(userDataRoot),
      profile: { id: "default", directory: profileDirectory },
      moduleSelection: testCapabilityModules,
      allowTrainingRoutes: false,
      resolveKey: async () => {
        keyRead.resolve();
        await releaseKey.promise;
        return Redacted.make("test-key");
      },
      ...(cancelDiscovery ? {} : { connection }),
      workflowPreparation: workflowPreparation(userDataRoot),
      captureRuntimeConfig: testRuntimeConfigCapture,
      captureSubscriptionAdmission: async () => { throw new Error("Subscription admission is outside this cache ownership test"); },
      acquireUsageSettlementAuthority: async () => {
        usageAcquisitions++;
        return {
          profileId: "default",
          authorityIncarnation: "test",
          append: async () => ({ kind: "appended" as const }),
          release: async () => {},
        };
      },
      prepareWorkflowDeps: async (input) => {
        workflowPublications += 1;
        return prepareWorkflowDeps(input);
      },
    });

    const caller = new AbortController();
    let outcome: unknown;
    const operation = runtime.prepare(caller.signal).then((value) => { outcome = value; }, (error: unknown) => { outcome = error; });
    try {
      if (cancelDiscovery) {
        await keyRead.promise;
        const reason = new DOMException("Caller cancelled", "AbortError");
        caller.abort(reason);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(outcome).toBe(reason);
        expect(usageAcquisitions).toBe(0);
        expect(workflowPublications).toBe(0);
        releaseKey.resolve();
        await operation;
        expect(usageAcquisitions).toBe(0);
        expect(workflowPublications).toBe(0);
        return;
      }
      await operation;
      expect(outcome).toBeDefined();
      expect(workflowPublications).toBe(1);
      expect(networkInvoked).toBe(true);

      await runtime.dispose();
      expect(networkSettled).toBe(true);
      expect(workflowPublications).toBe(1);
    } finally {
      releaseKey.resolve();
      await operation;
      await runtime.dispose();
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });
});
