/**
 * Fireworks Nexus requests from the client factory: the exact wire id, the account's key, the session affinity, the
 * limit on Nexus Auto, and the cost that a response states. Requests are captured at a stubbed global fetch.
 */
import { expect, test } from "bun:test";
import { Redacted } from "effect";
import { captureProviderConnection } from "../../../../../../src/infra/providers/auth/auth-context.js";
import type { AccessProviderCandidate } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { createModelsClient, type ModelInfo } from "../../../../../../src/infra/providers/llm/models/models.js";
import { authDir, modelsSnapshotFile } from "../../../../../../src/infra/platform/files/paths.js";
import { createAdmittedClient, type ModelRefusalRecord } from "../../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import type { ProviderStreamEvent, StreamOptions } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js";
import { authProviders } from "../../../../../helpers/auth-context.js";
import { testDirectories, projectFolders } from "../../../../../helpers/directories.js";
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js";
import { testCapabilityModules, testEligibility, testProviderSessionLifetime } from "../../../../../helpers/provider-authority.js";
import { fakeAvailability, requestEvents } from "../_provider-chain-harness.js";

const DIRECTORIES = testDirectories("/scratch");
const GLM = "accounts/fireworks/models/glm-5p3";
const GLM_FAST = "accounts/fireworks/routers/glm-5p3-fast";

const streamed = (usage: { readonly [field: string]: unknown }) => () => new Response([
  { id: "r", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
  { id: "r", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000, ...usage } },
].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });

/** Sends one request through the admitted Nexus client into a fetch that answers with `answer`. */
async function sentRequest(model: string, wireModelId: string, answer: () => Response, options: Partial<StreamOptions> = {}, info: Partial<ModelInfo> = {}) {
  const requests: { url: string; headers: Headers; body: { readonly [field: string]: unknown } }[] = [];
  const refusals: Pick<ModelRefusalRecord, "wireModelId" | "refusal">[] = [];
  let events: readonly ProviderStreamEvent[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: input instanceof Request ? input.url : String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return answer();
  }, { preconnect: original.preconnect });
  try {
    const connection = captureProviderConnection({
      profileId: "default",
      authDir: authDir(DIRECTORIES.userDataRoot, "default"),
      auth: { providers: authProviders(), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map([["fireworks_nexus", [{ instanceId: "plan", credential: { type: "api_key", key: Redacted.make("fw_test") } }]]]),
    });
    const providers = accessProviderRegistry(testCapabilityModules());
    const eligibility = testEligibility({
      candidateOfferings: (candidate: AccessProviderCandidate) => [{
        candidate, wireModelId, dataUse: "standard" as const, transport: "chat-completions", catalogMetadata: null,
        resolvedModelMetadata: modelInfo("chat-completions", model, "test", 2, 4, "2026-11-01", info),
      }],
    });
    const client = await createAdmittedClient(
      providers.selection.plan(model, connection, eligibility),
      createModelsClient(modelsSnapshotFile(DIRECTORIES.userDataRoot)),
      connection,
      { notify: () => {}, recordModelRefusal: ({ wireModelId: refused, refusal }) => { refusals.push({ wireModelId: refused, refusal }); }, providerSessionLifetime: testProviderSessionLifetime(), ...projectFolders(DIRECTORIES.projectRoot), providers, eligibility, allowTrainingRoutes: false, requestAdmission: async () => Object.freeze({ spendSources: () => undefined, subscriptionSpendAuthorizationFor: () => undefined }), availability: { forCandidates: () => fakeAvailability({}).availability } },
    );
    try {
      events = await requestEvents(client, { messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt(""), providerSessionKey: "provider-session-stable", cacheRetention: "none", reasoningEffort: "high", ...options });
    } catch {
      // A refused request ends in the terminal error of the chain.
    }
  } finally {
    globalThis.fetch = original;
  }
  expect(requests).toHaveLength(1);
  return { request: requests[0]!, refusals, usage: events.find((event) => event.kind === "usage") };
}

test.each([
  { model: "nexus-auto", wireModelId: "auto", providers: "fireworks" },
  { model: "glm-5.3", wireModelId: GLM, providers: null },
])("Fireworks Nexus serves $model as $wireModelId, and only Auto is limited to Fireworks-hosted models", async ({ model, wireModelId, providers }) => {
  const { request, usage } = await sentRequest(model, wireModelId, streamed({ cost: 0.0123 }));

  expect(request.url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
  expect(request.body.model).toBe(wireModelId);
  expect(request.headers.get("authorization")).toBe(`Bearer ${"fw_test"}`);
  expect(request.headers.get("user-agent")).toMatch(/^flywheel\//);
  expect(request.headers.get("x-session-affinity")).toBe("provider-session-stable");
  expect(request.headers.get("x-nexus-providers")).toBe(providers);
  expect(usage).toMatchObject({ reportedChargeUsd: 0.0123 });
});

test("a Fireworks Nexus response without a cost states none, and Fast uses the faster lane", async () => {
  const fast = { pricing: { status: "available", rateCard: { input: 3, output: 6 }, provenance: { source: "provider-api", provider: "fireworks-ai", model: GLM_FAST } } } as const;
  const { request, usage } = await sentRequest("glm-5.3", GLM, streamed({}), { speed: "fast" }, { fast });

  expect(request.body.model).toBe(GLM_FAST);
  expect(usage).toMatchObject({ servedTier: "fast" });
  expect(usage).not.toHaveProperty("reportedChargeUsd");
});

test("a model that Fireworks Nexus does not serve is refused for this account only", async () => {
  const { refusals } = await sentRequest("gpt-oss-120b", "accounts/fireworks/models/gpt-oss-120b", () => Response.json({ error: { code: "NOT_FOUND", param: "model", message: "Model not found, inaccessible, and/or not deployed" } }, { status: 404 }));

  expect(refusals).toEqual([{ wireModelId: "accounts/fireworks/models/gpt-oss-120b", refusal: { kind: "model" } }]);
});
