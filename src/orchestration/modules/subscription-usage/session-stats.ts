import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import type { GenerationStatistics } from "../../../protocol/session/generation-statistics.js"
import { REQUEST_PURPOSES, type RequestPurpose } from "../../../infra/providers/llm/usage/request-purpose.js"
import { sumUsageTokens, type UsageModelSummary, type UsageOwnRequests, type UsageSessionStats, type UsageStatsSummary, type UsageToolStats, type UsageTokens } from "../../../protocol/modules/subscription-usage.js"
import { BUDGET_FACT_TYPES, initialBudgetProjectionState, reduceBudgetEvent } from "../../session/runtime-facts/budget-projection.js"
import { heldSessionLineage, sessionSubtree, type SessionLineage } from "../../session/metadata/catalog/session-subtree.js"
import { parseSessionRuntimeFact } from "../../session/runtime-facts/session-runtime-event-types.js"
import { recordToolCallOutcome, TOOL_EXECUTION_FACT_TYPES, type ToolCallOutcome } from "../../session/runtime-facts/tool-execution-projection.js"
import { GENERATION_EVIDENCE_FACT_TYPES, generationStatistics, initialGenerationEvidence, mergeGenerationStatistics, reduceGenerationEvidence, type GenerationEvidence } from "../../session/metadata/catalog/session-generation-statistics.js"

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

type Leaf = {
  summary: UsageStatsSummary
  models: { [model: string]: UsageStatsSummary }
  ownRequests: { [purpose in RequestPurpose]?: UsageStatsSummary }
  attemptIds: { [attemptId: string]: true }
  partial: boolean
  budget: ReturnType<typeof initialBudgetProjectionState>
}

function reduceLeaf(initial: Leaf, event: StoredFact): Leaf {
  const fact = parseProjectionFact(event, parseSessionRuntimeFact)
  const previous = initial.budget
  const budget = reduceBudgetEvent(previous, event)
  const state = { ...initial, budget }
  if (fact.type === "model.usage.measured") {
    const entry = fact.payload
    if (state.attemptIds[entry.attemptId]) return state
    const contribution: UsageStatsSummary = entry.coverage === "unmeasured"
      ? { ...zeroSummary(), unmeasuredAttempts: 1 }
      : {
          attempts: 1, unmeasuredAttempts: 0, partialAttempts: entry.coverage === "partial" ? 1 : 0, cacheComplete: entry.tokens.cacheRead !== null,
          tokens: { ...entry.tokens, cacheRead: entry.tokens.cacheRead ?? 0, total: entry.tokens.input + entry.tokens.output },
          estimatedBilledUsd: entry.classification === "real_spend" && entry.price.kind === "priced" ? entry.price.estimatedUsd : 0,
          includedValueUsd: entry.classification === "subscription_equivalent" && entry.price.kind === "priced" ? entry.price.estimatedUsd : 0,
          priceUnavailable: entry.price.kind === "unavailable",
        }
    return {
      ...state, summary: addSummary(state.summary, contribution),
      models: { ...state.models, [entry.model]: addSummary(state.models[entry.model] ?? zeroSummary(), contribution) },
      ...(entry.requestPurpose ? { ownRequests: { ...state.ownRequests, [entry.requestPurpose]: addSummary(state.ownRequests[entry.requestPurpose] ?? zeroSummary(), contribution) } } : {}),
      attemptIds: { ...state.attemptIds, [entry.attemptId]: true },
    }
  }
  if (fact.type !== "model.turn.completed") return state
  const tokens = {
    input: budget.totalInputTokens - previous.totalInputTokens,
    output: budget.totalOutputTokens - previous.totalOutputTokens,
    cacheRead: 0, cacheWrite: 0, reasoning: 0,
    total: budget.totalInputTokens - previous.totalInputTokens + budget.totalOutputTokens - previous.totalOutputTokens,
  }
  const billed = budget.totalBilledCost - previous.totalBilledCost
  const included = budget.totalCost - previous.totalCost - billed
  if (tokens.input === 0 && tokens.output === 0 && billed === 0 && included === 0) return state
  return {
    ...state, partial: true,
    summary: addSummary(state.summary, {
      // A cumulative reading has no cache breakdown.
      attempts: 0, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: false, tokens, estimatedBilledUsd: billed, includedValueUsd: included, priceUnavailable: false,
    }),
  }
}

const BUDGET_TYPES: ReadonlySet<string> = new Set(BUDGET_FACT_TYPES)
const GENERATION_TYPES: ReadonlySet<string> = new Set(GENERATION_EVIDENCE_FACT_TYPES)
const TOOL_TYPES: ReadonlySet<string> = new Set(TOOL_EXECUTION_FACT_TYPES)
const MEMBER_FACT_TYPES = [...new Set([...BUDGET_FACT_TYPES, ...GENERATION_EVIDENCE_FACT_TYPES, ...TOOL_EXECUTION_FACT_TYPES, "session.forked"])]

/** One session of a subtree, or one workflow that such a session launched: its
 *  folded facts, and the statistics they give, which are derived again only
 *  after a fact of that aggregate folds. */
interface Member {
  usage: Leaf
  readonly generation: GenerationEvidence
  readonly tools: Map<string, ToolCallOutcome>
  view?: MemberView
}

interface MemberView {
  readonly tools: ReadonlyMap<string, UsageToolStats>
  readonly inputUnrecorded: boolean
  readonly generation: GenerationStatistics
}

const emptyLeaf = (): Leaf => ({ summary: zeroSummary(), models: {}, ownRequests: {}, attemptIds: {}, partial: false, budget: initialBudgetProjectionState() })
const emptyMember = (): Member => ({ usage: emptyLeaf(), generation: initialGenerationEvidence(), tools: new Map() })

/** Folds one fact into its member. Each reducer reads the fact before it
 *  changes anything, so a fact that cannot be read leaves the member as it was. */
function foldMember(member: Member, fact: StoredFact): void {
  const usage = BUDGET_TYPES.has(fact.type) ? reduceLeaf(member.usage, fact) : member.usage
  if (GENERATION_TYPES.has(fact.type)) reduceGenerationEvidence(member.generation, fact)
  if (TOOL_TYPES.has(fact.type)) recordToolCallOutcome(member.tools, fact)
  // The calls before this fact are the source's, which the fork only shows.
  if (fact.type === "session.forked") member.tools.clear()
  member.usage = usage
  member.view = undefined
}

function memberView(member: Member): MemberView {
  if (member.view) return member.view
  const tools = new Map<string, UsageToolStats>()
  let inputUnrecorded = false
  for (const call of member.tools.values()) {
    inputUnrecorded ||= call.inputUnrecorded === true
    const previous = tools.get(call.toolName) ?? zeroTool(call.toolName)
    tools.set(call.toolName, { ...previous, calls: previous.calls + 1,
      errors: previous.errors + (call.outcome === "error" || call.validationFailed ? 1 : 0),
      blocked: previous.blocked + (call.outcome === "blocked" ? 1 : 0),
      cancelled: previous.cancelled + (call.outcome === "cancelled" ? 1 : 0),
      interrupted: previous.interrupted + (call.outcome === "interrupted" ? 1 : 0),
      stopped: previous.stopped + (call.outcome === "stopped" ? 1 : 0),
    })
  }
  member.view = { tools, inputUnrecorded, generation: generationStatistics(member.generation) }
  return member.view
}

/** Sums members in subtree order, the session first, so every total adds
 *  its values in one stable order. */
function summarize(sessionId: string, descendantCount: number, members: readonly Member[]): Omit<UsageSessionStats, "asOf"> {
  const ownRequests = new Map<RequestPurpose, UsageStatsSummary>()
  const models = new Map<string, UsageStatsSummary>()
  const tools = new Map<string, UsageToolStats>()
  let totals = zeroSummary()
  let direct = zeroSummary()
  let descendantTotals = zeroSummary()
  let partial = false
  for (const [index, member] of members.entries()) {
    const { usage } = member
    const view = memberView(member)
    partial ||= usage.partial || view.inputUnrecorded
    totals = addSummary(totals, usage.summary)
    if (index === 0) direct = usage.summary
    else descendantTotals = addSummary(descendantTotals, usage.summary)
    for (const [model, summary] of Object.entries(usage.models)) models.set(model, addSummary(models.get(model) ?? zeroSummary(), summary))
    for (const purpose of REQUEST_PURPOSES) {
      const summary = usage.ownRequests[purpose]
      if (summary) ownRequests.set(purpose, addSummary(ownRequests.get(purpose) ?? zeroSummary(), summary))
    }
    for (const tool of view.tools.values()) {
      const previous = tools.get(tool.name) ?? zeroTool(tool.name)
      tools.set(tool.name, { name: tool.name, calls: previous.calls + tool.calls, errors: previous.errors + tool.errors,
        blocked: previous.blocked + tool.blocked, cancelled: previous.cancelled + tool.cancelled,
        interrupted: previous.interrupted + tool.interrupted, stopped: previous.stopped + tool.stopped })
    }
  }
  return {
    sessionId, partial,
    descendantCount, direct, descendants: descendantTotals, totals,
    models: [...models].sort(([a], [b]) => a.localeCompare(b)).map(([model, summary]): UsageModelSummary => ({ model, ...summary })),
    ownRequests: REQUEST_PURPOSES.flatMap((purpose): UsageOwnRequests[] => {
      const summary = ownRequests.get(purpose)
      return summary ? [{ purpose, ...summary }] : []
    }),
    tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
    generation: mergeGenerationStatistics(members.map((member) => memberView(member).generation)),
  }
}

/** Reads committed session facts only when queried. A turn total without
 *  a committed attempt marks the result partial.
 *
 *  The stats surfaces poll every few seconds, and a chat can have hundreds of
 *  descendants, so a poll may not cost a read per descendant: holding one
 *  projection per descendant and family evicted and refolded every history on
 *  each poll once a subtree outgrew the registry. One held fold per queried
 *  session folds its whole subtree once, then reads only the facts committed
 *  after its position, in one query for every member, and loads no tool
 *  content. A session or workflow that joins the subtree folds its history
 *  once, through the same position. */
export function createSessionStatsReader(reader: AsyncEventReadSurface): (sessionId: string) => Promise<UsageSessionStats> {
  const subtree = (sessionId: string) => heldProjection(reader, `usage-stats-subtree:${sessionId}`, () => {
    /** By aggregate, in subtree order: the sessions, then their workflows. */
    let members = new Map<string, Member>()
    let descendantCount = 0
    let ancestry: SessionLineage | undefined
    let position = 0
    let published: Omit<UsageSessionStats, "asOf"> | undefined
    /** Folds the facts of `folding` in (after, upper] and reports the
     *  position of each fact it folded, so a failure keeps the facts before it. */
    async function fold(folding: ReadonlyMap<string, Member>, after: number, upper: number, folded: (through: number) => void): Promise<void> {
      let cursor = after
      while (cursor < upper) {
        const page = await reader.readPage({ aggregateIds: [...folding.keys()], types: MEMBER_FACT_TYPES }, upper, cursor, false, "deferred")
        for (const fact of page.facts) {
          // oxlint-disable-next-line eslint/no-throw-literal -- boundary: preserve the narrowed durable-row Error and its identity
          if (fact instanceof CorruptEventRowError) throw fact
          // SAFETY: the query reads only these members' aggregates.
          foldMember(folding.get(fact.aggregateId)!, fact)
          folded(fact.position)
        }
        if (page.continuationPosition === null) return
        cursor = page.continuationPosition
        await yieldToNextTask()
      }
    }
    async function advance(): Promise<void> {
      const upper = await reader.capturePosition()
      if (published && upper <= position) return
      const current = await heldSessionLineage(reader).replay()
      if (current !== ancestry) {
        const sessions = sessionSubtree(current, sessionId)
        // A workflow's own aggregate holds the requests that none of its
        // agents made, such as the one for its title.
        const next = [...sessions.map((id) => `session:${id}`), ...sessions.flatMap((id) => current.workflows.get(id) ?? [])]
        // A joining member folds its history through the subtree's position,
        // and the read below folds every member after it.
        const kept = new Map(next.map((id) => [id, members.get(id) ?? emptyMember()]))
        const joining = new Map([...kept].filter(([id]) => !members.has(id)))
        if (joining.size > 0) await fold(joining, 0, position, () => {})
        members = kept
        descendantCount = sessions.length - 1
        ancestry = current
        published = undefined
      }
      await fold(members, position, upper, (through) => {
        position = through
        published = undefined
      })
      position = upper
    }
    const lane = createOrderedLane()
    return {
      read: () => lane.run(async (): Promise<UsageSessionStats> => {
        await advance()
        published ??= summarize(sessionId, descendantCount, [...members.values()])
        const kind = ancestry?.kinds.get(sessionId)
        return { ...published, agent: kind === "subagent" || kind === "workflow-agent", asOf: Date.now() }
      }),
    }
  })
  return (sessionId) => subtree(sessionId).read()
}
