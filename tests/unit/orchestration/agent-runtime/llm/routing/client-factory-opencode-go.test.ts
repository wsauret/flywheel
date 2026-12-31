/**
 * OpenCode Go endpoint dispatch in the client factory: each curated model
 * builds the adapter for its verified wire, and the Anthropic wire uses the
 * plan base without the /v1 segment (the Anthropic SDK appends /v1/messages).
 * Requests are captured at a stubbed global fetch; no network I/O occurs.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import type { OwnedSecretResult } from "../../../../../../src/infra/owned-command.js";
import { createKeyResolver, type CredentialCommandRunner } from "../../../../../../src/infra/providers/auth/resolve-key.js";
import { captureProviderConnection, deferredApiKey } from "../../../../../../src/infra/providers/auth/auth-context.js";
import type { AuthContext, RuntimeCredential } from "../../../../../../src/infra/providers/auth/auth-context.js";
import { createModelsClient } from "../../../../../../src/infra/providers/llm/models/models.js";
import { authDir, modelsSnapshotFile } from "../../../../../../src/infra/platform/files/paths.js";
import { createAdmittedClient } from "../../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { testDirectories, projectFolders } from "../../../../../helpers/directories.js";
import { testCapabilityModules, testEligibility, testProviderSessionLifetime } from "../../../../../helpers/provider-authority.js";
import { fakeAvailability, requestEvents } from "../_provider-chain-harness.js";

import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js";
import { authProviders } from "../../../../../helpers/auth-context.js";
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js";

const EXPECTED_BASE = "https://opencode.ai/zen/go/v1";
const DIRECTORIES = testDirectories("/scratch");
const CREDENTIALS = authDir(DIRECTORIES.userDataRoot, "default");

const AUTH: AuthContext = {
  providers: authProviders(),
  credentialLineages: {}, droppedCredentials: [],
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Builds the admitted OpenCode Go client for `model`, drives one request
 *  into a stubbed fetch that rejects with 400, and returns the URLs hit. */
async function capturedRequests(model: string, credential: RuntimeCredential = { type: "api_key", key: Redacted.make("go-test-key") }): Promise<{ readonly requests: Array<{ url: string; headers: Headers }>; readonly failure: unknown }> {
  const requests: Array<{ url: string; headers: Headers }> = [];
  let failure: unknown;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    requests.push({ url, headers });
    return new Response('{"error":{"message":"stub"}}', { status: 400, headers: { "content-type": "application/json" } });
  }, { preconnect: realFetch.preconnect });

  const connection = captureProviderConnection({
    profileId: "default",
    authDir: CREDENTIALS,
    auth: AUTH,
    subscriptionCredentials: new Map([["opencode_go", [{ instanceId: "go-a", credential }]]]),
  });
  const providers = accessProviderRegistry(testCapabilityModules());
  const transport = model === "qwen3.7-max"
    ? "anthropic-messages" as const
    : model === "grok-4.5"
      ? "openai-responses" as const
      : "chat-completions" as const;
  const eligibility = testEligibility({
    candidateOfferings: (candidate: import("../../../../../../src/infra/providers/llm/access/access-provider.js").AccessProviderCandidate) => [{
      candidate,
      wireModelId: model,
      dataUse: "standard" as const,
      transport,
      catalogMetadata: {
        transport: {
          npm: transport === "anthropic-messages"
            ? "@ai-sdk/anthropic"
            : transport === "openai-responses"
              ? "@ai-sdk/openai"
              : "@ai-sdk/openai-compatible",
        },
      },
      resolvedModelMetadata: modelInfo(transport === "anthropic-messages" ? "anthropic" : "openai", model, "test", 1, 4, "2026-01-01"),
    }],
  });
  const plan = providers.selection.plan(model, connection, eligibility);
  const { availability } = fakeAvailability({});
  const client = await createAdmittedClient(
    plan,
    createModelsClient(modelsSnapshotFile(DIRECTORIES.userDataRoot)),
    connection,
    { notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(), ...projectFolders(DIRECTORIES.projectRoot), providers, eligibility, allowTrainingRoutes: false, requestAdmission: async () => Object.freeze({ spendSources: () => undefined, subscriptionSpendAuthorizationFor: () => undefined }), availability: { forCandidates: () => availability } },
  );
  try {
    await requestEvents(client, {
      messages: [{ kind: "user", content: "hi" }],
      tools: [],
      systemPrompt: stableSystemPrompt(""),
      providerSessionKey: "provider-session-stable",
      cacheRetention: "none",
    });
  } catch (error) {
    // The stubbed 400 is the expected terminal outcome of a request that was sent.
    failure = error;
  }
  return { requests, failure };
}

describe("OpenCode Go client factory endpoint dispatch", () => {
  test("a qwen id requests the Anthropic messages wire under /zen/go", async () => {
    await expectRequest("qwen3.7-max", "messages");
  });

  test("a Responses id requests /zen/go/v1/responses", async () => {
    await expectRequest("grok-4.5", "responses");
  });

  test("a chat-completions id requests /zen/go/v1/chat/completions", async () => {
    await expectRequest("glm-5.2", "chat/completions");
  });

  test("a key that names a variable is sent as its value once the login shell gives it", async () => {
    const shell = Promise.withResolvers<OwnedSecretResult>();
    const sent = capturedRequests("glm-5.2", storedKey("$CORP_KEY", () => shell.promise));
    shell.resolve({ tag: "captured", value: Redacted.make("made-up-value") });
    const { requests } = await sent;
    expect(requests.length).toBeGreaterThan(0);
    for (const { headers } of requests) expect(headers.get("authorization")).toBe(["Bearer", "made-up-value"].join(" "));
  });

  test.each([
    ["a variable that is not set", "$CORP_KEY", { exitCode: 1, timedOut: false }, "$CORP_KEY is not set"],
    ["a key command that fails", "!print-private-key", { exitCode: 7, timedOut: false }, "The command that gives this API key failed with exit code 7."],
    ["a key command that hangs", "!print-private-key", { exitCode: null, timedOut: true }, "The command that gives this API key did not finish in 10 seconds."],
  ])("a request on %s is refused by its cause and sends nothing", async (_name, stored, failed, cause) => {
    const { requests, failure } = await capturedRequests("glm-5.2", storedKey(stored, async () => ({ tag: "failed", failure: failed })));
    expect(requests).toEqual([]);
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toContain(cause);
    expect(message).not.toContain("print-private-key");
  });
});

/** The credential that a snapshot holds for a stored key that names where the key is. */
function storedKey(stored: string, run: CredentialCommandRunner) {
  return deferredApiKey(stored, undefined, createKeyResolver(run, { environment: {}, platform: "darwin" }));
}

/** The request carries Flywheel's user agent and every OpenCode Go identity header for its provider session. */
async function expectRequest(model: string, endpoint: string): Promise<void> {
  const { requests } = await capturedRequests(model);
  const url = `${EXPECTED_BASE}/${endpoint}`;
  expect(requests.map((request) => request.url)).toContain(url);
  const { headers } = requests.find((request) => request.url === url)!;
  expect(headers.get("user-agent")).toMatch(/^flywheel\/\d+\.\d+\.\d+ \([^ ;]+; [^ ;]+\)$/);
  expect(headers.get("x-opencode-client")).toBe("flywheel");
  expect(headers.get("x-opencode-session")).toBe("provider-session-stable");
}
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
