/** Exact candidate-mode quota folds and ChatGPT provider observations. */

import { describe, expect, test } from "bun:test";
import { createProviderAvailability, observeChatGptQuotaFrame } from "../../../../../../src/orchestration/agent-runtime/llm/routing/provider-availability.js";
import { CHATGPT_RATE_LIMIT_HEADER_PREFIX } from "../../../../../../src/infra/providers/auth/openai/openai-auth-types.js";
import type { AccessProviderCandidate } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import {
  CHATGPT,
  GOOGLE_API,
  harness,
  NOW_MS,
  OPENAI_API,
  OPENROUTER,
  SAFE_RECHECK_MS,
} from "../_provider-availability-harness.js";

interface StringRecord { [key: string]: string }


describe("generic quota exhaustion entries", () => {
  test("a stated reset holds only its provider and a new observation replaces it at expiry", () => {
    const h = harness([]);
    h.availability.markQuotaExhausted(OPENAI_API, NOW_MS + 3_600_000);
    expect(h.availability.quotaExhaustion(OPENAI_API))
      .toEqual({ exhaustedAtMs: NOW_MS, resetsAtMs: NOW_MS + 3_600_000, hold: { kind: "usage_limit", stated: true } });
    expect(h.availability.quotaExhaustion(GOOGLE_API)).toBeUndefined();

    h.advance(3_600_000);
    expect(h.availability.quotaExhaustion(OPENAI_API)).toBeUndefined();
    h.availability.markQuotaExhausted(OPENAI_API);
    expect(h.availability.quotaExhaustion(OPENAI_API))
      .toEqual({ exhaustedAtMs: NOW_MS + 3_600_000, resetsAtMs: NOW_MS + 3_600_000 + SAFE_RECHECK_MS, hold: { kind: "usage_limit", stated: false } });
    expect(h.availability.quotaExhaustion(OPENROUTER)).toBeUndefined();

    h.advance(SAFE_RECHECK_MS);
    expect(h.availability.quotaExhaustion(OPENAI_API)).toBeUndefined();
  });
});

describe("Anthropic API rate limits", () => {
  const ANTHROPIC_API: AccessProviderCandidate = { kind: "singleton", providerId: "anthropic_api", spendMode: "direct_api" };
  const resetAt = (offsetMs: number) => new Date(1_000_000 + offsetMs).toISOString();

  test("only stated resets hold the account, until the last limit resets", () => {
    const { availability } = harness([]);

    availability.observeAnthropicRateLimit(ANTHROPIC_API, new Headers({ "retry-after": "20" }));
    expect(availability.rateLimit(ANTHROPIC_API)).toBeUndefined();

    availability.observeAnthropicRateLimit(ANTHROPIC_API, new Headers({
      "anthropic-ratelimit-requests-reset": resetAt(20_000),
      "anthropic-ratelimit-tokens-reset": resetAt(45_000),
      "anthropic-ratelimit-input-tokens-reset": resetAt(-5_000),
      "retry-after": "20",
    }));

    expect(availability.rateLimit(ANTHROPIC_API)).toEqual({ exhaustedAtMs: 1_000_000, resetsAtMs: 1_000_000 + 45_000, hold: { kind: "rate_limit" } });
    expect(availability.genericQuotaStanding(ANTHROPIC_API)).toEqual({ kind: "live" });
  });
});

/** ChatGPT rate-limit headers, each named by its suffix after the header prefix. */
function rateHeaders(values: StringRecord): Headers {
  return new Headers(Object.fromEntries(Object.entries(values).map(([suffix, value]) => [`${CHATGPT_RATE_LIMIT_HEADER_PREFIX}-${suffix}`, value])));
}

describe("ChatGPT quota windows", () => {
  // The owner's fixed clock starts at 1_000_000ms; header resets are Unix
  // seconds, so any future reset must clear that epoch.
  const RESET_SECONDS = 1_000_000;

  test("a full secondary window suppresses the account even when the primary window resets earlier", () => {
    const { availability } = harness([]);

    availability.observeChatGptRateHeaders(CHATGPT, rateHeaders({
      "primary-used-percent": "40",
      "primary-window-minutes": "300",
      "secondary-used-percent": "100",
      "secondary-window-minutes": "10080",
      "secondary-reset-at": String(RESET_SECONDS),
    }));

    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({
      kind: "suppressed",
      exhaustion: { resetsAtMs: RESET_SECONDS * 1000 },
    });

    availability.observeChatGptRateHeaders(CHATGPT, rateHeaders({
      "primary-used-percent": "100",
      "primary-reset-at": String(RESET_SECONDS),
      "secondary-used-percent": "100",
      "secondary-reset-at": String(RESET_SECONDS + 3_600),
    }));

    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({
      kind: "suppressed",
      exhaustion: { resetsAtMs: (RESET_SECONDS + 3_600) * 1000 },
    });
  });

  test("a response.failed frame suppresses the account until fresh under-limit headers reopen it", () => {
    const { availability } = harness([]);

    observeChatGptQuotaFrame({
      type: "response.failed",
      response: { id: "resp_1", error: { code: "usage_limit_reached", message: "limit hit", resets_at: RESET_SECONDS } },
    }, CHATGPT, availability);

    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({
      kind: "suppressed",
      exhaustion: { resetsAtMs: RESET_SECONDS * 1000 },
    });

    availability.observeChatGptRateHeaders(CHATGPT, rateHeaders({
      "primary-used-percent": "12.5",
      "secondary-used-percent": "80",
      "secondary-window-minutes": "10080",
    }));
    expect(availability.chatGptStanding(CHATGPT)).toEqual({ kind: "live" });
  });

  test("only a terminal quota code without a reset holds the account to the safe recheck", () => {
    const { availability } = harness([]);

    observeChatGptQuotaFrame({ type: "error", code: "rate_limit_exceeded", message: "slow down" }, CHATGPT, availability);
    observeChatGptQuotaFrame({ type: "response.failed", response: { incomplete_details: { reason: "max_output_tokens" } } }, CHATGPT, availability);
    observeChatGptQuotaFrame("not a frame", CHATGPT, availability);
    expect(availability.chatGptStanding(CHATGPT)).toEqual({ kind: "live" });

    observeChatGptQuotaFrame({ type: "error", code: "insufficient_quota", message: "out of credit" }, CHATGPT, availability);
    expect(availability.chatGptStanding(CHATGPT)).toMatchObject({
      kind: "suppressed",
      exhaustion: { resetsAtMs: NOW_MS + SAFE_RECHECK_MS, hold: { kind: "usage_limit", stated: false } },
    });
  });
});

describe("exact-mode ChatGPT observations", () => {
  test("rate headers affect included mode only", () => {
    const included: AccessProviderCandidate = { kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "included" };
    const prepaid: AccessProviderCandidate = { kind: "subscription", providerId: "chatgpt", instanceId: "chatgpt-account", spendMode: "prepaid" };
    const availability = createProviderAvailability().forCandidates("default", [included, prepaid]);
    const headers = rateHeaders({ "primary-used-percent": "100", "primary-reset-at": String(Math.floor(Date.now() / 1000) + 3_600) });

    availability.observeChatGptRateHeaders(prepaid, headers);
    expect(availability.chatGptStanding(prepaid)).toEqual({ kind: "live" });
    availability.observeChatGptRateHeaders(included, headers);
    expect(availability.chatGptStanding(included).kind).toBe("suppressed");
    expect(availability.chatGptStanding(prepaid)).toEqual({ kind: "live" });
  });
});

