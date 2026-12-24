import { describe, expect, test } from "bun:test"
import { defaultCacheRetention } from "../../../../../src/orchestration/agent-runtime/request/request-kernel.js"
import { resolveCacheRetention } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { AgentPurpose } from "../../../../../src/orchestration/agent-runtime/types.js"

const prompt = { kind: "literal", systemPrompt: "Do it." } as const

// Every purpose kind, with the lifetime that its requests ask for without a provider policy (ARCH-PROVIDERS-078).
const PURPOSES: ReadonlyArray<readonly [AgentPurpose, "5m" | "1h"]> = [
  [{ kind: "interactive-chat" }, "1h"],
  [{ kind: "unattended-chat" }, "1h"],
  [{ kind: "headless-task", prompt }, "1h"],
  [{ kind: "workflow-agent", workflowAttemptId: "attempt", briefScope: { briefId: "brief" } }, "5m"],
  [{ kind: "workflow-follow-up" }, "5m"],
  [{ kind: "subagent", renderAs: "subagent", parentToolUseId: "tool" }, "5m"],
  [{ kind: "chat-learning-review", review: { reviewRunId: "review" } }, "5m"],
  [{ kind: "learning-review-audit", prompt }, "5m"],
  [{ kind: "session-title", prompt }, "5m"],
  [{ kind: "chat-side-call" }, "5m"],
  [{ kind: "script-model-call", prompt }, "5m"],
  [{ kind: "chat-routing-benchmark" }, "5m"],
  [{ kind: "persona-benchmark" }, "5m"],
]

describe("the prompt-cache lifetime that a session's purpose asks for", () => {
  test.each(PURPOSES)("%o asks for %s", (purpose, lifetime) => {
    expect(defaultCacheRetention(purpose)).toBe(lifetime)
  })

  test("only the selected provider overrides the default, never an uncached request", () => {
    const cacheRetentionPolicies = { anthropic_api: "5m", claude_agent_sdk: "1h" } as const
    expect(resolveCacheRetention("anthropic_api", { cacheRetention: "1h", cacheRetentionPolicies })).toBe("5m")
    expect(resolveCacheRetention("claude_agent_sdk", { cacheRetention: "5m", cacheRetentionPolicies })).toBe("1h")
    expect(resolveCacheRetention("github_copilot", { cacheRetention: "5m", cacheRetentionPolicies })).toBe("5m")
    expect(resolveCacheRetention("anthropic_api", { cacheRetention: "1h" })).toBe("1h")
    expect(resolveCacheRetention("anthropic_api", { cacheRetention: "none", cacheRetentionPolicies })).toBe("none")
  })
})
