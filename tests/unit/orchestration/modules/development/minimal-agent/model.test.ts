import { describe, expect, test } from "bun:test"
import Anthropic from "@anthropic-ai/sdk"
import { anthropicContentRefusal } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-content-refusal.js"
import { classifyAnthropicError } from "../../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-adapter-helpers.js"
import { fromStreamError } from "../../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js"
import { normalizeProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { editRejection } from "../../../../../../src/orchestration/modules/development/minimal-agent/model.js"

const conversion = { wireMessages: [], canonicalMessages: [], wireIds: new Map(), wireOrigins: [], supportsImages: true }

/** The rejection that the minimal agent reads from an Anthropic error response, through the adapter's own mapping and
 *  the classification of the attempt that raised it. */
function anthropicRejection(status: number, type: string, message: string): string | undefined {
  const thrown = Anthropic.APIError.generate(status, { type: "error", error: { type, message } }, message, new Headers())
  const attempt = normalizeProviderAttemptFailure(anthropicContentRefusal(classifyAnthropicError(thrown), thrown, conversion))
  return editRejection(fromStreamError(attempt.cause, attempt.failure), attempt.failure)
}

/** The rejection read from a provider error that states only its status and message. */
function statusRejection(status: number, message: string): string | undefined {
  const attempt = normalizeProviderAttemptFailure(Object.assign(new Error(message), { status }))
  return editRejection(fromStreamError(attempt.cause, attempt.failure), attempt.failure)
}

describe("minimal agent edit rejection", () => {
  test("a provider's refusal of the request reverts an edit, as upstream reverts on HTTP 400 and content 422", () => {
    expect(anthropicRejection(400, "invalid_request_error", "messages.3.content.0: unexpected `tool_use_id` found in `tool_result` blocks")).toBe("invalid request")
    expect(anthropicRejection(400, "invalid_request_error", "messages: roles must alternate")).toBe("HTTP 400")
    expect(statusRejection(422, "input[3].content: unknown variant `bogus`")).toBe("HTTP 422")
  })

  test("a failure that no edit causes leaves the edit", () => {
    expect(anthropicRejection(401, "authentication_error", "invalid x-api-key")).toBeUndefined()
    expect(anthropicRejection(403, "permission_error", "forbidden")).toBeUndefined()
    expect(anthropicRejection(429, "rate_limit_error", "slow down")).toBeUndefined()
    expect(statusRejection(422, "tools.0.input_schema: invalid")).toBeUndefined()
  })
})
