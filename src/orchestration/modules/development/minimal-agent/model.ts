import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { ReasoningEffort } from "../../../../infra/providers/llm/models/models.js"
import type { UsageEntry } from "../../../../infra/providers/llm/usage/usage-entry.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { estimateMessageTokens } from "../../../agent-runtime/compaction/token-counter.js"
import { streamAssistantTurn } from "../../../agent-runtime/loop/turn/assistant-turn-stream.js"
import type { AssistantAttemptInput } from "../../../agent-runtime/loop/turn/assistant-turn-attempt.js"
import type { AssistantTurnResult } from "../../../agent-runtime/loop/turn/assistant-turn-result.js"
import type { ModelClient, StreamOptions, ToolDef } from "../../../agent-runtime/llm/types.js"
import type { ProviderFailure } from "../../../agent-runtime/llm/stream/provider-failure.js"
import { isAgentRuntimeError, type AgentRuntimeError } from "../../../agent-runtime/llm/routing/runtime-errors.js"
import { resolveModelInteractionProfile } from "../../../agent-runtime/request/prompt/model-interaction-profile.js"
import type { AgentOptions } from "../../../agent-runtime/types.js"
import { createProcessUsageSettlement } from "../../../session/history/usage-settlement.js"
import type { ModelOutcome, RequestUsage } from "./loop.js"

const log = Log.create({ service: "minimal-agent" })

interface ModelCallerOptions {
  readonly client: ModelClient
  readonly systemPrompt: string
  readonly tools: readonly ToolDef[]
  readonly effort: ReasoningEffort
  /** The provider session, prompt-cache, and usage identity of the run. */
  readonly sessionKey: string
  /** The directory that the route reads as the request's working directory. */
  readonly executionCwd: string
  /** The person's prompt-cache retention settings, which every Flywheel request reads. */
  readonly cacheRetentionPolicies: StreamOptions["cacheRetentionPolicies"]
  /** The auth profile's usage authority, which records every attempt in the profile's usage ledger. */
  readonly usageProfile: NonNullable<AgentOptions["usageProfile"]>
}

/** One settled attempt in the upstream accounting. */
function requestUsage(entry: UsageEntry): RequestUsage {
  const served = {
    coverage: entry.coverage,
    billing: entry.spendMode,
    provider: entry.attribution.kind === "candidate" ? entry.attribution.providerId : undefined,
    model: entry.model,
  }
  if (entry.coverage === "unmeasured") return { ...served, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, estimatedCostUsd: undefined }
  const { tokens } = entry
  const cached = tokens.cacheRead ?? 0
  return {
    ...served,
    input: tokens.input + cached + tokens.cacheWrite,
    cached,
    cacheWrite: tokens.cacheWrite,
    output: tokens.output,
    reasoning: tokens.reasoning,
    estimatedCostUsd: entry.price.kind === "priced" ? entry.price.estimatedUsd : undefined,
  }
}

const CONTENT_SCHEMA_PATH = /\b(?:messages|input)(?:\[\d+\]|\.\d+)\.content\b/i
const CONTENT_SCHEMA_DIAGNOSTIC = /\b(?:missing field|invalid type|unknown variant|unknown field)\b/i

/** How the provider refused a request that an edited transcript can have caused, as upstream reads it: any HTTP 400,
 *  and an HTTP 422 whose diagnostic names a message's content. A refusal of the conversation's content, which Flywheel
 *  reads from such a response, counts as well. Undefined for every other failure, such as a refused login.
 *  `failure` is the classification of the attempt that failed. */
export function editRejection(error: AgentRuntimeError, failure: ProviderFailure | undefined): string | undefined {
  if (error._tag === "ContentRefused") return "invalid request"
  const status = failure !== undefined && "status" in failure ? failure.status : undefined
  if (status === 400) return "HTTP 400"
  if (status === 422 && CONTENT_SCHEMA_PATH.test(error.message) && CONTENT_SCHEMA_DIAGNOSTIC.test(error.message)) return "HTTP 422"
  return undefined
}

/**
 * Sends the minimal agent's requests through Flywheel's model client: the client's own routing, failover, and
 * accounting choose the account that serves each request. A request sends the loop's items exactly, with no runtime
 * reminders; the entries that a route adds to a request's history come back in the reply, so that the transcript
 * keeps them in place. Every attempt settles in the profile's usage ledger, and the outcome carries the usage of each.
 * Returns the loop's model call.
 */
export function createModelCaller(options: ModelCallerOptions) {
  const interactionProfile = resolveModelInteractionProfile(options.client.model, options.client.modelFamily)
  const settled: UsageEntry[] = []
  const usageSettlement = {
    settlement: createProcessUsageSettlement({ acquireAuthority: options.usageProfile.acquireAuthority, onCommitted: (entry) => { settled.push(entry) } }),
    profileId: options.usageProfile.profileId,
    budgetStreamId: options.sessionKey,
    identity: { providerSessionKey: options.sessionKey },
  }
  let requests = 0
  return async (items: readonly ConversationMessage[]): Promise<ModelOutcome> => {
    requests += 1
    const started = performance.now()
    const settledBefore = settled.length
    const messages = [...items]
    const entries: ConversationMessage[] = []
    let window: number | undefined
    let context: number | undefined
    let failure: ProviderFailure | undefined
    const attemptInput = (): AssistantAttemptInput => ({
      interactionProfile,
      messages: [...messages],
      tools: [...options.tools],
      systemPrompt: { stable: options.systemPrompt, session: "", conversation: "" },
      reasoningEffort: options.effort,
      signal: undefined,
      cacheRetention: undefined,
      cacheRetentionPolicies: options.cacheRetentionPolicies,
      providerSessionKey: options.sessionKey,
      promptCacheKey: options.sessionKey,
      providerOptions: undefined,
      requestAudit: undefined,
      usageSettlement,
      staleMasking: undefined,
      turn: requests,
      messageCount: messages.length,
      estimatedContextTokens: messages.reduce((total, message) => total + estimateMessageTokens(message, 0), 0),
      onEvent: (event) => {
        if (event.kind === "usage" && (event.final || context === undefined)) context = event.contextInputTokens ?? event.inputTokens + (event.cacheReadTokens ?? 0) + event.cacheCreateTokens
      },
    })
    const finish = (outcome: ModelOutcome, kind: string): ModelOutcome => {
      log.debug("request finished", { request: requests, outcome: kind, attempts: outcome.usage.length, durationMs: Math.round(performance.now() - started), context })
      return outcome
    }
    const usage = () => settled.slice(settledBefore).map(requestUsage)
    try {
      const turn = await streamAssistantTurn<AssistantTurnResult>({
        client: options.client,
        executionCwd: options.executionCwd,
        signal: undefined,
        providerOptions: undefined,
        prepare: (attempt) => {
          window = attempt.totalContextLimit ?? attempt.contextLimit
          return {
            input: attemptInput(),
            execute: (_candidate, fold) => fold({}, async (running) => {
              context = undefined
              const value = await running.stream()
              await running.close()
              failure = running.failure()
              return { value, stop: value.outcome.kind === "aborted" }
            }),
          }
        },
        appendEntries: (added) => {
          messages.push(...added)
          entries.push(...added)
          return Promise.resolve()
        },
      })
      const served = { usage: usage(), window }
      switch (turn.outcome.kind) {
        case "ok":
        case "incomplete":
        case "output_overflow":
          return finish({ ...served, kind: "reply", reply: { content: turn.assistantContent, toolCalls: turn.toolCalls, metadata: turn.assistantMetadata, incomplete: turn.outcome.kind !== "ok", context, entries } }, turn.outcome.kind)
        case "context_overflow":
          return finish({ ...served, kind: "failed", message: "context overflow", editRejection: undefined, contextFull: true }, turn.outcome.kind)
        case "aborted":
          return finish({ ...served, kind: "failed", message: "the request was aborted", editRejection: undefined, contextFull: false }, turn.outcome.kind)
        case "stream_error": {
          const { error } = turn.outcome
          return finish({ ...served, kind: "failed", message: error.message, editRejection: editRejection(error, failure), contextFull: false }, error._tag)
        }
      }
    } catch (error) {
      const served = { usage: usage(), window }
      // A runtime error is the provider's or the route's answer. Any other error means that Flywheel could not build
      // a request from the items, which only an edited transcript can cause.
      if (isAgentRuntimeError(error)) return finish({ ...served, kind: "failed", message: error.message, editRejection: editRejection(error, failure), contextFull: error._tag === "ContextOverflow" }, error._tag)
      return finish({ ...served, kind: "failed", message: error instanceof Error ? error.message : String(error), editRejection: "invalid request", contextFull: false }, error instanceof Error ? error.name : typeof error)
    }
  }
}
