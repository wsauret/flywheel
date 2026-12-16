import { describe, expect, spyOn, test } from "bun:test";
import { Log } from "../../../../../../src/infra/diagnostics/log.js";
import type { AccessProviderId } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { AllCandidatesExhaustedError } from "../../../../../../src/orchestration/agent-runtime/llm/errors.js";
import type { ProviderAffordabilityCapability } from "../../../../../../src/orchestration/agent-runtime/llm/routing/provider-affordability.js";
import {
  chain,
  requestEvents,
  fakeAvailability,
  singletonCandidate,
} from "../_provider-chain-harness.js";

/** One client's chain over two candidates, where the named ones cannot
 *  afford the request. Every request made through `serve` shares `routing`,
 *  as every request of one admitted client does. */
function twoCandidateClient() {
  const unaffordable = new Set<AccessProviderId>();
  const affordability = (provider: AccessProviderId): ProviderAffordabilityCapability => ({
    evaluate: async () => unaffordable.has(provider) ? { kind: "unaffordable", detail: `${provider} cannot afford this request` } : { kind: "eligible" },
  });
  const client = chain({
    candidates: [singletonCandidate("openai_api"), singletonCandidate("openrouter")],
    availability: fakeAvailability({}).availability,
    affordability: new Map([["openai_api", affordability("openai_api")], ["openrouter", affordability("openrouter")]]),
    requestAdmission: { subscriptionSpendAuthorizationFor: () => undefined },
  });
  return { serve: () => requestEvents(client), unaffordable };
}

function spyRecords() {
  const log = Log.create({ service: "provider-failover" });
  const info = spyOn(log, "info").mockImplementation(() => {});
  const warn = spyOn(log, "warn").mockImplementation(() => {});
  return {
    info,
    warn,
    restore: () => {
      info.mockRestore();
      warn.mockRestore();
    },
  };
}

describe("provider selection records", () => {
  test("records a reroute once while it holds, and the route again each time it changes", async () => {
    const records = spyRecords();
    const client = twoCandidateClient();
    try {
      await client.serve();
      expect(records.info).not.toHaveBeenCalled();
      expect(records.warn).not.toHaveBeenCalled();

      client.unaffordable.add("openai_api");
      await client.serve();
      await client.serve();
      expect(records.info.mock.calls).toEqual([["provider request rerouted", {
        model: expect.any(String),
        chosen: "openrouter",
        passed: [{ provider: "openai_api", reason: "openai_api cannot afford this request" }],
      }]]);

      client.unaffordable.delete("openai_api");
      await client.serve();
      await client.serve();
      expect(records.info.mock.calls.slice(1)).toEqual([["provider request routing restored", {
        model: expect.any(String),
        chosen: "openai_api",
        previousRequests: 2,
      }]]);
      expect(records.warn).not.toHaveBeenCalled();
    } finally {
      records.restore();
    }
  });

  test("records a refusal once while no candidate can serve", async () => {
    const records = spyRecords();
    const client = twoCandidateClient();
    try {
      client.unaffordable.add("openai_api");
      client.unaffordable.add("openrouter");
      await expect(client.serve()).rejects.toThrow(AllCandidatesExhaustedError);
      await expect(client.serve()).rejects.toThrow(AllCandidatesExhaustedError);
      expect(records.warn.mock.calls).toEqual([["provider request refused", {
        model: expect.any(String),
        passed: [
          { provider: "openai_api", reason: "openai_api cannot afford this request" },
          { provider: "openrouter", reason: "openrouter cannot afford this request" },
        ],
      }]]);
      expect(records.info).not.toHaveBeenCalled();
    } finally {
      records.restore();
    }
  });
});
