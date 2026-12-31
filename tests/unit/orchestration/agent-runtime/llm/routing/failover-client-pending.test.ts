import { describe, expect, test } from "bun:test";
import type { AccessProviderId, ServedRequest } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import type { ProviderAvailability, QuotaStanding, RecheckPending } from "../../../../../../src/orchestration/agent-runtime/llm/routing/provider-availability-types.js";
import type { RoutingDecisions } from "../../../../../../src/orchestration/agent-runtime/llm/routing/routing-decisions.js";
import { chain, executeStream, fakeAvailability, fakeClient, heldClock, preparedRequest, singletonCandidate, subscriptionCandidate, streamOptions, textDelta, textStream } from "../_provider-chain-harness.js";

type RecordedRouting = Parameters<RoutingDecisions["record"]>[0];

const pending = (revision = 1): RecheckPending => ({ kind: "recheck_pending", revision, untilMs: Date.now() + 30_000 });

function controlledAvailability(initial: Readonly<{ [provider: string]: QuotaStanding }>) {
  const base = fakeAvailability({}).availability;
  const standings = new Map<string, QuotaStanding>(Object.entries(initial));
  const waits: RecheckPending[] = [];
  let claims = 0;
  let releases = 0;
  const gate = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const availability: ProviderAvailability = {
    ...base,
    genericQuotaStanding: (candidate) => standings.get(candidate.providerId) ?? { kind: "live" },
    chatGptStanding: (candidate) => standings.get(candidate.providerId) ?? { kind: "live" },
    claimQuotaProbe: () => { claims += 1; return undefined; },
    releaseQuotaProbe: () => { releases += 1; },
    waitForChange: async (value, signal) => {
      waits.push(value);
      waiting.resolve();
      await Promise.race([
        gate.promise,
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      ]);
    },
  };
  return {
    availability,
    waits,
    waiting: waiting.promise,
    get claims() { return claims; },
    get releases() { return releases; },
    set(provider: AccessProviderId, standing: QuotaStanding) { standings.set(provider, standing); },
    releaseWait() { gate.resolve(); },
  };
}

describe("pending provider coordination", () => {
  test("a pending non-included recheck does not hold back a ready fallback, and the routing record still names it", async () => {
    const state = controlledAvailability({ chatgpt: pending() });
    const routed: RecordedRouting[] = [];
    let prepares = 0;
    const client = chain({
      candidates: [singletonCandidate("chatgpt"), singletonCandidate("openai_api")],
      availability: state.availability,
      routing: { record: (decision) => { routed.push(decision); } },
    });

    const events = await (await client.admitRequest()).run({
      prepare: (attempt) => { prepares += 1; return preparedRequest(attempt); },
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });

    expect(events).toEqual([textDelta("openai_api")]);
    expect(state.waits).toEqual([]);
    expect(prepares).toBe(1);
    expect(state.claims).toBe(0);
    expect(state.releases).toBe(0);
    expect(routed).toEqual([{
      kind: "served",
      model: "gpt-5.5",
      chosen: "openai_api",
      passed: [{ provider: "chatgpt", reason: "another request is checking whether it can serve again." }],
    }]);
  });

  test("a free or included fallback serves at once without waiting on a pending included recheck, and the routing record names it", async () => {
    for (const fallback of [subscriptionCandidate("anthropic"), singletonCandidate("openai_api")]) {
      const state = controlledAvailability({ chatgpt: pending() });
      const routed: RecordedRouting[] = [];
      const prepared: AccessProviderId[] = [];
      const free = fallback.providerId === "openai_api";
      const client = chain({
        candidates: [subscriptionCandidate("chatgpt"), fallback],
        ...(free ? {
          candidateAttributions: [
            { candidate: subscriptionCandidate("chatgpt"), wireModelId: "gpt-5.5", dataUse: "standard" as const },
            { candidate: fallback, wireModelId: "gpt-5.5", dataUse: "standard" as const, routeKind: "free" as const },
          ],
        } : {}),
        availability: state.availability,
        routing: { record: (decision) => { routed.push(decision); } },
      });

      const events = await (await client.admitRequest()).run({
        prepare: (attempt) => { prepared.push(attempt.accessProvider); return preparedRequest(attempt); },
        execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
      });

      expect(events).toEqual([textDelta(fallback.providerId)]);
      expect(state.waits).toEqual([]);
      expect(prepared).toEqual([fallback.providerId]);
      expect(routed).toEqual([{
        kind: "served",
        model: "gpt-5.5",
        chosen: fallback.providerId,
        passed: [{ provider: "chatgpt", reason: "another request is checking whether it can serve again." }],
      }]);
    }
  });

  test("before a paid route it waits for a pending included recheck and serves the included account when the recheck succeeds within the bound", async () => {
    const lease = pending();
    const state = controlledAvailability({ chatgpt: lease });
    const routed: RecordedRouting[] = [];
    const prepared: AccessProviderId[] = [];
    const built: AccessProviderId[] = [];
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), singletonCandidate("openai_api")],
      availability: state.availability,
      routing: { record: (decision) => { routed.push(decision); } },
      build: async (provider) => { built.push(provider); return fakeClient(provider, textStream(provider)); },
    });

    const before = Date.now();
    const running = (await client.admitRequest()).run({
      prepare: (attempt) => { prepared.push(attempt.accessProvider); return preparedRequest(attempt); },
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });
    await Promise.race([state.waiting, running.then(() => undefined)]);

    expect(state.waits).toHaveLength(1);
    expect(state.waits[0]!.untilMs).toBeGreaterThan(before);
    expect(state.waits[0]!.untilMs).toBeLessThan(lease.untilMs);
    expect(built).toEqual([]);
    expect(prepared).toEqual([]);

    state.set("chatgpt", { kind: "live" });
    state.releaseWait();

    expect(await running).toEqual([textDelta("chatgpt")]);
    expect(state.waits).toHaveLength(1);
    expect(built).toEqual(["chatgpt"]);
    expect(prepared).toEqual(["chatgpt"]);
    expect(routed).toEqual([{ kind: "served", model: "gpt-5.5", chosen: "chatgpt", passed: [] }]);
  });

  test("a change that leaves the recheck pending does not end the wait, and the paid route serves when the one bound passes", async () => {
    using clock = heldClock();
    const before = Date.now();
    const state = controlledAvailability({ chatgpt: pending() });
    const waits: number[] = [];
    const availability: ProviderAvailability = {
      ...state.availability,
      waitForChange: async ({ untilMs }) => { waits.push(untilMs); clock.advanceTo(waits.length === 1 ? before + 1_000 : untilMs); },
    };
    const routed: RecordedRouting[] = [];
    const reports: ServedRequest[] = [];
    const prepared: AccessProviderId[] = [];
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), singletonCandidate("openai_api")],
      availability,
      routing: { record: (decision) => { routed.push(decision); } },
    });

    const events = await (await client.admitRequest()).run({
      prepare: (attempt) => { prepared.push(attempt.accessProvider); return preparedRequest(attempt); },
      onServed: (served) => { reports.push(served); },
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });

    expect(events).toEqual([textDelta("openai_api")]);
    expect(waits).toEqual([before + 5_000, before + 5_000]);
    expect(prepared).toEqual(["openai_api"]);
    expect(routed).toEqual([{
      kind: "served",
      model: "gpt-5.5",
      chosen: "openai_api",
      passed: [{ provider: "chatgpt", reason: "another request is checking whether it can serve again." }],
    }]);
    expect(reports.map(({ passed }) => passed)).toEqual([[{ candidate: subscriptionCandidate("chatgpt"), reason: "unavailable" }]]);
  });

  test("aborting the wait before a paid route ends the wait without building, preparing, or dispatching the paid route", async () => {
    const state = controlledAvailability({ chatgpt: pending() });
    const routed: RecordedRouting[] = [];
    const abort = new AbortController();
    let prepares = 0;
    let builds = 0;
    const client = chain({
      candidates: [subscriptionCandidate("chatgpt"), singletonCandidate("openai_api")],
      availability: state.availability,
      routing: { record: (decision) => { routed.push(decision); } },
      build: async (provider) => { builds += 1; return fakeClient(provider, textStream(provider)); },
    });

    const running = (await client.admitRequest()).run({
      prepare: (attempt) => { prepares += 1; return preparedRequest(attempt); },
      signal: abort.signal,
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });
    await Promise.race([state.waiting, running.then(() => undefined, () => undefined)]);
    expect(state.waits).toHaveLength(1);
    abort.abort(new DOMException("stopped", "AbortError"));

    await expect(running).rejects.toHaveProperty("name", "AbortError");
    expect(prepares).toBe(0);
    expect(builds).toBe(0);
    expect(state.claims).toBe(0);
    expect(state.releases).toBe(0);
    expect(routed).toEqual([]);
  });

  test("planning predicts the pending candidate without waiting, serving waits before preparation", async () => {
    const state = controlledAvailability({ openai_api: pending(7) });
    let prepares = 0;
    let wires = 0;
    const client = chain({
      candidates: [singletonCandidate("openai_api")],
      availability: state.availability,
      build: async (provider) => fakeClient(provider, async function* () { wires += 1; yield textDelta(provider); }),
    });

    expect((await client.plannedAttempt()).accessProvider).toBe("openai_api");
    expect(state.waits).toEqual([]);
    expect(state.claims).toBe(0);
    expect(state.releases).toBe(0);

    const running = (await client.admitRequest()).run({
      prepare: (attempt) => { prepares += 1; return preparedRequest(attempt); },
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });
    await state.waiting;

    expect(state.waits).toHaveLength(1);
    expect(prepares).toBe(0);
    expect(wires).toBe(0);
    state.set("openai_api", { kind: "live" });
    state.releaseWait();

    expect(await running).toEqual([textDelta("openai_api")]);
    expect(prepares).toBe(1);
    expect(wires).toBe(1);
  });

  test("aborting a wait does not prepare, dispatch, claim, or release", async () => {
    const state = controlledAvailability({ openai_api: pending() });
    const abort = new AbortController();
    let prepares = 0;
    let builds = 0;
    const client = chain({
      candidates: [singletonCandidate("openai_api")],
      availability: state.availability,
      build: async (provider) => { builds += 1; return fakeClient(provider, textStream(provider)); },
    });
    const running = (await client.admitRequest()).run({
      prepare: (attempt) => { prepares += 1; return preparedRequest(attempt); },
      signal: abort.signal,
      execute: ({ client: adapter }) => executeStream(adapter, streamOptions),
    });
    await state.waiting;
    abort.abort(new DOMException("stopped", "AbortError"));

    await expect(running).rejects.toHaveProperty("name", "AbortError");
    expect(prepares).toBe(0);
    expect(builds).toBe(0);
    expect(state.claims).toBe(0);
    expect(state.releases).toBe(0);
  });

  test("a preparation waits on a pending recheck as a serve does, then connects the candidate whose recheck is due without claiming its lease or recording a routing choice", async () => {
    const state = controlledAvailability({ chatgpt: pending() });
    const routed: string[] = [];
    let wires = 0;
    const client = chain({
      candidates: [singletonCandidate("chatgpt")],
      availability: state.availability,
      routing: { record: (decision) => { routed.push(decision.kind); } },
      build: async (provider) => fakeClient(provider, async function* () { wires += 1; yield textDelta(provider); }),
    });
    const preparing = (await client.admitRequest()).prepare({ prepare: preparedRequest });
    await state.waiting;
    expect(state.waits).toHaveLength(1);

    state.set("chatgpt", { kind: "probe_due" });
    state.releaseWait();
    const candidate = await preparing;

    expect(candidate.attempt.accessProvider).toBe("chatgpt");
    expect(candidate.prepared.attempt).toBe(candidate.attempt);
    expect(state.claims).toBe(0);
    expect(state.releases).toBe(0);
    expect(routed).toEqual([]);
    expect(wires).toBe(0);
  });

  test("a preparation stopped while its candidate connects rejects instead of returning the connected candidate", async () => {
    const state = controlledAvailability({});
    const abort = new AbortController();
    const client = chain({
      candidates: [singletonCandidate("openai_api")],
      availability: state.availability,
      build: async (provider) => {
        const connected = fakeClient(provider, textStream(provider));
        return { attempt: connected, connect: async () => { abort.abort(new DOMException("stopped", "AbortError")); return connected; } };
      },
    });

    await expect((await client.admitRequest()).prepare({ prepare: preparedRequest, signal: abort.signal })).rejects.toHaveProperty("name", "AbortError");
  });

});
