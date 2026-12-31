import { Redacted } from "effect";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { accessProviderAccountKey } from "../../../../../src/infra/providers/auth/provider-account.js";
import type { CatalogModelOffering } from "../../../../../src/infra/providers/catalog-model-offering.js";
import { createModelListingClient } from "../../../../../src/infra/providers/llm/access/model-listing.js";
import { providerModelInfo } from "../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { effortOptionsForMetadata } from "../../../../../src/infra/providers/llm/models/model-compat.js";
import { createModelsClient } from "../../../../../src/infra/providers/llm/models/models.js";
import { reminderIn } from "../../../../../src/infra/providers/llm/runtime-reminder-format.js";
import type { AccessProviderBuild } from "../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import type { StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { anthropicApiModule } from "../../../../../src/orchestration/modules/provider-anthropic-api/module.js";
import { credentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { fakeAvailability } from "../../agent-runtime/llm/_provider-chain-harness.js";
import { AUTH_DIR } from "../../config/_model-listing-fixtures.js";
import { testAuthContext } from "../../../../helpers/auth-context.js";
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { testCapabilityModules, testProviderSelection, testProviderSessionLifetime } from "../../../../helpers/provider-authority.js";
import { SHELL_CAPABILITIES } from "../../../../helpers/prompt-capabilities.js";
import { environmentFacts } from "../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js";

const temporaryDirectory = temporaryDirectories();

function build(id: string, contextLimit: number, outputLimit: number): AccessProviderBuild {
  const candidate = { kind: "singleton", providerId: "anthropic_api", spendMode: "direct_api" } as const;
  const metadata = providerModelInfo({ provider: "anthropic", id, contextLimit, outputLimit });
  return {
    notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(),
    candidate, providerIdentity: { name: "Anthropic API Key", credential: "api_key" },
    model: metadata.id, wireModelId: metadata.id, family: "anthropic",
    modelsClient: { async refresh() {}, getProviderCatalog: () => [], getTokenizerIdentity: () => undefined },
    connection: {
      id: "connection", profileId: "default", authDir: "/scratch/auth", oauthPersistence: "memory-only",
      auth: { providers: new Map([["anthropic_api", { kind: "api_key", key: Redacted.make("sk-ant-test") }]]), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map(),
    },
    classifySlot: () => "metered", availability: fakeAvailability({}).availability, ...projectFolders("/scratch"),
    attribution: { candidate, wireModelId: metadata.id, dataUse: "standard", resolvedModelMetadata: metadata },
    recordModelRefusal: () => {},
  };
}

test("one connection updates Claude reminders, output cap and beta headers when eligibility narrows", async () => {
  const [provider] = anthropicApiModule.contributions;
  // The client opens on the extended window; a later publication narrows the window and the output limit.
  const opened = build("claude-opus-4-6", 1_000_000, 64_000);
  const narrowed = build("claude-opus-4-6", 200_000, 8_000).attribution;
  const sent: { readonly maxTokens: unknown; readonly betas: string }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (_url: string | URL | Request, init?: RequestInit) => {
    const body: { max_tokens?: unknown } = JSON.parse(String(init?.body));
    sent.push({ maxTokens: body.max_tokens, betas: new Headers(init?.headers).get("anthropic-beta") ?? "" });
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }), { status: 400, headers: { "content-type": "application/json" } });
  }, { preconnect: originalFetch.preconnect });
  const options = { messages: [{ kind: "user", origin: "human", content: "Hi." }], tools: [], systemPrompt: { stable: "", session: "", conversation: "" } } satisfies StreamOptions;
  try {
    const adapter = await provider.value.createClient(opened);
    for (const [attribution, modelId, contextWindow] of [[opened.attribution, "claude-opus-4-6[1m]", 1_000_000], [narrowed, "claude-opus-4-6", 200_000]] as const) {
      const staged = await adapter.stage({ attribution, accountOfferings: [] });
      const reminders = staged.attempt.messagesToAppend?.(options.messages, environmentFacts("/scratch"), SHELL_CAPABILITIES);
      expect(reminders?.map((message) => reminderIn(message))).toMatchObject([
        { kind: "environment", workingDirectory: "/scratch" }, { kind: "model", modelId, contextWindow }, { kind: "date" },
      ]);
      expect(reminders?.[1]?.framing).toBe("claude");
      const client = await staged.connect();
      try {
        for await (const _event of client.streamWithTools(options)) { /* The recorded refusal ends the stream. */ }
      } catch { /* The recorded refusal fails the request after its body was sent. */ }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(sent.map(({ maxTokens }) => maxTokens)).toEqual([32_000, 8_000]);
  expect(sent.map(({ betas }) => betas.includes("context-1m"))).toEqual([true, false]);
});

test("Anthropic listing capabilities.effort owns effort levels, and a model stating no level keeps unstated low/medium/high budget control", async () => {
  const root = temporaryDirectory("flywheel-anthropic-efforts-");
  const listingRows = [
    {
      id: "claude-opus-4-6", display_name: "Claude Opus 4.6", max_input_tokens: 200_000, max_tokens: 64_000,
      capabilities: {
        thinking: true,
        effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: false }, max: { supported: true } },
      },
    },
    {
      id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5", max_input_tokens: 200_000, max_tokens: 64_000,
      capabilities: {
        thinking: true,
        effort: { supported: false, low: { supported: false }, medium: { supported: false }, high: { supported: false } },
      },
    },
  ];
  const document = modelsDevDocument();
  document.anthropic = {
    id: "anthropic", name: "Anthropic", npm: "@ai-sdk/anthropic",
    models: {
      "claude-opus-4-6": {
        id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, tool_call: true, release_date: "2026-02-17",
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh"] }],
        cost: { input: 5, output: 25 }, limit: { context: 200_000, output: 64_000 },
      },
      "claude-haiku-4-5": {
        id: "claude-haiku-4-5", name: "Claude Haiku 4.5", reasoning: true, tool_call: true, release_date: "2025-10-15",
        cost: { input: 1, output: 5 }, limit: { context: 200_000, output: 64_000 },
      },
    },
  };
  const sent: { model: string; thinking: unknown; outputConfig: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.anthropic.com/v1/models")) return Response.json({ data: listingRows, has_more: false });
    if (url.includes("/v1/messages")) {
      const body: { model: string; thinking?: unknown; output_config?: unknown } = JSON.parse(String(init?.body));
      sent.push({ model: body.model, thinking: body.thinking, outputConfig: body.output_config ?? null });
      return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }), { status: 400, headers: { "content-type": "application/json" } });
    }
    return Response.json(combinedModelsDevProviders(document));
  }, { preconnect: originalFetch.preconnect });
  try {
    const modelsClient = createModelsClient(join(root, "models.json"));
    await modelsClient.refresh(new AbortController().signal);
    const client = createModelListingClient({
      classifySlot: credentialSlotClassifier(testCapabilityModules()), authDir: AUTH_DIR, oauthPersistence: "access-only", providers: testProviderSelection(), modelsClient,
    });
    const auth = testAuthContext({ apiKeys: { anthropic_api: "sk-ant-test" }, credentialLineages: { anthropic_api: "c16045ec-29e2-43c7-bcde-ea7dc1e95280" } });
    const candidate = (await client.getModelCatalogs(auth, { mode: "fresh" })).candidates.get(accessProviderAccountKey({ kind: "singleton", providerId: "anthropic_api" }));
    const byWire = new Map([...candidate?.models?.values() ?? []].flat().map((offering) => [offering.wireModelId, offering]));
    const opus = byWire.get("claude-opus-4-6");
    const haiku = byWire.get("claude-haiku-4-5");
    if (opus === undefined || haiku === undefined) throw new Error("expected listed Anthropic models");
    const opusInfo = opus.resolvedMetadata;
    const haikuInfo = haiku.resolvedMetadata;
    if (opusInfo === undefined || haikuInfo === undefined) throw new Error("expected listed Anthropic metadata");

    expect(opusInfo.reasoningEfforts).toEqual(["low", "medium", "high", "max"]);
    expect(opusInfo.providerFields).toContain("reasoningEfforts");
    expect(effortOptionsForMetadata(opusInfo)).toEqual(["low", "medium", "high", "max"]);

    expect(haikuInfo.reasoningEfforts).toBeUndefined();
    expect(haikuInfo.providerFields ?? []).not.toContain("reasoningEfforts");
    expect(effortOptionsForMetadata(haikuInfo)).toEqual(["low", "medium", "high"]);

    const direct = anthropicApiModule.contributions[0].value.definition.dynamicCatalog?.canonicalize(listingRows[1]);
    expect(direct?.resolvedMetadata?.reasoningEfforts).toBeUndefined();
    expect(direct?.resolvedMetadata?.providerFields ?? []).not.toContain("reasoningEfforts");

    for (const [offering, modelId, reasoningEffort] of [[opus, "claude-opus-4.6", "max"], [haiku, "claude-haiku-4.5", "medium"]] as const) {
      const requestBuild = effortBuild(offering, modelId);
      const adapter = await anthropicApiModule.contributions[0].value.createClient(requestBuild);
      const anthropicClient = await (await adapter.stage({ attribution: requestBuild.attribution, accountOfferings: [] })).connect();
      try {
        for await (const _event of anthropicClient.streamWithTools({
          messages: [{ kind: "user", origin: "human", content: "Hi." }], tools: [], systemPrompt: { stable: "", session: "", conversation: "" }, reasoningEffort,
        } satisfies StreamOptions)) { /* The recorded refusal ends the stream. */ }
      } catch { /* The recorded refusal fails the request after its body was sent. */ }
    }
    expect(sent).toEqual([
      { model: "claude-opus-4-6", thinking: { type: "adaptive", display: "summarized" }, outputConfig: { effort: "max" } },
      { model: "claude-haiku-4-5", thinking: { type: "enabled", budget_tokens: 8_192, display: "summarized" }, outputConfig: null },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function effortBuild(offering: CatalogModelOffering, modelId: string): AccessProviderBuild {
  const metadata = offering.resolvedMetadata;
  if (metadata === undefined) throw new Error("expected listed model metadata");
  const base = build(modelId, metadata.contextLimit, metadata.outputLimit ?? 8_192);
  return {
    ...base,
    wireModelId: offering.wireModelId,
    family: metadata.family,
    attribution: { candidate: base.candidate, wireModelId: offering.wireModelId, dataUse: offering.dataUse, resolvedModelMetadata: metadata, transport: "anthropic-messages" },
  };
}
