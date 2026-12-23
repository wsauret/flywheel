import { describe, it, expect, afterEach } from "bun:test";

import {
  assistantEvent,
  cleanupTmpRoot,
  makeTmpDir,
  newSessionId,
  makeSessionBudgetStore,
  makeSessionStores,
  resultEvent,
  resultNoCost,
  resultNoUsage,
} from "./_budget-store-fixtures";
import { createBudgetProjection } from "../../../../src/orchestration/session/runtime-facts/budget-projection";

afterEach(() => {
  cleanupTmpRoot();
});

// ---------------------------------------------------------------------------
// Cost accumulation across multiple events
// ---------------------------------------------------------------------------

describe("SessionBudgetStore — accumulation", () => {
  const terminalUsage = (cost: number, billedCost: number, input: number, output: number) => ({
    type: "model.turn.completed" as const,
    version: 1 as const,
    actor: "provider" as const,
    payload: {
      isError: false,
      totalCostUsd: cost,
      billedCostUsd: billedCost,
      usage: { input_tokens: input, output_tokens: output },
    },
  });

  const committed = (attemptId: string) => ({
    type: "model.usage.measured" as const,
    version: 6 as const,
    actor: "provider" as const,
    payload: {
      attemptId,
      occurredAt: "2025-01-15T12:00:00.000Z",
      profileId: "profile-a",
      attribution: { kind: "candidate" as const, providerId: "openai_api" },
      spendMode: "direct_api" as const,
      credentialLineage: "00000000-0000-4000-8000-000000000002",
      model: "gpt-5",
      coverage: "complete" as const,
      tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      classification: "real_spend" as const,
      price: { kind: "priced" as const, estimatedUsd: 0.04, rateCard: {}, provenance: "test" },
      currency: "USD" as const,
      budgetStreamId: "session:committed",
    },
  });

  it("adds only the growth of cumulative turn totals and counts from zero after a restart", async () => {
    const baseDir = makeTmpDir();
    const sessionId = newSessionId();
    const stores = makeSessionStores(baseDir, sessionId);
    await stores.record(terminalUsage(0.01, 0.01, 100, 10));
    await stores.record(terminalUsage(0.02, 0.02, 200, 20));
    const projection = createBudgetProjection(stores.projectionReader, sessionId);
    const state = await projection.replay();
    expect(state.totalCost).toBeCloseTo(0.02, 10);
    expect(state.totalInputTokens + state.totalOutputTokens).toBe(220);

    await stores.record({ type: "budget.process.started", version: 1, actor: "flywheel", payload: {} });
    // Cost drops, but the token reading rises, so a counter drop cannot mask a missed reset.
    await stores.record(terminalUsage(0.01, 0.01, 300, 30));
    const restarted = await projection.replay();
    expect(restarted.totalCost).toBeCloseTo(0.03, 10);
    expect(restarted.totalInputTokens + restarted.totalOutputTokens).toBe(550);
    stores.writer.dispose();
    stores.close();
  });

  it("splits billed cost from subscription usage without double counting a repeated reading", async () => {
    const baseDir = makeTmpDir();
    const sessionId = newSessionId();
    const stores = makeSessionStores(baseDir, sessionId);
    await stores.record(terminalUsage(0.05, 0, 100, 50));
    await stores.record(terminalUsage(0.08, 0.03, 200, 100));
    await stores.record(terminalUsage(0.08, 0.03, 200, 100));
    const state = await createBudgetProjection(stores.projectionReader, sessionId).replay();
    expect(state.totalCost).toBeCloseTo(0.08, 10);
    expect(state.totalBilledCost).toBeCloseTo(0.03, 10);
    expect(state.totalInputTokens).toBe(200);
    expect(state.totalOutputTokens).toBe(100);
    stores.writer.dispose();
    stores.close();
  });

  it("does not reset billed cumulative state for a terminal fact without billed cost", async () => {
    const baseDir = makeTmpDir();
    const sessionId = newSessionId();
    const stores = makeSessionStores(baseDir, sessionId);
    await stores.record(terminalUsage(0.03, 0.03, 100, 40));
    await stores.record({ type: "model.turn.completed", version: 1, actor: "provider", payload: { isError: false, totalCostUsd: 0.03, usage: { input_tokens: 100, output_tokens: 40 } } });
    await stores.record(terminalUsage(0.04, 0.04, 120, 50));
    const state = await createBudgetProjection(stores.projectionReader, sessionId).replay();
    expect(state.totalCost).toBeCloseTo(0.04, 10);
    expect(state.totalBilledCost).toBeCloseTo(0.04, 10);
    expect(state.totalInputTokens).toBe(120);
    expect(state.totalOutputTokens).toBe(50);
    stores.writer.dispose();
    stores.close();
  });

  it("adds each committed usage entry once without a cumulative baseline", async () => {
    const baseDir = makeTmpDir();
    const sessionId = newSessionId();
    const stores = makeSessionStores(baseDir, sessionId);
    const entry = (attemptId: string, price: { kind: "priced"; estimatedUsd: number; rateCard: { [key: string]: number }; provenance: string } | { kind: "unavailable"; reason: string }, classification: "real_spend" | "subscription_equivalent", input: number, output: number) => ({
      type: "model.usage.measured" as const,
      version: 6 as const,
      actor: "provider" as const,
      payload: {
        attemptId,
        occurredAt: "2025-01-15T12:00:00.000Z",
        profileId: "profile-a",
        attribution: { kind: "candidate" as const, providerId: "openai_api", ...(classification === "subscription_equivalent" ? { instanceId: "account-a" } : {}) },
        spendMode: classification === "subscription_equivalent" ? "included" as const : "direct_api" as const,
        credentialLineage: "00000000-0000-4000-8000-000000000002",
        model: "gpt-5",
        coverage: "complete" as const,
        tokens: { input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        classification,
        price,
        currency: "USD" as const,
        budgetStreamId: "session:committed",
      },
    });

    await stores.record(entry("00000000-0000-4000-8000-000000000010", { kind: "priced", estimatedUsd: 0.05, rateCard: {}, provenance: "test" }, "subscription_equivalent", 100, 20));
    await stores.record(entry("00000000-0000-4000-8000-000000000011", { kind: "unavailable", reason: "missing-rate-card" }, "real_spend", 30, 4));
    await stores.record(entry("00000000-0000-4000-8000-000000000010", { kind: "priced", estimatedUsd: 0.05, rateCard: {}, provenance: "test" }, "subscription_equivalent", 100, 20));

    const state = await createBudgetProjection(stores.projectionReader, sessionId).replay();
    expect(state.totalCost).toBeCloseTo(0.05, 10);
    expect(state.totalBilledCost).toBe(0);
    expect(state.totalInputTokens).toBe(130);
    expect(state.totalOutputTokens).toBe(24);
    expect(state.runnerBaseline).toEqual({ cost: 0, billedCost: 0, inputTokens: 0, outputTokens: 0 });
    expect(state.settledUsageEntryIds).toEqual({
      "00000000-0000-4000-8000-000000000010": true,
      "00000000-0000-4000-8000-000000000011": true,
    });
    stores.writer.dispose();
    stores.close();
  });

  it("counts a committed turn once and copies the published usage set only when more entries settle", async () => {
    const baseDir = makeTmpDir();
    const sessionId = newSessionId();
    const stores = makeSessionStores(baseDir, sessionId);
    const projection = createBudgetProjection(stores.projectionReader, sessionId);
    await stores.record(committed("00000000-0000-4000-8000-000000000030"));
    await stores.record(terminalUsage(0.04, 0.04, 100, 20));
    const earlier = await projection.replay();
    expect(earlier.totalCost).toBeCloseTo(0.04, 10);
    expect(earlier.totalBilledCost).toBeCloseTo(0.04, 10);
    expect(earlier.totalInputTokens).toBe(100);
    expect(earlier.totalOutputTokens).toBe(20);

    await stores.record(terminalUsage(0.05, 0.05, 200, 70));
    const terminal = await projection.replay();
    expect(terminal.totalCost).toBeCloseTo(0.04, 10);
    expect(terminal.settledUsageEntryIds).toBe(earlier.settledUsageEntryIds);

    await stores.record(committed("00000000-0000-4000-8000-000000000031"));
    await stores.record(committed("00000000-0000-4000-8000-000000000032"));
    const later = await projection.replay();

    expect(earlier.settledUsageEntryIds).toEqual({ "00000000-0000-4000-8000-000000000030": true });
    expect(later.settledUsageEntryIds).toEqual({
      "00000000-0000-4000-8000-000000000030": true,
      "00000000-0000-4000-8000-000000000031": true,
      "00000000-0000-4000-8000-000000000032": true,
    });
    expect(later.totalInputTokens).toBe(300);
    stores.writer.dispose();
    stores.close();
  });

});

// ---------------------------------------------------------------------------
// Token tracking
// ---------------------------------------------------------------------------

describe("SessionBudgetStore — token tracking", () => {
  it("keeps token baselines across cost-only results and ignores events without cost", async () => {
    const budgetStore = makeSessionBudgetStore(makeTmpDir(), newSessionId());
    await budgetStore.recordRuntimeEvent(resultNoUsage(0.01));
    expect(await budgetStore.getTokensUsed()).toBe(0);
    expect((await budgetStore.metrics()).cost).toBe(0.01);

    await budgetStore.recordRuntimeEvent(resultEvent(0.02, 500, 200));
    await budgetStore.recordRuntimeEvent(assistantEvent("some output"));
    await budgetStore.recordRuntimeEvent(resultNoCost());
    await budgetStore.recordRuntimeEvent(resultNoUsage(0.03));
    expect(await budgetStore.getTokensUsed()).toBe(700);
    expect((await budgetStore.metrics()).cost).toBeCloseTo(0.03, 10);

    await budgetStore.recordRuntimeEvent(resultEvent(0.04, 600, 300));
    expect(await budgetStore.getTokensUsed()).toBe(900);
    budgetStore.dispose();
  });

});
