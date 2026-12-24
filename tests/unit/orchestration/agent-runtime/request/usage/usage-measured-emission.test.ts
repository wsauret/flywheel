import { describe, expect, test } from "bun:test";

import type { UsageEntry } from "../../../../../../src/infra/providers/llm/usage/usage-entry.js";
import type { RuntimeEvent } from "../../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js";
import { createTurnUsageTracker } from "../../../../../../src/orchestration/agent-runtime/request/usage/turn-usage-tracker.js";

const baseEntry: UsageEntry = {
  attemptId: "00000000-0000-4000-8000-000000000001",
  occurredAt: "2025-01-15T12:00:00.000Z",
  profileId: "profile-a",
  attribution: { kind: "candidate", providerId: "openai_api" },
  spendMode: "direct_api",
  credentialLineage: "00000000-0000-4000-8000-000000000002",
  model: "gpt-5",
  tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 3 },
  classification: "real_spend",
  price: { kind: "priced", estimatedUsd: 0.25, rateCard: { input: 2.5 }, provenance: "models.dev" },
  currency: "USD", coverage: "complete",
};

describe("model.usage.measured emission", () => {
  test("updates cumulative tokens without publishing money until the first commit of the attempt", () => {
    const events: RuntimeEvent[] = [];
    const tracker = createTurnUsageTracker({ emit: (event) => events.push(event), budgetStreamId: "session:one", parentToolUseId: "parent-1" });
    tracker.beginAttempt();
    tracker.handleUsage({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 2, cacheCreateTokens: 1, reasoningTokens: 1 });
    tracker.handleUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreateTokens: 1, reasoningTokens: 3 });

    expect(events).toEqual([]);
    expect(tracker.getTotals()).toMatchObject({ cost: 0, billedCost: 0, inputTokens: 10, outputTokens: 5 });

    expect(tracker.commitEntry(baseEntry, "learning-review")).toBe(true);
    expect(tracker.commitEntry(baseEntry)).toBe(false);
    expect(tracker.getTotals()).toMatchObject({ cost: 0.25, billedCost: 0.25 });
    expect(events).toEqual([{
      type: "model.usage.measured",
      data: {
        usage_entry: baseEntry,
        budget_stream_id: "session:one",
        parent_tool_use_id: "parent-1",
        request_purpose: "learning-review",
      },
    }]);
  });

  test("includes a subscription estimate without billing it and charges nothing for an unavailable price", () => {
    const events: RuntimeEvent[] = [];
    const tracker = createTurnUsageTracker({ emit: (event) => events.push(event), budgetStreamId: "session:one" });
    tracker.commitEntry({ ...baseEntry, attemptId: "00000000-0000-4000-8000-000000000003", spendMode: "included", classification: "subscription_equivalent" });
    tracker.commitEntry({ ...baseEntry, attemptId: "00000000-0000-4000-8000-000000000004", price: { kind: "unavailable", reason: "missing-rate-card" } });
    expect(tracker.getTotals()).toMatchObject({ cost: 0.25, billedCost: 0 });
    expect(events[0]?.data).toMatchObject({ usage_entry: { spendMode: "included", price: { estimatedUsd: 0.25 } } });
    expect(events[1]?.data).toMatchObject({ usage_entry: { price: { kind: "unavailable" } } });
  });
});
