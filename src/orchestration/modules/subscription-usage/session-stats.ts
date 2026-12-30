import { REQUEST_PURPOSES } from "../../../infra/providers/llm/usage/request-purpose.js"
import { sumUsageTokens, type UsageOwnRequests, type UsageStatsReading, type UsageStatsSummary, type UsageToolStats, type UsageTokens } from "../../../protocol/modules/subscription-usage.js"
import type { GenerationStatistics } from "../../../protocol/session/generation-statistics.js"
import { mergeGenerationStatistics, tokensPerSecond } from "../../session/metadata/catalog/session-generation-statistics.js"
import type { SessionSummaryIndex } from "../../session/metadata/catalog/summary-index/session-summary-index.js"
import type { SummaryRow } from "../../session/metadata/catalog/summary-index/session-summary-metrics.js"

const zeroTokens = (): UsageTokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 })
const zeroSummary = (): UsageStatsSummary => ({ attempts: 0, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: zeroTokens(), estimatedBilledUsd: 0, includedValueUsd: 0, priceUnavailable: false })
const zeroTool = (name: string): UsageToolStats => ({ name, calls: 0, errors: 0, blocked: 0, cancelled: 0, interrupted: 0, stopped: 0 })

function addSummary(left: UsageStatsSummary, right: UsageStatsSummary): UsageStatsSummary {
  return {
    attempts: left.attempts + right.attempts,
    unmeasuredAttempts: left.unmeasuredAttempts + right.unmeasuredAttempts,
    partialAttempts: left.partialAttempts + right.partialAttempts,
    cacheComplete: left.cacheComplete && right.cacheComplete,
    tokens: sumUsageTokens([left.tokens, right.tokens]),
    estimatedBilledUsd: left.estimatedBilledUsd + right.estimatedBilledUsd,
    includedValueUsd: left.includedValueUsd + right.includedValueUsd,
    priceUnavailable: left.priceUnavailable || right.priceUnavailable,
  }
}

function amounts(row: SummaryRow): UsageStatsSummary {
  const { attempts, unmeasuredAttempts, partialAttempts, input, output, cacheRead, cacheWrite, reasoning } = row
  return {
    attempts, unmeasuredAttempts, partialAttempts, cacheComplete: !row.missingCache, priceUnavailable: !!row.missingPrice,
    estimatedBilledUsd: row.billed, includedValueUsd: row.included,
    tokens: { input, output, cacheRead, cacheWrite, reasoning, total: input + output },
  }
}

function summarize(rows: readonly SummaryRow[]) {
  const models = new Map<string, UsageStatsSummary>()
  const purposes = new Map<string, UsageStatsSummary>()
  const tools = new Map<string, UsageToolStats>()
  const generation: GenerationStatistics[] = []
  let direct = zeroSummary()
  let descendants = zeroSummary()
  let descendantCount = 0
  let partial = false
  for (const row of rows) {
    const { family, name } = row
    partial ||= row.partial > 0
    if (family === "membership" && row.below) descendantCount = row.agents
    if (family === "model" || family === "turn") {
      const usage = amounts(row)
      if (row.below) descendants = addSummary(descendants, usage)
      else direct = addSummary(direct, usage)
      if (family === "model") models.set(name, addSummary(models.get(name) ?? zeroSummary(), usage))
    }
    if (family === "purpose") purposes.set(name, addSummary(purposes.get(name) ?? zeroSummary(), amounts(row)))
    if (family === "tool" && row.calls) {
      const previous = tools.get(name) ?? zeroTool(name)
      tools.set(name, {
        name, calls: previous.calls + row.calls, errors: previous.errors + row.errors,
        blocked: previous.blocked + row.blocked, cancelled: previous.cancelled + row.cancelled,
        interrupted: previous.interrupted + row.interrupted, stopped: previous.stopped + row.stopped,
      })
    }
    if (family === "generation" && row.measuredRequests + row.unmeasuredRequests) {
      const { outputTokens, durationMs, measuredRequests, unmeasuredRequests, measuredBlocks, excludedBlocks } = row
      const totals = { outputTokens, durationMs, measuredRequests, unmeasuredRequests, measuredBlocks, excludedBlocks, averageTokensPerSecond: tokensPerSecond(outputTokens, durationMs) }
      generation.push({ basis: "O200kBase", totals, coverageComplete: !row.incomplete, models: name ? [{ model: name, reasoningEffort: row.effort, ...totals }] : [] })
    }
  }
  return {
    partial, descendantCount, direct, descendants, totals: addSummary(direct, descendants),
    models: [...models].sort(([a], [b]) => a.localeCompare(b)).map(([model, summary]) => ({ model, ...summary })),
    ownRequests: REQUEST_PURPOSES.flatMap<UsageOwnRequests>(purpose => {
      const summary = purposes.get(purpose)
      return summary ? [{ purpose, ...summary }] : []
    }),
    tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
    generation: mergeGenerationStatistics(generation),
  }
}

/** One background project shares a read per session until it settles. No
 *  caller waits for a rebuild, and a failure releases the slot for Retry. */
export function createSessionStatsReader(summaries: () => SessionSummaryIndex): (sessionId: string) => Promise<UsageStatsReading> {
  const pending = new Map<string, Promise<UsageStatsReading>>()
  async function read(sessionId: string): Promise<UsageStatsReading> {
    const result = await summaries().readDetails(sessionId)
    const asOf = Date.now()
    if (result.loading) {
      const { budget } = result
      if (!budget) return { sessionId, asOf, loading: true }
      const { totalCost, totalBilledCost, totalTokens, priceUnavailable } = budget
      return { sessionId, asOf, loading: true, updating: true, budget: { totalCost, totalBilledCost, totalTokens, priceUnavailable } }
    }
    const agent = result.kind === "subagent" || result.kind === "workflow-agent"
    return { sessionId, asOf, agent, ...(result.updating ? { updating: true } : {}), ...summarize(result.rows) }
  }
  return (sessionId) => {
    const held = pending.get(sessionId)
    if (held) return held
    const result = read(sessionId).finally(() => { pending.delete(sessionId) })
    pending.set(sessionId, result)
    return result
  }
}