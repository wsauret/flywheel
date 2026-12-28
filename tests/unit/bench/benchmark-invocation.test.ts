import { describe, expect, it } from "bun:test";
import type { UsageEntry } from "../../../src/infra/providers/llm/usage/usage-entry.js";
import type { Agent, AgentFactory, AgentOptions, AgentRunResult, OmitAgentOptions, HostToolSurfaces } from "../../../src/orchestration/agent-runtime/types.js";
import { createBenchmarkAccounting } from "../../../src/orchestration/modules/development/benchmark/accounting/accounting.js";
import { invokeBenchmarkAgent } from "../../../src/orchestration/modules/development/benchmark/execution/invocation.js";
import { projectFolders } from "../../helpers/directories.js";

const BASE_USAGE: UsageEntry = {
  attemptId: "00000000-0000-4000-8000-000000000001",
  occurredAt: "2026-01-01T00:00:00.000Z",
  profileId: "profile",
  attribution: { kind: "candidate", providerId: "anthropic", instanceId: "account" },
  spendMode: "included",
  credentialLineage: "00000000-0000-4000-8000-000000000002",
  model: "claude",
  tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 1 },
  classification: "subscription_equivalent",
  price: { kind: "priced", estimatedUsd: 0.25, rateCard: {}, provenance: "test" },
  currency: "USD", coverage: "complete",
};

function options(onEvent: AgentOptions["onEvent"] = () => undefined): OmitAgentOptions<AgentOptions, "conversation" | "lifecycle" | "runtimeSurfaces"> {
  return {
    model: "model",
    purpose: { kind: "persona-benchmark" },
    executionCwd: "/project",
    ...projectFolders("/project"),
    userDataRoot: "/user-data",
    accountHome: "/home",
    onEvent,
  };
}

describe("benchmark usage accounting", () => {
  it("reports no usage until the first commit and counts only distinct attempts in the totals", () => {
    const accounting = createBenchmarkAccounting();
    expect(accounting.observe()).toEqual({
      estimatedUsd: { kind: "unavailable", reason: expect.any(String) },
      billedUsd: { kind: "unavailable", reason: expect.any(String) },
      tokens: { kind: "unavailable", reason: expect.any(String) },
      providers: { kind: "unavailable", reason: expect.any(String) },
      pricedEntryCount: 0,
      unpricedEntryCount: 0,
    });
    accounting.commit(BASE_USAGE);
    accounting.commit(BASE_USAGE);
    expect(() => accounting.commit({ ...BASE_USAGE, model: "different" })).toThrow("conflicts with its existing ledger entry");
    accounting.commit({
      ...BASE_USAGE,
      attemptId: "00000000-0000-4000-8000-000000000003",
      spendMode: "direct_api",
      classification: "real_spend",
      price: { kind: "priced", estimatedUsd: 0.5, rateCard: {}, provenance: "test" },
    });

    expect(accounting.observe()).toEqual({
      estimatedUsd: { kind: "observed", value: 0.75 },
      billedUsd: { kind: "observed", value: 0.5 },
      // Output includes reasoning (ARCH-PROVIDERS-076), so reasoning adds nothing to the total.
      tokens: { kind: "observed", value: 40 },
      providers: { kind: "observed", value: ["anthropic"] },
      pricedEntryCount: 2,
      unpricedEntryCount: 0,
    });
  });

  it("keeps billed spend observed when only included-value pricing is unavailable", () => {
    const accounting = createBenchmarkAccounting();
    accounting.commit({ ...BASE_USAGE, price: { kind: "unavailable", reason: "no rate card" } });
    const observed = accounting.observe();
    expect(observed.estimatedUsd.kind).toBe("unavailable");
    expect(observed.billedUsd).toEqual({ kind: "observed", value: 0 });
  });

  it("reports a lower bound and names the attempt when a served attempt reported no usage", () => {
    const accounting = createBenchmarkAccounting();
    const { tokens: _tokens, price: _price, currency: _currency, ...attempt } = BASE_USAGE;
    const unmeasured = "00000000-0000-4000-8000-000000000004";
    accounting.commit({ ...attempt, attemptId: unmeasured, coverage: "unmeasured" });
    accounting.commit(BASE_USAGE);

    const observed = accounting.observe();
    expect(observed.estimatedUsd).toEqual({ kind: "unavailable", reason: expect.stringContaining(unmeasured), atLeast: 0.25 });
    expect(observed.tokens).toEqual({ kind: "unavailable", reason: expect.stringContaining(unmeasured), atLeast: 20 });
    expect(observed.billedUsd).toEqual({ kind: "observed", value: 0 });
    expect([observed.pricedEntryCount, observed.unpricedEntryCount]).toEqual([1, 1]);
  });

  it("marks the totals of a report that ended early as lower bounds", () => {
    const accounting = createBenchmarkAccounting();
    accounting.commit({ ...BASE_USAGE, coverage: "partial", classification: "real_spend", spendMode: "direct_api" });

    const observed = accounting.observe();
    expect(observed.estimatedUsd).toMatchObject({ kind: "unavailable", atLeast: 0.25 });
    expect(observed.billedUsd).toMatchObject({ kind: "unavailable", atLeast: 0.25 });
    expect(observed.tokens).toMatchObject({ kind: "unavailable", atLeast: 20 });
  });
});

describe("benchmark Agent invocation", () => {
  it("uses a stateless one-shot host and forwards runtime tool surfaces unchanged", async () => {
    const surfaces: HostToolSurfaces = {};
    let received: AgentOptions | undefined;
    let sent: unknown;
    const createAgent: AgentFactory = (agentOptions) => {
      received = agentOptions;
      return {
        send: (message) => { sent = message; },
        abort: () => undefined,
        done: Promise.resolve({ servedRequests: 0, durationMs: 7, terminal: { kind: "completed" } }),
      };
    };

    const result = await invokeBenchmarkAgent({ createAgent, runtimeSurfaces: surfaces, agentOptions: options(), prompt: "hello" });

    expect(result).toEqual({ servedRequests: 0, durationMs: 7, terminal: { kind: "completed" } });
    expect(sent).toBe("hello");
    expect(received?.runtimeSurfaces).toBe(surfaces);
    expect(received?.conversation).toEqual({ kind: "stateless" });
    expect(received?.lifecycle).toEqual({ kind: "one-shot" });
  });

  it("requests deadline cancellation but waits for an abort-ignoring Agent to settle", async () => {
    const result = Promise.withResolvers<AgentRunResult>();
    const aborted = Promise.withResolvers<void>();
    let invocationSettled = false;
    const createAgent: AgentFactory = () => ({
      send: () => undefined,
      abort: () => aborted.resolve(),
      done: result.promise,
    } satisfies Agent);

    const invocation = invokeBenchmarkAgent({ createAgent, runtimeSurfaces: {}, agentOptions: options(), prompt: "hello", deadlineMs: 1 });
    void invocation.then(() => { invocationSettled = true; });
    await aborted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(invocationSettled).toBe(false);

    result.resolve({ servedRequests: 0, durationMs: 10, terminal: { kind: "aborted" } });
    expect(await invocation).toEqual({ servedRequests: 0, durationMs: 10, terminal: { kind: "aborted" } });
  });
});
