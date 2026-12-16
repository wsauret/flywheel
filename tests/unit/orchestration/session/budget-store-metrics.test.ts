import { describe, it, expect, afterEach } from "bun:test";
import { cleanupTmpRoot, committedUsageEvent, contextEvent, makeSessionBudgetStore, makeTmpDir, newSessionId, readBudgetSummary, resultEvent } from "./_budget-store-fixtures";

afterEach(cleanupTmpRoot);

const zero = { tokens: 0, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 0, contextPromptTokens: 0 };

describe("SessionBudgetStore metrics", () => {
  it("reports cumulative cost, non-cache tokens and measured context from an empty budget", async () => {
    const baseDir = makeTmpDir();
    const sessionId = newSessionId();
    const budgetStore = makeSessionBudgetStore(baseDir, sessionId);
    expect(await budgetStore.metrics()).toEqual(zero);

    await budgetStore.recordRuntimeEvent(resultEvent(0.031, 1000, 500, 15_000, 2_000));
    expect((await budgetStore.metrics()).cost).toBeCloseTo(0.031, 10);
    expect(await budgetStore.getTokensUsed()).toBe(1500);

    await budgetStore.recordRuntimeEvent(resultEvent(0.04, 1200, 700));
    expect(await budgetStore.metrics()).toEqual({ ...zero, cost: 0.04, billedCost: 0.04, tokens: 1900 });
    expect(await budgetStore.getTokensUsed()).toBe(1900);
    expect((await readBudgetSummary(sessionId, baseDir)).outputTokens).toBe(700);

    await budgetStore.recordRuntimeEvent(contextEvent(90_000, 1_000_000));
    expect(await budgetStore.metrics()).toEqual({ ...zero, cost: 0.04, billedCost: 0.04, tokens: 1900, contextPercent: 9, contextPromptTokens: 90_000 });
    budgetStore.dispose();
  });

  it("preserves unavailable v5 prices while retaining known cost and tokens", async () => {
    const budgetStore = makeSessionBudgetStore(makeTmpDir(), newSessionId());
    await budgetStore.recordRuntimeEvent(committedUsageEvent({ attemptId: "00000000-0000-4000-8000-000000000010", classification: "real_spend", price: { kind: "priced", estimatedUsd: 0.4, rateCard: { inputPerMillionUsd: 1 }, provenance: "live" }, inputTokens: 20, outputTokens: 8 }));
    await budgetStore.recordRuntimeEvent(committedUsageEvent({ attemptId: "00000000-0000-4000-8000-000000000011", classification: "real_spend", price: { kind: "unavailable", reason: "missing-rate-card" }, inputTokens: 30, outputTokens: 9 }));
    await budgetStore.recordRuntimeEvent(committedUsageEvent({ attemptId: "00000000-0000-4000-8000-000000000012", classification: "subscription_equivalent", price: { kind: "unavailable", reason: "missing-rate-card" }, inputTokens: 40, outputTokens: 10 }));

    expect(await budgetStore.metrics()).toEqual({ ...zero, cost: 0.4, billedCost: 0.4, tokens: 117, priceUnavailable: true });
    budgetStore.dispose();
  });

  it("counts an entry from before the cache-write split and an entry with it at their recorded costs", async () => {
    const budgetStore = makeSessionBudgetStore(makeTmpDir(), newSessionId());
    const price = (estimatedUsd: number) => ({ kind: "priced" as const, estimatedUsd, rateCard: { "standard.cacheWrite": 5, "standard.cacheWrite1h": 8 }, provenance: "live" as const });
    await budgetStore.recordRuntimeEvent(committedUsageEvent({ attemptId: "00000000-0000-4000-8000-000000000013", classification: "real_spend", price: price(0.5), inputTokens: 20, outputTokens: 8 }));
    await budgetStore.recordRuntimeEvent(committedUsageEvent({ attemptId: "00000000-0000-4000-8000-000000000014", classification: "real_spend", price: price(0.25), inputTokens: 30, outputTokens: 9, cacheWrite1h: 10_000 }));

    expect(await budgetStore.metrics()).toEqual({ ...zero, cost: 0.75, billedCost: 0.75, tokens: 67 });
    budgetStore.dispose();
  });

  it("accumulates correctly across recordProcessStarted resets", async () => {
    const budgetStore = makeSessionBudgetStore(makeTmpDir(), newSessionId());

    await budgetStore.recordRuntimeEvent(resultEvent(0.02, 100, 50));
    await budgetStore.recordProcessStarted();
    await budgetStore.recordRuntimeEvent(resultEvent(0.03, 200, 75));

    expect(await budgetStore.metrics()).toEqual({ ...zero, cost: 0.05, billedCost: 0.05, tokens: 425 });

    budgetStore.dispose();
  });

});
