import { expect, test } from "bun:test";
import { Redacted } from "effect";
import { listedProviders, requestsByProvider, servedByUnlistedProvider } from "../../../bench/chat-ab/worker-providers.js";
import { validateGuidanceSnapshot } from "../../../bench/chat-ab/guidance-auth.js";
import type { AccessProviderCandidate } from "../../../src/infra/providers/llm/access/access-provider.js";
import { createModelsClient } from "../../../src/infra/providers/llm/models/models.js";
import { authDir, modelsSnapshotFile } from "../../../src/infra/platform/files/paths.js";
import { createAdmittedClient } from "../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { stableSystemPrompt } from "../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { captureHeadlessSnapshotConnection, decodeHeadlessAuthSnapshot } from "../../../src/orchestration/app-service/auth/headless/benchmark-auth-file.js";
import type { HeadlessBenchmarkExecution } from "../../../src/orchestration/modules/development/benchmark/execution/headless-execution-contract.js";
import { testDirectories } from "../../helpers/directories.js";
import { fakeFetch } from "../../helpers/fake-fetch.js";
import { modelInfo } from "../../helpers/model-tier-fixtures.js";
import { testEligibility, testProviderRegistry, testProviderSessionLifetime } from "../../helpers/provider-authority.js";
import { fakeAvailability, requestEvents } from "../orchestration/agent-runtime/llm/_provider-chain-harness.js";

const DIRECTORIES = testDirectories("/scratch");
const LISTED = "omp_pass,opencode_go";
const MODEL = "deepseek-v4.1-flash-1214";

const account = (name: string) => [{
  id: crypto.randomUUID(), identity: `${name}@example.com`, lineageId: crypto.randomUUID(),
  credential: { type: "api_key", key: `synthetic-${name}` },
}];

function completion(): Response {
  const chunk = (delta: { readonly role?: string; readonly content?: string }, finish: string | null) => `data: ${JSON.stringify({
    id: "served", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
  return new Response(`${chunk({ role: "assistant", content: "served" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("one worker snapshot lets Flywheel move a request to the next listed provider at a usage limit", async () => {
  const bytes = JSON.stringify({ profile: "benchmark", modelAccess: [], credentials: { omp_pass: account("omp"), opencode_go: account("go") } });
  expect(validateGuidanceSnapshot(bytes, LISTED).map(Redacted.value)).toEqual(["synthetic-omp", "synthetic-go"]);
  const providers = testProviderRegistry();
  const { connection } = await captureHeadlessSnapshotConnection(
    decodeHeadlessAuthSnapshot(bytes, providers.selection.definitions), authDir(DIRECTORIES.userDataRoot, "benchmark"), providers.selection.definitions,
  );
  const eligibility = testEligibility({
    candidateOfferings: (candidate: AccessProviderCandidate) => [{
      candidate, wireModelId: candidate.providerId === "omp_pass" ? "deepseek/deepseek-v4.1-flash" : "deepseek-v4.1-flash",
      dataUse: "standard" as const, transport: "chat-completions" as const, catalogMetadata: null,
      resolvedModelMetadata: modelInfo("openai", MODEL, "test", 1, 4, "2026-12-14"),
    }],
  });
  const requests: { host: string; key: string | null }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch(async (input, init) => {
    const { host } = new URL(input instanceof Request ? input.url : input);
    requests.push({ host, key: new Headers(init?.headers).get("authorization") });
    return host === "opencode.ai"
      ? Response.json({ type: "error", error: { type: "GoUsageLimitError", message: "5-hour usage limit reached" } }, { status: 429, headers: { "retry-after": "10800" } })
      : completion();
  });
  try {
    const client = await createAdmittedClient(
      providers.selection.plan(MODEL, connection, eligibility),
      createModelsClient(modelsSnapshotFile(DIRECTORIES.userDataRoot)),
      connection,
      { notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(), projectRoot: DIRECTORIES.projectRoot, stateDir: DIRECTORIES.stateDir, providers, eligibility, allowTrainingRoutes: false, requestAdmission: async () => Object.freeze({ spendSources: () => undefined, subscriptionSpendAuthorizationFor: () => undefined }), availability: { forCandidates: () => fakeAvailability({}).availability } },
    );
    const events = await requestEvents(client, {
      messages: [{ kind: "user", content: "hi" }], tools: [], systemPrompt: stableSystemPrompt(""), providerSessionKey: "session", cacheRetention: "none",
    });
    expect(events.flatMap(event => event.kind === "text_delta" ? [event.text] : []).join("")).toBe("served");
  } finally {
    globalThis.fetch = original;
  }
  // Flywheel's provider rank decides the order, not the order of the setting.
  expect(requests).toEqual([
    { host: "opencode.ai", key: "Bearer synthetic-go" },
    { host: "cloud.stencil.so", key: "Bearer synthetic-omp" },
  ]);
});

function evidence(root: readonly string[], child: readonly string[] = []): HeadlessBenchmarkExecution["evidence"] {
  const entry = (providerId: string) => ({
    attemptId: crypto.randomUUID(), occurredAt: "2026-12-25T00:00:00.000Z", profileId: "benchmark",
    attribution: { kind: "candidate" as const, providerId, instanceId: "account" }, spendMode: "included" as const,
    credentialLineage: crypto.randomUUID(), model: MODEL, classification: "subscription_equivalent" as const, coverage: "unmeasured" as const,
  });
  const refused = {
    requestId: "refused", identity: { providerSessionKey: "session" }, turn: 1, dispatchState: "dispatched" as const, completionState: "terminal" as const,
    purpose: "normal" as const, accessProvider: "opencode_go", outcome: "stream_error" as const, measurement: "unavailable" as const,
  };
  return { kind: "observed", requestCount: 1, parentRequestCount: 1, childSessionCount: 1, value: {
    version: 2, projectRoot: "/app", rootSessionId: "root", descendantDiscovery: "current-metadata", metadataGaps: [],
    accounting: { usage: "available", price: "estimate", providerInvoicedCost: "unavailable" },
    sessions: [
      { sessionId: "root", kind: "chat", requests: [refused], usageEntries: root.map(entry) },
      { sessionId: "child", parentSessionId: "root", kind: "subagent", requests: [], usageEntries: child.map(entry) },
    ],
  } };
}

test("counts the requests that each provider served in the session tree, without the refused ones", () => {
  expect(requestsByProvider(evidence(["omp_pass", "omp_pass"], ["opencode_go"]))).toEqual({ omp_pass: 2, opencode_go: 1 });
  expect(requestsByProvider(evidence(["omp_pass"]))).toEqual({ omp_pass: 1 });
  expect(requestsByProvider({ kind: "unavailable", reason: "no evidence" })).toBeNull();
});

test("only a listed provider may serve the root chat", () => {
  expect(servedByUnlistedProvider(evidence(["omp_pass", "opencode_go"]), LISTED)).toBe(false);
  expect(servedByUnlistedProvider(evidence(["omp_pass", "opencode_go"]), "opencode_go")).toBe(true);
  expect(listedProviders("opencode_go")).toEqual(["opencode_go"]);
});
