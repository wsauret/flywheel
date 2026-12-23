import type { HeaderReading, HeaderReadingValue, HeaderStatistics, HeaderViews } from "../../../protocol-module.js"
import type { BudgetView } from "../../../session/budget-protocol-types.js"
import { compactionTrigger, contextGaugeCopy } from "../../chat/context-compaction.js"
import { formatClock, formatCost } from "../../format.js"

const LOADING = "totals loading"
const PRICE_UNAVAILABLE = "price unavailable"

type ReadyTotals = Omit<Extract<BudgetView, { readonly totalsLoading: false }>, "tokens">

/** A session row's recorded totals, which stand in until its live totals land. */
type RecordedTotals = { readonly totalsLoading: true } | {
  readonly totalsLoading: false
  readonly totalCost: number
  readonly totalBilledCost: number
  readonly priceUnavailable: boolean
  readonly contextPercent: number
  readonly contextPromptTokens: number
  readonly compactionTriggerTokens?: number
}

/** Joins a session's live totals with its row's recorded ones. Live values
 *  win, and totals that load on either side mark the readings as loading. */
export function headerStatistics(source: {
  readonly budget: { readonly totalsLoading: true } | ReadyTotals | undefined
  readonly row?: RecordedTotals | undefined
  readonly elapsedMs: number
  /** Undefined until the configuration arrives. */
  readonly compactionThreshold: number | undefined
}): HeaderStatistics {
  const { budget, row, elapsedMs, compactionThreshold } = source
  const live = budget?.totalsLoading === false ? budget : undefined
  const recorded = row?.totalsLoading === false ? row : undefined
  const loading = budget?.totalsLoading === true || row?.totalsLoading === true
  const totals = live ?? recorded
  const cost = live?.cost ?? recorded?.totalCost ?? 0
  return {
    loading, elapsedMs, cost,
    billedCost: live?.billedCost ?? recorded?.totalBilledCost ?? 0,
    priceUnavailable: totals?.priceUnavailable ?? false,
    context: loading || totals === undefined || compactionThreshold === undefined ? undefined : {
      contextPercent: totals.contextPercent, contextPromptTokens: totals.contextPromptTokens, compactionThreshold,
      compactionTriggerTokens: live?.compactionTriggerTokens ?? recorded?.compactionTriggerTokens,
    },
    averageGenerationTokensPerSecond: live?.averageGenerationTokensPerSecond,
  }
}

const nothing = (reason: string, placeholder: string): HeaderReadingValue => ({ parts: [], words: reason, placeholder })

const plain = (text: string) => ({ parts: [{ text }], words: text })

function contextValue({ surface, statistics }: HeaderViews): HeaderReadingValue {
  if (statistics === undefined) return nothing("nothing in context yet", "0% ctx")
  const { context } = statistics
  if (context === undefined) return { parts: [{ text: "… ctx" }], words: "loading" }
  // With compaction off there is no runway to measure against, so the terminal reads a size.
  // The web header draws a ring, which is always a share.
  const used = surface === "terminal" && context.compactionThreshold === 0 && compactionTrigger(context) === 0
    ? `${(context.contextPromptTokens / 1000).toFixed(1)}k`
    : `${Math.round(contextGaugeCopy(context).used * 100)}%`
  return { parts: [{ text: `${used} ctx` }], words: used.endsWith("k") ? `${used} tokens` : used, action: { kind: "context" } }
}

/** A cost reading, whose text is `mark` and an amount. Both cost readings
 *  carry the remarks about the session's totals, because either can be the
 *  only one that the person chose. */
function costValue(views: HeaderViews, mark: "" | "~", usd: (statistics: HeaderStatistics) => number, none: string): HeaderReadingValue {
  const { statistics } = views
  const zero = nothing(none, `${mark}$0.00`)
  const unknown = `${mark}$…`
  if (statistics === undefined) return zero
  const action = views.hostCommand("sessionStatistics")
  const opens = action === undefined ? {} : { action }
  if (statistics.loading) return { ...nothing(LOADING, unknown), remark: LOADING, ...opens }
  const cost = formatCost(usd(statistics))
  const text = cost && `${mark}${cost}`
  if (statistics.priceUnavailable) {
    const known = text ? { ...plain(text), words: `${text}, ${PRICE_UNAVAILABLE}` } : nothing(PRICE_UNAVAILABLE, unknown)
    return { ...known, remark: PRICE_UNAVAILABLE, ...opens }
  }
  return text ? { ...plain(text), ...opens } : zero
}

/** The session readings that the kernel contributes to every client's header. */
export const KERNEL_HEADER_READINGS = [
  { id: "context", label: "Context", select: contextValue },
  { id: "money-spent", label: "Money spent", select: (views) => costValue(views, "", ({ billedCost }) => billedCost, "nothing spent yet") },
  { id: "subscription-value", label: "Subscription value", select: (views) => costValue(views, "~", ({ cost, billedCost }) => cost - billedCost, "nothing used yet") },
  {
    id: "time", label: "Time",
    select: ({ statistics }) => statistics !== undefined && statistics.elapsedMs >= 1000 ? plain(formatClock(statistics.elapsedMs)) : nothing("no work yet", formatClock(0)),
  },
  {
    id: "token-speed", label: "Token speed",
    select: ({ statistics, hostCommand }) => {
      const average = statistics?.averageGenerationTokensPerSecond
      if (average === undefined) return nothing("not measured yet", "… tok/s")
      const action = hostCommand("sessionStatistics")
      return { ...plain(`${Math.round(average)} tok/s`), ...(action === undefined ? {} : { action }) }
    },
  },
  {
    id: "branch", label: "Branch",
    select: ({ surface, branch }) => {
      // The web header names the branch beside the chat's title (PI-INTERACTION-084),
      // so this reading never shows there, not even as a placeholder.
      if (surface === "webview") return { parts: [], words: "beside the chat title, when there is room" }
      return branch === undefined ? nothing("not on a branch", "no branch") : plain(branch)
    },
  },
] as const satisfies readonly HeaderReading[]

export type KernelHeaderReadingId = (typeof KERNEL_HEADER_READINGS)[number]["id"]
