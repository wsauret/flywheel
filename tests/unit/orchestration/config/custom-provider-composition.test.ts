import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
import { temporaryDirectories, projectFolders } from "../../../helpers/directories.js";
import { testEligibility, testProviderSessionLifetime } from "../../../helpers/provider-authority.js";
import { fakeModelsClient } from "../../../helpers/model-tier-fixtures.js";
import type { CustomProviderDefinition } from "../../../../src/infra/providers/llm/custom-provider-registry.js";
import { FUNCTION_TOOL_PRESENTATION, type ServingAttempt, type StreamOptions } from "../../../../src/orchestration/agent-runtime/llm/types.js";
import { ApiError } from "../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js";
import { ProviderAttemptFailure } from "../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { fakeAvailability, preparedRequest } from "../agent-runtime/llm/_provider-chain-harness.js";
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
  api: "chat-completions" as const,
  sharedFacts: { contextLimit: 128_000 },
  modelFacts: new Map(),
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
  api: "chat-completions" as const,
  sharedFacts: { contextLimit: 32_768 },
  modelFacts: new Map(),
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

  /** Sends one request for `model` to the installed entry `ollama`, whose endpoint refuses it, and returns the admitted
   *  attempt, what the endpoint received, and the failure. */
  async function refusedRequest(entry: CustomProviderDefinition, model: string, options: Partial<StreamOptions>, refusal: { readonly status: number; readonly message: string }) {
    installCustomProviders([entry]);
    const transport = entry.api === "responses" ? "openai-responses" as const : "chat-completions" as const;
    const providers = accessProviderRegistry(composeFirstPartyModules());
    const served = testEligibility({ candidateOfferings: (candidate, id) => candidate.providerId === "ollama" ? [{ candidate, wireModelId: id, dataUse: "standard", transport, resolvedModelMetadata: providerModelInfo({ provider: "ollama", family: "chat-completions", id }) }] : [] });
    const connection = captureProviderConnection({ profileId: "default", authDir: "/scratch/unused", auth: authWith({}) });
    const original = globalThis.fetch;
    const sent: { readonly url: string; readonly authorization: string | null; readonly body: unknown }[] = [];
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: input instanceof Request ? input.url : String(input), authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return Response.json({ error: { message: refusal.message } }, { status: refusal.status });
    }, { preconnect: original.preconnect });
    try {
      const { availability } = fakeAvailability({});
      const client = await createAdmittedClient(providers.selection.plan(model, connection, served, false), fakeModelsClient, connection, {
        notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(), ...projectFolders("/scratch"), providers, eligibility: served, allowTrainingRoutes: false,
        requestAdmission: async () => ({ subscriptionSpendAuthorizationFor: () => undefined }), availability: { forCandidates: () => availability },
      });
      const { attempt, failure } = await (await client.admitRequest()).run<{ readonly attempt: ServingAttempt; readonly failure: unknown }>({
        prepare: preparedRequest,
        execute: async ({ client: adapter, attempt: serving }) => {
          const stream = adapter.streamWithTools({ messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt(""), ...options });
          const error = await Array.fromAsync(stream).then(() => undefined, (cause: unknown) => cause);
          return { kind: "success", value: { attempt: serving, failure: error } };
        },
      });
      return { sent, failure, attempt };
    } finally {
      globalThis.fetch = original;
    }
  }

  it("sends a role's OpenAI options to a declared endpoint", async () => {
    const { sent, failure } = await refusedRequest(OLLAMA, "inkling-2-mini", { providerOptions: { openai: { text_verbosity: "low", extra_body: { user: "team-7" } } } }, { status: 400, message: "stub" });
    expect(String(failure)).toContain("stub");
    expect(sent).toEqual([{ url: "http://localhost:11434/v1/chat/completions", authorization: null, body: expect.objectContaining({ model: "inkling-2-mini", verbosity: "low", user: "team-7" }) }]);
  });

  it("sends an entry on the Responses API every tool and every earlier call as a JSON function, also for a GPT model name", async () => {
    const applyPatch = { name: "apply_patch", description: "Apply a patch", input_schema: { type: "object", properties: { input: { type: "string" } } }, wire: { kind: "custom" as const, grammar: { syntax: "lark" as const, definition: "start: x" }, functionDescription: "Put the patch in the input string" } };
    const { sent, attempt } = await refusedRequest({ ...OLLAMA, api: "responses" }, "gpt-5.5", {
      tools: [applyPatch],
      messages: [
        { kind: "user", content: "edit" },
        { kind: "assistant", provider: "openai", api: "openai-responses", model: "gpt-6-luna", accessProvider: "chatgpt", content: [{ type: "tool_use", id: "earlier", providerCallId: "call_earlier", providerItemId: "ctc_earlier", name: "apply_patch", input: { input: "patch" } }] },
        { kind: "toolResult", toolUseId: "earlier", content: [{ type: "text", text: "Done" }] },
        { kind: "user", content: "continue" },
      ],
    }, { status: 400, message: "stub" });
    expect(sent).toMatchObject([{ url: "http://localhost:11434/v1/responses", authorization: null, body: { model: "gpt-5.5", tools: [{ type: "function", name: "apply_patch", description: "Put the patch in the input string" }] } }]);
    const body = JSON.stringify(sent[0]?.body);
    expect(body).toContain('"type":"function_call"');
    expect(body).not.toContain("custom");
    // The request record and the replay read the tool form from the attempt.
    expect(attempt.toolPresentation).toBe(FUNCTION_TOOL_PRESENTATION);
  });

  it.each([
    ["chat-completions", 404, "Not Found", "responses"],
    ["chat-completions", 400, "Use /v1/responses for this deployment", "responses"],
    ["responses", 404, "Not Found", "chat-completions"],
  ] as const)("names the api field when an entry on %s answers HTTP %i with %p", async (api, status, message, other) => {
    const { failure } = await refusedRequest({ ...OLLAMA, api }, "corp-alias", {}, { status, message });
    const cause = failure instanceof ProviderAttemptFailure ? failure.cause : failure;
    if (!(cause instanceof ApiError)) throw new TypeError(`Expected an ApiError, got ${String(cause)}`);
    expect(cause.message).toContain(`set api = "${other}" under [local_providers.ollama] in flywheel.toml.`);
    expect(cause.message).toContain(message);
    expect(cause.copy?.message).toBe(cause.message);
  });

  it("leaves a refusal that names no route as it is", async () => {
    const { failure } = await refusedRequest(OLLAMA, "corp-alias", {}, { status: 400, message: "messages is too long" });
    expect(String(failure)).not.toContain("api =");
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
    expect(status.find((row) => row.providerId === "ollama")).toEqual({ providerId: "ollama", source: "keyless", accounts: [], server: { id: "ollama", section: "local_providers", api: "chat-completions", removable: true } });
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
    expect(rows.find((row) => row.providerId === "ollama")).toMatchObject({ source: "keyless", configured: true, loginMethod: "none", displayName: "Ollama", server: { id: "ollama", section: "local_providers" } });
    for (const { providerId } of rejected) {
      expect(rows.find((row) => row.providerId === providerId)).toMatchObject({ source: "misconfigured", configured: false });
    }
    // Each row names its own entry, and a row without a key can lose it.
    expect(rows.filter((row) => row.source === "misconfigured").map(({ loginMethod, displayName, detail, server }) => ({ loginMethod, displayName, detail, server }))).toEqual([
      { loginMethod: "api-key", displayName: "[custom_providers.lmstudio] (rejected)", detail: "base_url must be an http(s) URL.", server: { id: "lmstudio", section: "custom_providers", removable: true } },
      { loginMethod: "none", displayName: "[local_providers.lmstudio] (rejected)", detail: "base_url must be an http(s) URL.", server: { id: "lmstudio", section: "local_providers", removable: true } },
    ]);
  });

  it("keeps the entry of a server that still holds its key, also while the entry is rejected", () => {
    const authDir = join(temporaryDirectory("flywheel-test-server-key-"), "auth");
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({ local_llama: { type: "api_key", key: "gateway-key-1234" } }), { mode: 0o600 });
    const row = () => getAuthStatusWithDiagnostics(authDir).providers.find(({ server }) => server?.id === "local_llama");
    installCustomProviders([LOCAL_LLAMA]);
    expect(row()).toMatchObject({ source: "stored_key", server: { section: "custom_providers", api: "chat-completions", removable: false } });
    installCustomProviders([], [{ id: "local_llama", section: "custom_providers", reason: "base_url must be an http(s) URL." }]);
    expect(row()).toMatchObject({ source: "misconfigured", server: { removable: false } });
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
