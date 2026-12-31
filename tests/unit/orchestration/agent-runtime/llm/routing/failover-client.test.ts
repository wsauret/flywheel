import { Redacted } from "effect";
import { captureProviderConnection } from "../../../../../../src/infra/providers/auth/auth-context.js";
import { createClient, providerAdapter, type AccessProviderBuild } from "../../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { testAuthContext } from "../../../../../helpers/auth-context.js";
import { projectFolders } from "../../../../../helpers/directories.js";
import { fakeModelsClient, modelInfo } from "../../../../../helpers/model-tier-fixtures.js";
import { testEligibility, testProviderRegistry, testProviderSessionLifetime } from "../../../../../helpers/provider-authority.js";
import { describe, expect, test } from "bun:test";
import type { AccessProviderCandidate, AccessProviderId, ServedRequest } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { AllCandidatesExhaustedError, ContentRefusedError, QuotaExhaustedError, LlmStreamError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { classifyProviderFailure, isFailoverFailure, normalizeProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { candidateReadiness } from "../../../../../../src/orchestration/agent-runtime/llm/routing/failover-client.js";
import {
  type AvailabilityScript,
  chain,
  preparedRequest,
  requestEvents,
  executeStream,
  failoverFailure,
  fakeAvailability,
  fakeClient,
  heldClock,
  run,
  runAdmitted,
  SAFE_RECHECK_MS,
  streamOptions,
  textDelta,
  textStream,
  throwingStream,
  singletonCandidate,
  subscriptionCandidate,
} from "../_provider-chain-harness.js";
import type { AdmittedModelRequestExecution } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";

describe("automatic provider chain resolution", () => {
  test("runs the admitted immutable candidates in exact order", async () => {
    const visits: AccessProviderId[] = [];
    const client = chain({ availability: fakeAvailability({}).availability });
    expect(await runAdmitted(client, visits, ["chatgpt"])).toBe("openai_api");
    // A failed candidate spends its in-place retries before the next one runs.
    expect(visits).toEqual(["chatgpt", "chatgpt", "chatgpt", "chatgpt", "openai_api"]);
  });

  test("tries an opted-in free route before its paid sibling without spending the account", async () => {
    const openrouter = singletonCandidate("openrouter");
    const wires: string[] = [];
    const client = chain({
      candidateAttributions: [
        { candidate: openrouter, wireModelId: "vendor/model:free", dataUse: "standard", routeKind: "free" },
        { candidate: openrouter, wireModelId: "vendor/model", dataUse: "standard" },
      ],
      build: async (provider, attribution) => {
        wires.push(attribution.wireModelId);
        return fakeClient(provider, attribution.routeKind === "free"
          ? throwingStream(new QuotaExhaustedError("free route capacity spent"))
          : textStream("paid"));
      },
      availability: fakeAvailability({}).availability,
    });

    expect(await requestEvents(client)).toEqual([textDelta("paid")]);
    expect(wires).toEqual(["vendor/model:free", "vendor/model"]);
  });
  test("an exhausted paid planning read builds no denied adapter", async () => {
    let builds = 0;
    const automaticCandidate = { kind: "subscription", providerId: "github_copilot", instanceId: "test-instance", spendMode: "automatic" } as const;
    const client = chain({
      candidates: [automaticCandidate],
      availability: fakeAvailability({}).availability,
      subscriptionSpendAuthorizationFor: () => undefined,
      build: async (provider) => {
        builds += 1;
        return fakeClient(provider, textStream(provider));
      },
    });

    await expect(client.plannedAttempt()).rejects.toBeInstanceOf(AllCandidatesExhaustedError);
    expect(builds).toBe(0);
  });

  test("keeps the admitted Copilot candidate first for a legacy model with reasoning options", async () => {
    const client = chain({
      model: "gpt-3.5-turbo",
      candidates: [subscriptionCandidate("github_copilot"), singletonCandidate("openai_api")],
      availability: fakeAvailability({}).availability,
      subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
    });

    expect(await requestEvents(client, {
      ...streamOptions,
      providerOptions: { openai: { reasoning_summary: "detailed" } },
    })).toEqual([textDelta("github_copilot")]);
  });

  test("an explicit service tier also routes past the subscription", async () => {
    const client = chain({ availability: fakeAvailability({}).availability });

    const events = await requestEvents(client, {
      ...streamOptions,
      providerOptions: { openai: { service_tier: "flex" } },
    });

    expect(events).toEqual([textDelta("openai_api")]);
  });

  test("an explicit service tier rejects when only the subscription is configured", async () => {
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt")],
      availability: fakeAvailability({}).availability,
    });

    const request = requestEvents(client, {
      ...streamOptions,
      providerOptions: { openai: { service_tier: "flex" } },
    });
    await expect(request).rejects.toBeInstanceOf(AllCandidatesExhaustedError);
    await expect(request).rejects.toThrow("OpenAI API only");
  });

  test.each<{ readonly name: string; readonly offers: readonly string[]; readonly expected: string[] }>([
    { name: "skips the standard API", offers: ["chatgpt", "openrouter"], expected: ["chatgpt", "openrouter"] },
    { name: "keeps all routes when each offers it", offers: ["chatgpt", "openai_api", "openrouter"], expected: ["chatgpt", "openai_api", "openrouter"] },
    { name: "keeps all routes without an offer", offers: [], expected: ["chatgpt", "openai_api", "openrouter"] },
    { name: "waits on spent Fast routes", offers: ["chatgpt"], expected: ["chatgpt"] },
  ])("Fast $name and the same client restores standard routing", async ({ offers, expected }) => {
    const registry = testProviderRegistry();
    const auth = testAuthContext({ apiKeys: { openai_api: "test-key", openrouter: "test-key" } });
    const connection = captureProviderConnection({
      auth, authDir: "/scratch/auth", profileId: "default",
      subscriptionCredentials: new Map([["chatgpt", [{ instanceId: "a", credential: {
        type: "oauth", access: Redacted.make("test"), refresh: Redacted.make("test"), expires: 1,
      } }]]]),
    });
    const visits: string[] = [];
    const admissions: string[][] = [];
    let allSpent = false;
    const factories = new Map([...registry.factories.keys()].map((id) => [id, async (build: AccessProviderBuild) => {
      const adapter = fakeClient(id, async function* () {
        visits.push(id);
        yield* (id === "openrouter" && !allSpent ? textStream(id) : throwingStream(new QuotaExhaustedError("Quota spent.")))();
      });
      return providerAdapter(build, () => adapter, async () => adapter, (client) => client);
    }]));
    const client = await createClient("gpt-5.5", fakeModelsClient, auth, {
      ...projectFolders("/scratch"), connection, profileId: "default", authDir: connection.authDir,
      providers: { ...registry, factories }, notify: () => {}, providerSessionLifetime: testProviderSessionLifetime(),
      availability: { forCandidates: () => fakeAvailability({}).availability },
      requestAdmission: async (candidates) => {
        admissions.push([...new Set(candidates.map(({ providerId }) => providerId))]);
        return { subscriptionSpendAuthorizationFor: () => undefined, subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }) };
      },
      allowTrainingRoutes: false,
      eligibility: testEligibility({ candidateOfferings: (candidate, model) => [{
        candidate, wireModelId: model, transport: "openai-responses", dataUse: "standard",
        resolvedModelMetadata: { ...modelInfo("openai", model, "gpt", 1, 2, "2026-01-01"), ...(offers.includes(candidate.providerId) ? { fast: {} } : {}) },
      }] }),
    });
    const all = ["chatgpt", "openai_api", "openrouter"];
    const waits = !expected.includes("openrouter");
    for (const fast of [false, true, false]) {
      visits.length = 0;
      const result = requestEvents(client, fast ? { ...streamOptions, speed: "fast" } : streamOptions);
      if (fast && waits) {
        await expect(result).rejects.toMatchObject({ recovery: { kind: "at" }, unserved: { reason: "spent", speed: "fast" } });
      } else expect(await result).toEqual([textDelta("openrouter")]);
      expect(visits).toEqual(fast ? expected : all);
      expect(admissions.at(-1)).toEqual(fast ? expected : all);
    }
    if (waits) {
      visits.length = 0;
      const refused = await client.admitRequest({
        speed: "fast",
        requestAdmission: async () => ({
          subscriptionSpendAuthorizationFor: () => undefined,
          subscriptionAllowanceFor: () => ({ allowance: "refused", detail: "No included use." }),
        }),
      });
      await expect(refused.plannedAttempt()).rejects.toMatchObject({ recovery: { kind: "at", hold: { kind: "recheck" } }, unserved: { speed: "fast" } });
      expect(visits).toEqual([]);
    }
    allSpent = true;
    // A wait names Fast only when Fast leaves out a route, because only then does turning it off open one.
    const spent = await requestEvents(client, { ...streamOptions, speed: "fast" }).then(() => undefined, (error: unknown) => error);
    if (!(spent instanceof AllCandidatesExhaustedError)) throw new TypeError("Expected every route to be spent");
    expect(spent.unserved?.speed).toBe(expected.length < all.length ? "fast" : undefined);
    expect((await client.plannedAttempt({ openai: { service_tier: "flex" } }, { speed: "fast", allowTrainingRoutes: false })).accessProvider).toBe("openai_api");
  });

  test("a filtered subscription candidate is never quota-checked and never probes", async () => {
    // ChatGPT sits at probe_due (suppression expired); a request with an
    // explicit tier must skip it before any quota read, so no probe lease is ever claimed.
    const availability = fakeAvailability({
      chatGpt: { exhaustedAtMs: Date.now() - SAFE_RECHECK_MS - 1, resetsAtMs: Date.now() - 1, hold: { kind: "usage_limit", stated: true } },
    });
    const client = chain({ availability: availability.availability });

    const events = await requestEvents(client, {
      ...streamOptions,
      providerOptions: { openai: { service_tier: "flex" } },
    });

    expect(events).toEqual([textDelta("openai_api")]);
    // One standing read for openai_api; none for the filtered chatgpt.
    expect(availability.reads).toBe(1);
    expect(availability.probeReleases).toEqual([]);
    expect(availability.livePublishes).toEqual([]);
  });

  test("failover after a direct-API quota failure re-applies the service tier filter", async () => {
    const built: AccessProviderId[] = [];
    const client = chain({
      candidates: [singletonCandidate("openai_api"), singletonCandidate("openrouter")],
      build: async (provider) => {
        built.push(provider);
        return provider === "openai_api"
          ? fakeClient(provider, throwingStream(new QuotaExhaustedError("You exceeded your current quota.")))
          : fakeClient(provider, textStream(provider));
      },
      availability: fakeAvailability({}).availability,
    });

    const request = requestEvents(client, {
      ...streamOptions,
      providerOptions: { openai: { service_tier: "flex" } },
    });
    const failure = await request.catch((error) => error);
    expect(failure).toBeInstanceOf(AllCandidatesExhaustedError);
    expect(built).toEqual(["openai_api"]);
  });

  test("a content refusal from the first candidate is terminal and never reaches the second candidate", async () => {
    const built: AccessProviderId[] = [];
    let attempts = 0;
    const refusal = new ContentRefusedError("anthropic", new Error("400 Could not process image"), { reason: "Could not process image", part: undefined });
    const client = chain({
      candidates: [singletonCandidate("anthropic_api"), singletonCandidate("openrouter")],
      build: async (provider) => {
        built.push(provider);
        return provider === "anthropic_api"
          ? fakeClient(provider, async function* () { attempts++; yield* throwingStream(refusal)(); })
          : fakeClient(provider, textStream("served"));
      },
      availability: fakeAvailability({}).availability,
    });

    const failure: unknown = await requestEvents(client).catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(AllCandidatesExhaustedError);
    const attemptFailure = normalizeProviderAttemptFailure(failure);
    expect(attemptFailure.failure._tag).toBe("InvalidRequestFailure");
    expect(attemptFailure.cause).toBe(refusal);
    expect(built).toEqual(["anthropic_api"]);
    expect(attempts).toBe(1);
  });

  test("names the exhausted provider without preparing or executing a request", async () => {
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt")],
      availability: fakeAvailability({
        chatGpt: { exhaustedAtMs: Date.now(), resetsAtMs: Date.now() + SAFE_RECHECK_MS, hold: { kind: "usage_limit", stated: false } },
      }).availability,
    });

    const request = (await client.admitRequest()).run({
      prepare: () => { throw new Error("unexpected preparation"); },
      execute: async () => { throw new Error("unexpected execution"); },
    });
    await expect(request).rejects.toBeInstanceOf(AllCandidatesExhaustedError);
    await expect(request).rejects.toThrow("ChatGPT");
  });

  test("prepares only the serving fallback with its account and catalog provenance", async () => {
    const prepared: Array<{ candidate: unknown; provenance: unknown }> = [];
    const client = chain({
      candidateAttributions: [
        { candidate: subscriptionCandidate("chatgpt", "account-a"), wireModelId: "gpt-5.5", dataUse: "standard", catalogProvenance: "live" },
        { candidate: singletonCandidate("openai_api"), wireModelId: "gpt-5.5", dataUse: "standard", catalogProvenance: "last-known-good" },
      ],
      availability: fakeAvailability({ chatGpt: { exhaustedAtMs: Date.now(), resetsAtMs: Date.now() + SAFE_RECHECK_MS, hold: { kind: "usage_limit", stated: false } } }).availability,
    });

    const events = await (await client.admitRequest()).run({
      prepare: (attempt) => {
        prepared.push({ candidate: attempt.accessProviderCandidate, provenance: attempt.catalogProvenance });
        return preparedRequest(attempt);
      },
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });

    expect(events).toEqual([textDelta("openai_api")]);
    expect(prepared).toEqual([{ candidate: singletonCandidate("openai_api"), provenance: "last-known-good" }]);
  });

  test("keeps concurrent request attribution captures isolated", async () => {
    let capture = 0;
    const prepared: unknown[] = [];
    const client = chain({
      candidateAttributions: () => {
        capture += 1;
        return [{ candidate: subscriptionCandidate("chatgpt", `account-${capture}`), wireModelId: "gpt-5.5", dataUse: "standard", catalogProvenance: capture === 1 ? "bundled" : "last-known-good" }];
      },
      availability: fakeAvailability({}).availability,
    });
    const request = async () => (await client.admitRequest()).run({
      prepare: preparedRequest,
      execute: async ({ attempt, client: adapter }) => {
        prepared.push({ candidate: attempt.accessProviderCandidate, provenance: attempt.catalogProvenance });
        await Promise.resolve();
        return executeStream(adapter, streamOptions);
      },
    });

    await Promise.all([request(), request()]);

    expect(prepared).toEqual([
      { candidate: subscriptionCandidate("chatgpt", "account-1"), provenance: "bundled" },
      { candidate: subscriptionCandidate("chatgpt", "account-2"), provenance: "last-known-good" },
    ]);
  });

});

describe("candidate readiness, which the request walk and the model picker share", () => {
  const apiKey = singletonCandidate("openai_api");
  const readiness = (fake: ReturnType<typeof fakeAvailability>, conditions: Parameters<typeof candidateReadiness>[1]["conditions"] = []) =>
    candidateReadiness(apiKey, { availability: fake.availability, family: "openai", conditions });

  test("an outage mark only ranks the candidate last, and an auth storage condition refuses it", () => {
    const outage = fakeAvailability({});
    outage.availability.markUnreachable("openai_api");
    expect(readiness(outage)).toMatchObject({ kind: "troubled", state: { reason: "unavailable" } });
    expect(readiness(fakeAvailability({}), [{ kind: "malformed", scope: "provider", providerId: "openai_api", authDirectory: "/scratch/auth", revision: "1" }]))
      .toMatchObject({ kind: "refused", state: { reason: "ineligible", detail: "authentication storage needs attention." } });
  });

  test("a live candidate becomes quota-refused, due for recheck, then pending while the lease is held", () => {
    const fake = fakeAvailability({});
    expect(readiness(fake)).toEqual({ kind: "ready", quotaProbeDue: false, serviceProbeDue: false });
    fake.availability.markQuotaExhausted(apiKey, Date.now() + 1_000);
    expect(readiness(fake)).toMatchObject({ kind: "refused", state: { reason: "quota" } });
    fake.advance(2_000);
    expect(readiness(fake)).toEqual({ kind: "ready", quotaProbeDue: true, serviceProbeDue: false });
    fake.availability.claimQuotaProbe(apiKey);
    expect(readiness(fake)).toMatchObject({ kind: "pending" });
  });
});

describe("availability between requests", () => {
  test("refuses a refreshed retry that is no longer affordable without dispatching stale input", async () => {
    let revision = 0;
    let executes = 0;
    const seen: string[] = [];
    const client = chain({
      candidates: [singletonCandidate("openai_api")],
      availability: fakeAvailability({}).availability,
      requestAdmission: { subscriptionSpendAuthorizationFor: () => undefined },
      affordability: new Map([["openai_api", {
        evaluate: async ({ request }) => {
          seen.push(renderSystemPrompt(request.systemPrompt));
          return renderSystemPrompt(request.systemPrompt) === "revision:0"
            ? { kind: "eligible" as const }
            : { kind: "unaffordable" as const, detail: "changed input exceeds the balance" };
        },
      }]]),
    });
    const failure = classifyProviderFailure(new LlmStreamError("lost connection", "transient"));
    if (!isFailoverFailure(failure)) throw new Error("expected transient failure");
    await expect((await client.admitRequest()).run({
      prepare: (attempt) => ({ ...preparedRequest(attempt), systemPrompt: stableSystemPrompt(`revision:${revision}`) }),
      execute: async () => { executes += 1; revision += 1; return { kind: "provider_failure", failure }; },
    })).rejects.toThrow("changed input exceeds the balance");
    expect(seen).toEqual(["revision:0", "revision:1"]);
    expect(executes).toBe(1);
  });

  test("reads availability once per request and rebuilds the subscription adapter after recovery", async () => {
    const built: AccessProviderId[] = [];
    const script: AvailabilityScript = {};
    const resetsAtSeconds = Math.floor(Date.now() / 1000) + 3_600;
    const state = fakeAvailability(script);
    const client = chain({
      build: async (provider) => {
        built.push(provider);
        return fakeClient(provider, textStream(provider));
      },
      availability: state.availability,
    });

    expect(await run(client)).toEqual([textDelta("chatgpt")]);
    expect(state.projectionReads).toBe(1);
    script.chatGpt = { exhaustedAtMs: Date.now(), resetsAtMs: resetsAtSeconds * 1000, hold: { kind: "usage_limit", stated: true } };

    expect(await run(client)).toEqual([textDelta("openai_api")]);
    expect(state.projectionReads).toBe(2);
    expect(built).toEqual(["chatgpt", "openai_api"]);

    script.chatGpt = undefined;
    expect(await run(client)).toEqual([textDelta("chatgpt")]);
    expect(state.projectionReads).toBe(3);
    expect(built).toEqual(["chatgpt", "openai_api", "chatgpt"]);
  });
});

describe("request selection linearization", () => {
  test("a Copilot terminal quota advances once to each fallback candidate", async () => {
    const availability = fakeAvailability({});
    const builds: string[] = [];
    const client = chain({
      candidates: [subscriptionCandidate("github_copilot"), singletonCandidate("openai_api")],
      subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
      build: async (provider) => {
        const copilot = availability.availability.quotaExhaustion(subscriptionCandidate("github_copilot"));
        builds.push(`${provider}:${copilot ? "suppressed" : "live"}`);
        return fakeClient(provider, throwingStream(new QuotaExhaustedError("Copilot is out of premium interactions.")));
      },
      availability: availability.availability,
    });

    const failure = await requestEvents(client).catch((error) => error);

    expect(failure).toBeInstanceOf(AllCandidatesExhaustedError);
    expect(builds).toEqual(["github_copilot:live", "openai_api:suppressed"]);
    expect(availability.projectionReads).toBe(3);
  });
});

describe("request-scoped canonical provider order", () => {
  test("planning without request evidence does not evaluate request affordability or connect", async () => {
    const base = fakeAvailability({}).availability;
    let stages = 0;
    let connections = 0;
    let evaluations = 0;
    const client = chain({
      candidates: [singletonCandidate("openrouter")],
      availability: base,
      affordability: new Map([["openrouter", {
        evaluate: async () => { evaluations += 1; return { kind: "unaffordable", detail: "request exceeds the available balance" }; },
      }]]),
      requestAdmission: {
        subscriptionSpendAuthorizationFor: () => undefined,
      },
      build: async (provider) => {
        stages += 1;
        const attempt = fakeClient(provider, textStream(provider));
        return { attempt, connect: async () => { connections += 1; return attempt; } };
      },
    });

    expect((await client.plannedAttempt()).accessProvider).toBe("openrouter");
    expect(evaluations).toBe(0);
    expect(stages).toBe(1);
    expect(connections).toBe(0);
  });

  test("planning and serving preserve the admitted order within and across spend classes", async () => {
    const built: string[] = [];
    const state = fakeAvailability({});
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), subscriptionCandidate("github_copilot"), singletonCandidate("openai_api")],
      build: async (provider) => { built.push(provider); return fakeClient(provider, textStream(provider)); },
      availability: state.availability,
      subscriptionAllowanceFor: () => ({ freshness: "fresh", allowance: "finite" }),
    });

    expect(client.model).toBe("gpt-5.5");
    expect(client.modelFamily).toBe("openai");
    expect(built).toEqual([]);
    expect(state.reads).toBe(0);
    expect(state.projectionReads).toBe(0);
    const request = await client.admitRequest();
    expect(Object.isFrozen(request.candidateAttributions)).toBe(true);
    expect(request.candidateAttributions.map(({ candidate }) => candidate.spendMode)).toEqual(["included", "included", "direct_api"]);
    expect((await request.plannedAttempt()).accessProvider).toBe("chatgpt");
    built.length = 0;

    const events = await request.run({ prepare: preparedRequest, execute: ({ client: adapter }) => executeStream(adapter, streamOptions) });
    expect(events).toEqual([textDelta("chatgpt")]);
    expect(built).toEqual(["chatgpt"]);
  });
});
import { renderSystemPrompt, stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { accessProviderAccountKey } from "../../../../../../src/infra/providers/auth/provider-account.js";

describe("the order of one provider's accounts", () => {
  const claude = (instanceId: string, spendMode: "included" | "automatic" = "included"): AccessProviderCandidate => ({ kind: "subscription", providerId: "claude_agent_sdk", instanceId, spendMode });
  const login = ({ candidate }: { readonly candidate: AccessProviderCandidate }) => [candidate.kind === "subscription" ? candidate.instanceId : candidate.providerId, candidate.spendMode];
  const ordered = async (candidates: readonly AccessProviderCandidate[], resets: ReadonlyMap<string, number>, preferred?: AccessProviderCandidate) => {
    const client = chain({
      candidates,
      requestAdmission: { subscriptionSpendAuthorizationFor: () => undefined, expiringResetFor: (candidate) => candidate.kind === "subscription" ? resets.get(candidate.instanceId) : undefined },
      ...(preferred === undefined ? {} : { preferredAccount: () => accessProviderAccountKey(preferred) }),
      availability: fakeAvailability({}).availability,
    });
    return (await client.admitRequest()).candidateAttributions.map(login);
  };

  test("included use tries the account whose expiring window resets soonest first, and accounts with no known reset last", async () => {
    expect(await ordered([claude("a"), claude("b"), claude("c"), claude("d"), subscriptionCandidate("chatgpt", "e")], new Map([["b", 3_000], ["c", 1_000], ["e", 500]])))
      .toEqual([["c", "included"], ["b", "included"], ["a", "included"], ["d", "included"], ["e", "included"]]);
  });

  test("paid use keeps its account order", async () => {
    expect(await ordered([claude("a", "automatic"), claude("b", "automatic")], new Map([["a", 3_000], ["b", 1_000]])))
      .toEqual([["a", "automatic"], ["b", "automatic"]]);
  });

  test("the tree's login breaks a tie and never passes a sooner reset", async () => {
    const candidates = [claude("a"), claude("b"), claude("c"), claude("d"), claude("e")];
    const resets = new Map([["a", 1_000], ["b", 2_000], ["c", 2_000]]);
    expect(await ordered(candidates, resets, claude("c"))).toEqual([["a", "included"], ["c", "included"], ["b", "included"], ["d", "included"], ["e", "included"]]);
    expect(await ordered(candidates, resets, claude("e"))).toEqual([["a", "included"], ["b", "included"], ["c", "included"], ["e", "included"], ["d", "included"]]);
  });
});

describe("the login of the chat tree's shared host", () => {
  const loginA = subscriptionCandidate("claude_agent_sdk", "login-a");
  const loginB = subscriptionCandidate("claude_agent_sdk", "login-b");

  test("goes first while it can serve, and the request leaves it only when it cannot", async () => {
    let dropped = false;
    // The logins that the tree's hosts named, from the oldest.
    const hostLogins: string[] = [];
    const client = chain({
      candidates: [loginA, loginB],
      preferredAccount: () => hostLogins.at(-1),
      build: async (provider, { candidate }) => {
        const login = candidate.kind === "subscription" ? candidate.instanceId : provider;
        // A bare stream error advances the walk and marks nothing, so the other login of the same provider still serves.
        return fakeClient(provider, login === "login-b" && dropped ? throwingStream(new LlmStreamError("login-b dropped", "transient")) : textStream(login));
      },
      availability: fakeAvailability({}).availability,
    });

    expect(await requestEvents(client)).toEqual([textDelta("login-a")]);
    hostLogins.push(accessProviderAccountKey(loginB));
    expect(await requestEvents(client)).toEqual([textDelta("login-b")]);
    dropped = true;
    expect(await requestEvents(client)).toEqual([textDelta("login-a")]);
  });

  test("pins the login and never its spend mode, so included use stays ahead of paid use", async () => {
    const paid = (instanceId: string): AccessProviderCandidate => ({ kind: "subscription", providerId: "claude_agent_sdk", instanceId, spendMode: "automatic" });
    const client = chain({
      candidates: [loginA, loginB, paid("login-a"), paid("login-b")],
      // A host that opened on paid use names its login, not its spend mode.
      preferredAccount: () => accessProviderAccountKey(paid("login-b")),
      availability: fakeAvailability({}).availability,
    });

    const request = await client.admitRequest();
    expect(request.candidateAttributions.map(({ candidate }) => [candidate.kind === "subscription" ? candidate.instanceId : "", candidate.spendMode]))
      .toEqual([["login-b", "included"], ["login-a", "included"], ["login-b", "automatic"], ["login-a", "automatic"]]);
  });
});

/** Who pays is the person's concern, so the walk reports the route that served (PI-MODEL-114). */
describe("the report of the route that served", () => {
  const RESET = Date.now() + 60 * 60_000;
  const paidMode = (candidate: AccessProviderCandidate): AccessProviderCandidate => candidate.kind === "subscription" ? { ...candidate, spendMode: "prepaid" } : candidate;
  const report = async (client: ReturnType<typeof chain>, execute?: (provider: AccessProviderId) => AdmittedModelRequestExecution<string>) => {
    const reports: ServedRequest[] = [];
    const settled = (await client.admitRequest()).run<string>({
      prepare: preparedRequest,
      execute: async ({ attempt }) => execute?.(attempt.accessProvider) ?? { kind: "success", value: attempt.accessProvider },
      onServed: (served) => { reports.push(served); },
    });
    return { reports, answer: await settled.catch((error: unknown) => error) };
  };

  test("names the serving route and each passed candidate with its reason and stated reset", async () => {
    const before = Date.now();
    const subscription = subscriptionCandidate("chatgpt");
    const { reports } = await report(chain({
      candidates: [subscription, paidMode(subscription), singletonCandidate("openai_api")],
      availability: fakeAvailability({ chatGpt: { exhaustedAtMs: before, resetsAtMs: RESET, hold: { kind: "usage_limit", stated: true } } }).availability,
    }));
    expect(reports).toEqual([{
      model: "gpt-5.5",
      attribution: expect.objectContaining({ candidate: singletonCandidate("openai_api") }),
      passed: [{ candidate: subscription, reason: "spent", untilMs: RESET }, { candidate: paidMode(subscription), reason: "unavailable" }],
      chosenAtMs: expect.any(Number),
    }]);
    expect(reports[0]!.chosenAtMs).toBeGreaterThanOrEqual(before);
    expect(reports[0]!.chosenAtMs).toBeLessThanOrEqual(Date.now());
  });

  test("names a candidate that failed inside the request, one behind the others, and one that another request rechecks", async () => {
    const rejected = failoverFailure(Object.assign(new Error("insufficient_quota"), { status: 402 }));
    const failed = await report(chain({ availability: fakeAvailability({}).availability }), (provider) => provider === "chatgpt" ? { kind: "provider_failure", failure: rejected } : { kind: "success", value: provider });
    expect(failed.reports.map(({ passed }) => passed)).toEqual([[{ candidate: subscriptionCandidate("chatgpt"), reason: "spent" }]]);

    const throttled = fakeAvailability({});
    throttled.availability.markRateLimited(subscriptionCandidate("chatgpt"), RESET);
    const limited = await report(chain({ availability: throttled.availability }));
    expect(limited.reports.map(({ passed }) => passed)).toEqual([[{ candidate: subscriptionCandidate("chatgpt"), reason: "rate_limited", untilMs: RESET }]]);

    const rechecked = fakeAvailability({ chatGpt: { exhaustedAtMs: 0, resetsAtMs: 1, hold: { kind: "usage_limit", stated: true } } });
    rechecked.availability.claimQuotaProbe(subscriptionCandidate("chatgpt"));
    using clock = heldClock();
    const pending = await report(chain({ availability: { ...rechecked.availability, waitForChange: async ({ untilMs }) => { clock.advanceTo(untilMs); } } }));
    expect(pending.reports.map(({ passed }) => passed)).toEqual([[{ candidate: subscriptionCandidate("chatgpt"), reason: "unavailable" }]]);
  });

  test("reports the subscription account that served, by its label, and nothing passed", async () => {
    const { reports } = await report(chain({ availability: fakeAvailability({}).availability, accountLabel: (candidate) => candidate.kind === "subscription" ? "person@example.com" : undefined }));
    expect(reports).toEqual([{ model: "gpt-5.5", attribution: expect.objectContaining({ candidate: subscriptionCandidate("chatgpt") }), accountLabel: "person@example.com", passed: [], chosenAtMs: expect.any(Number) }]);
  });

  test("stays silent for a request that no route served, a preparation, and a plan", async () => {
    const refused = await report(chain({ availability: fakeAvailability({}).availability }), () => ({ kind: "provider_failure", failure: failoverFailure(Object.assign(new Error("insufficient_quota"), { status: 402 })) }));
    expect(refused.answer).toBeInstanceOf(AllCandidatesExhaustedError);
    expect(refused.reports).toEqual([]);

    const reports: ServedRequest[] = [];
    const request = { prepare: preparedRequest, onServed: (served: ServedRequest) => { reports.push(served); } };
    const client = chain({ availability: fakeAvailability({}).availability });
    const admitted = await client.admitRequest();
    await admitted.prepare(request);
    await admitted.plannedAttempt();
    await client.plannedAttempt();
    expect(reports).toEqual([]);
  });
});
