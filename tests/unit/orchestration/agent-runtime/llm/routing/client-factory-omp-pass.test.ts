/**
 * OMP Pass endpoint dispatch in the client factory: each wire goes to its own Stencil Cloud endpoint with the exact
 * wire id, the account's key, and the headers that identify Flywheel and the session. Requests are captured at a
 * stubbed global fetch; no network I/O occurs.
 */
import { expect, test } from "bun:test";
import { Redacted } from "effect";
import { captureProviderConnection } from "../../../../../../src/infra/providers/auth/auth-context.js";
import type { OfferingTransport } from "../../../../../../src/infra/providers/catalog-model-offering.js";
import type { AccessProviderCandidate } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { offeringTransportFamily } from "../../../../../../src/infra/providers/llm/models/model-family.js";
import { createModelsClient, type ReasoningEffort } from "../../../../../../src/infra/providers/llm/models/models.js";
import { authDir, modelsSnapshotFile } from "../../../../../../src/infra/platform/files/paths.js";
import { createAdmittedClient, type ModelRefusalRecord } from "../../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js";
import { authProviders } from "../../../../../helpers/auth-context.js";
import { testDirectories, projectFolders } from "../../../../../helpers/directories.js";
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js";
import { testCapabilityModules, testEligibility, testProviderSessionLifetime } from "../../../../../helpers/provider-authority.js";
import { fakeAvailability, requestEvents } from "../_provider-chain-harness.js";

const DIRECTORIES = testDirectories("/scratch");

interface CapturedRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: { readonly model?: unknown; readonly thinking?: { readonly type?: unknown } };
}

const stubbed = () => new Response('{"error":{"message":"stub"}}', { status: 400, headers: { "content-type": "application/json" } });

/** Sends one request for `model` through the admitted OMP Pass client into a stubbed fetch that answers with `answer`,
 *  and returns it with the refusals that the client recorded. */
async function sentRequest(model: string, wireModelId: string, transport: OfferingTransport, reasoningEffort: ReasoningEffort, answer: () => Response = stubbed) {
  const requests: CapturedRequest[] = [];
  const refusals: Pick<ModelRefusalRecord, "wireModelId" | "refusal">[] = [];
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
      subscriptionCredentials: new Map([["omp_pass", [{ instanceId: "pass", credential: { type: "api_key", key: Redacted.make("sk-omp-test") } }]]]),
    });
    const providers = accessProviderRegistry(testCapabilityModules());
    const eligibility = testEligibility({
      candidateOfferings: (candidate: AccessProviderCandidate) => [{
        candidate, wireModelId, dataUse: "standard" as const, transport, catalogMetadata: null,
        resolvedModelMetadata: modelInfo(offeringTransportFamily(transport), model, "test", 1, 4, "2026-11-01"),
      }],
    });
    const client = await createAdmittedClient(
      providers.selection.plan(model, connection, eligibility),
      createModelsClient(modelsSnapshotFile(DIRECTORIES.userDataRoot)),
      connection,
      { notify: () => {}, recordModelRefusal: ({ wireModelId: refused, refusal }) => { refusals.push({ wireModelId: refused, refusal }); }, providerSessionLifetime: testProviderSessionLifetime(), ...projectFolders(DIRECTORIES.projectRoot), providers, eligibility, allowTrainingRoutes: false, requestAdmission: async () => Object.freeze({ spendSources: () => undefined, subscriptionSpendAuthorizationFor: () => undefined }), availability: { forCandidates: () => fakeAvailability({}).availability } },
    );
    try {
      await requestEvents(client, { messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt(""), providerSessionKey: "provider-session-stable", cacheRetention: "none", reasoningEffort });
    } catch {
      // The stubbed error is the expected terminal outcome.
    }
  } finally {
    globalThis.fetch = original;
  }
  expect(requests).toHaveLength(1);
  return { request: requests[0]!, refusals };
}

test.each([
  ["claude-opus-5.6", "anthropic/claude-opus-5-6", "anthropic-messages", "https://cloud.stencil.so/v1/messages", "x-api-key", "sk-omp-test"],
  ["gpt-6.3-astra", "openai/gpt-6.3-astra", "openai-responses", "https://cloud.stencil.so/v1/responses", "authorization", "Bearer sk-omp-test"],
  ["deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash", "chat-completions", "https://cloud.stencil.so/v1/chat/completions", "authorization", "Bearer sk-omp-test"],
] as const)("OMP Pass serves %s as %s over %s", async (model, wireModelId, transport, url, keyHeader, key) => {
  const { request } = await sentRequest(model, wireModelId, transport, "high");

  expect(request.url).toBe(url);
  expect(request.body.model).toBe(wireModelId);
  expect(request.headers.get(keyHeader)).toBe(key);
  const userAgent = request.headers.get("user-agent");
  expect(userAgent).toMatch(/^flywheel\/\d+\.\d+\.\d+ \([^ ;]+; [^ ;]+\)$/);
  expect(request.headers.get("x-stencil-client")).toBe(userAgent);
  expect(request.headers.get("x-session-id")).toBe("provider-session-stable");
});

test("a Claude model behind a vendor prefix keeps the request rules of its family", async () => {
  // Claude Opus from version 5.5 on rejects disabled thinking, so an off request takes the adaptive shape.
  const { request } = await sentRequest("claude-opus-5.6", "anthropic/claude-opus-5-6", "anthropic-messages", "off");

  expect(request.body.thinking?.type).toBe("adaptive");
});

test.each([
  ["claude-opus-5.6", "anthropic/claude-opus-5-6", "anthropic-messages"],
  ["gpt-6.3-astra", "openai/gpt-6.3-astra", "openai-responses"],
  ["grok-4.7", "xai/grok-4.7", "chat-completions"],
] as const)("a request for %s that OMP Pass keeps to its own client records a refusal of that model, not a rejected key", async (model, wireModelId, transport) => {
  const { refusals } = await sentRequest(model, wireModelId, transport, "high", () => Response.json({ error: { type: "grant_client_restricted", message: "Sign in with another client to use this model" } }, { status: 403 }));

  expect(refusals).toEqual([{ wireModelId, refusal: { kind: "model" } }]);
});
