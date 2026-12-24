import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { installCustomProviders } from "../../../helpers/custom-providers.js";
import { captureProviderConnection, type AuthContext } from "../../../../src/infra/providers/auth/auth-context.js";
import { getAuthStatusWithDiagnostics } from "../../../../src/orchestration/auth/auth-actions.js";
import { createAuthStatusProjection } from "../../../../src/orchestration/app-service/auth/auth-status-projection.js";
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js";
import { composeFirstPartyModules, installedCredentialProviderIds } from "../../../../src/orchestration/module-contract/module-composition.js";

import { accessProviderRegistry } from "../../../../src/orchestration/config/models/access-provider-registry.js";
import { providerModelInfo } from "../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { stableSystemPrompt } from "../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { candidateCredentialLineage, captureAccountConnection, createAdmittedClient } from "../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { authProviders } from "../../../helpers/auth-context.js";
import { temporaryDirectories } from "../../../helpers/directories.js";
import { testEligibility, testProviderSessionLifetime } from "../../../helpers/provider-authority.js";
import { fakeModelsClient } from "../../../helpers/model-tier-fixtures.js";
import { fakeAvailability, requestEvents } from "../agent-runtime/llm/_provider-chain-harness.js";
// End-to-end over the provider seams: a [custom_providers] entry becomes a
// composed provider contribution, joins the credential vocabulary, and the
// chain plan admits exactly the right provider for its declared models.

const LOCAL_LLAMA = {
  id: "local_llama",
  displayName: "Local Llama",
  section: "custom_providers" as const,
  baseUrl: "http://localhost:8080/v1",
  modelIds: new Set(["llama-3.3-70b", "gpt-4o"]),
  catalogId: undefined,
  contextLimit: 128_000,
};

function authWith(overrides: Partial<AuthContext>): AuthContext {
  return {
    providers: authProviders(),
    credentialLineages: {}, droppedCredentials: [],
    ...overrides,
  };
}

const OLLAMA = {
  id: "ollama",
  section: "local_providers" as const,
  displayName: "Ollama",
  baseUrl: "http://localhost:11434/v1",
  modelIds: undefined,
  catalogId: undefined,
  contextLimit: 32_768,
};

const eligibility = testEligibility({
  candidateOfferings: (candidate, model) => model === "llama-3.3-70b" && candidate.providerId === "local_llama"
    ? [{ candidate, wireModelId: model, dataUse: "standard", transport: "chat-completions" }]
    : model === "gpt-4o"
      ? [{ candidate, wireModelId: model, dataUse: "standard", transport: candidate.providerId === "local_llama" ? "chat-completions" : "openai-responses" }]
      : [],
});

const temporaryDirectory = temporaryDirectories();

afterEach(() => {
  installCustomProviders([]);
});

describe("custom provider composition", () => {
  it("registers the provider's metadata, model restrictions, client factory and live credential id", () => {
    installCustomProviders([LOCAL_LLAMA]);
    expect(installedCredentialProviderIds()).toContain("local_llama");
    const registry = accessProviderRegistry(composeFirstPartyModules());
    const definition = registry.selection.definitions.find(({ id }) => id === "local_llama");
    expect(definition).toMatchObject({ spendMode: "direct_api", defaultChatTransport: "chat-completions" });
    expect(definition?.staticModelUnavailableReason?.("unknown-model")).toBeDefined();
    expect(definition?.staticModelUnavailableReason?.("llama-3.3-70b")).toBeUndefined();
    expect(typeof registry.factories.get("local_llama")).toBe("function");
    expect(registry.selection.displayName("local_llama")).toBe("Local Llama");
    expect(registry.selection.billing("local_llama")).toBe("metered");
    expect(registry.selection.catalogId("local_llama")).toBe("local_llama");
    installCustomProviders([]);
    expect(installedCredentialProviderIds()).not.toContain("local_llama");
  });

  it("routes custom-only models directly and prefers first-party providers for shared models", () => {
    installCustomProviders([LOCAL_LLAMA]);
    const registry = accessProviderRegistry(composeFirstPartyModules());
    const auth = authWith({
      providers: authProviders({ apiKeys: { openai_api: "sk-first-party", local_llama: "sk-custom" } }),
    });
    const connection = captureProviderConnection({ authDir: "/scratch/unused", auth });
    const plan = registry.selection.plan("llama-3.3-70b", connection, eligibility, false);
    expect(plan.kind).toBe("admitted");
    if (plan.kind === "admitted") {
      expect(plan.family).toBe("chat-completions");
      expect(plan.candidates).toEqual([{ kind: "singleton", providerId: "local_llama", spendMode: "direct_api" }]);
    }
    const shared = registry.selection.plan("gpt-4o", connection, eligibility, false);
    expect(shared.kind).toBe("admitted");
    if (shared.kind === "admitted") expect(shared.candidates).toEqual([{ kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }, { kind: "singleton", providerId: "local_llama", spendMode: "direct_api" }]);
  });

  it("plans a keyless local provider's dynamic models with its endpoint's lineage", () => {
    installCustomProviders([OLLAMA]);
    const registry = accessProviderRegistry(composeFirstPartyModules());
    const definition = registry.selection.definitions.find(({ id }) => id === "ollama");
    expect(definition?.auth).toMatchObject({ kind: "none" });
    expect(definition?.dynamicCatalog?.membership).toBe("first-party");
    expect(definition?.staticModelUnavailableReason?.("any-served-model")).toBeUndefined();
    expect(registry.selection.getConfigured(authWith({}))).toContain("ollama");
    const connection = captureAccountConnection(authWith({ subscriptionCredentials: new Map() }), "/scratch/unused", registry, "default");
    const lineage = candidateCredentialLineage(connection, { kind: "singleton", providerId: "ollama", spendMode: "direct_api" });
    // Usage settlement records the lineage as a UUID; it stays fixed for one address and changes with it.
    expect(lineage).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const served = testEligibility({ candidateOfferings: (candidate, model) => candidate.providerId === "ollama" && model === "inkling-2-mini" ? [{ candidate, wireModelId: "inkling-2-mini:latest", dataUse: "standard", transport: "chat-completions" }] : [] });
    const plan = registry.selection.plan("inkling-2-mini", connection, served, false);
    expect(plan.kind).toBe("admitted");
    if (plan.kind === "admitted") expect(plan.candidates).toEqual([{ kind: "singleton", providerId: "ollama", spendMode: "direct_api" }]);

    installCustomProviders([{ ...OLLAMA, baseUrl: "http://localhost:11500/v1" }]);
    const moved = accessProviderRegistry(composeFirstPartyModules());
    expect(candidateCredentialLineage(captureAccountConnection(authWith({ subscriptionCredentials: new Map() }), "/scratch/unused", moved, "default"), { kind: "singleton", providerId: "ollama", spendMode: "direct_api" })).not.toBe(lineage);
  });

  it("sends a role's OpenAI options to a declared endpoint", async () => {
    installCustomProviders([OLLAMA]);
    const providers = accessProviderRegistry(composeFirstPartyModules());
    const served = testEligibility({ candidateOfferings: (candidate, model) => candidate.providerId === "ollama" ? [{ candidate, wireModelId: model, dataUse: "standard", transport: "chat-completions", resolvedModelMetadata: providerModelInfo({ provider: "ollama", family: "chat-completions", id: model }) }] : [] });
    const connection = captureProviderConnection({ profileId: "default", authDir: "/scratch/unused", auth: authWith({}) });
    const original = globalThis.fetch;
    const bodies: unknown[] = [];
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    }, { preconnect: original.preconnect });
    try {
      const { availability } = fakeAvailability({});
      const client = await createAdmittedClient(providers.selection.plan("inkling-2-mini", connection, served, false), fakeModelsClient, connection, {
        notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(), projectRoot: "/scratch", providers, eligibility: served, allowTrainingRoutes: false,
        requestAdmission: async () => ({ subscriptionSpendAuthorizationFor: () => undefined }), availability: { forCandidates: () => availability },
      });
      await expect(requestEvents(client, {
        messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt(""),
        providerOptions: { openai: { text_verbosity: "low", extra_body: { user: "team-7" } } },
      })).rejects.toThrow("stub");
      expect(bodies).toEqual([expect.objectContaining({ model: "inkling-2-mini", verbosity: "low", user: "team-7" })]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("distinguishes unconfigured, keyless and rejected providers from both tables in auth status", () => {
    const accountHome = temporaryDirectory("flywheel-test-local-provider-status-");
    const authDir = join(accountHome, ".flywheel", "auth");
    mkdirSync(authDir, { recursive: true });
    // One id rejected in both tables is two rows: each keeps its own table and login method.
    installCustomProviders([LOCAL_LLAMA, OLLAMA], [
      { id: "lmstudio", section: "custom_providers", reason: "base_url must be an http(s) URL." },
      { id: "lmstudio", section: "local_providers", reason: "base_url must be an http(s) URL." },
    ]);
    const status = getAuthStatusWithDiagnostics(authDir).providers;
    expect(status.find((row) => row.providerId === "local_llama")?.source).toBe("unconfigured");
    expect(status.find((row) => row.providerId === "ollama")).toEqual({ providerId: "ollama", source: "keyless", accounts: [], localProviderId: "ollama" });
    const rejected = status.filter((row) => row.source === "misconfigured");
    expect(rejected).toHaveLength(2);
    expect(rejected.map((row) => row.providerId)).not.toContain("lmstudio");
    const profile = { id: "default", persistedId: "default", displayName: "Default", source: "default" as const, directory: authDir, projectBinding: undefined, retirements: {}, availableProfiles: [{ id: "default", displayName: "Default" }] };
    const projection = createAuthStatusProjection({
      initialProfile: profile,
      moduleSelection: () => composeFirstPartyModules(),
      subscriptionSpendConsent: () => ({ kind: "unavailable", profileId: profile.id, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE }),
    });
    const rows = projection.view(profile).providers;
    expect(rows.find((row) => row.providerId === "ollama")).toMatchObject({ source: "keyless", configured: true, loginMethod: "none", displayName: "Ollama", localProviderId: "ollama" });
    for (const { providerId } of rejected) {
      expect(rows.find((row) => row.providerId === providerId)).toMatchObject({ source: "misconfigured", configured: false });
    }
    // Only a [local_providers] row names the entry that removing it deletes.
    expect(rows.filter((row) => row.source === "misconfigured").map(({ loginMethod, displayName, detail, localProviderId }) => ({ loginMethod, displayName, detail, localProviderId }))).toEqual([
      { loginMethod: "api-key", displayName: "[custom_providers.lmstudio] (rejected)", detail: "base_url must be an http(s) URL.", localProviderId: undefined },
      { loginMethod: "none", displayName: "[local_providers.lmstudio] (rejected)", detail: "base_url must be an http(s) URL.", localProviderId: "lmstudio" },
    ]);
  });

  it("refuses a custom model when its key is absent", () => {
    installCustomProviders([LOCAL_LLAMA]);
    const registry = accessProviderRegistry(composeFirstPartyModules());
    const connection = captureProviderConnection({ authDir: "/scratch/unused", auth: authWith({}) });
    const plan = registry.selection.plan("llama-3.3-70b", connection, eligibility, false);
    expect(plan.kind).toBe("unavailable");
    if (plan.kind === "unavailable") expect(plan.reason).toContain("No captured provider catalog");
  });
});
