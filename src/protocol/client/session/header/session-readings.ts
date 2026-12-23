import type { HeaderReading, HeaderReadingAction, HeaderReadingValue, HeaderStatistics, HeaderViews } from "../../../protocol-module.js"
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

/** One amount of the session's cost, as its reading and the breakdown of the
 *  total value name it. */
interface CostAmount {
  readonly label: string
  /** Stands before an amount that is zero or unknown. */
  readonly mark: "" | "~"
  /** Empty for zero. */
  readonly text: (statistics: HeaderStatistics) => string
}

const MONEY_SPENT: CostAmount = { label: "Money spent", mark: "", text: ({ billedCost }) => formatCost(billedCost) }
const SUBSCRIPTION_VALUE: CostAmount = {
  label: "Subscription value", mark: "~",
  text: ({ cost, billedCost }) => { const value = formatCost(cost - billedCost); return value && `~${value}` },
}
/** An estimate only when part of it is one, so real money alone reads without a mark. */
const TOTAL_VALUE: CostAmount = {
  label: "Total value", mark: "",
  text: (statistics) => `${SUBSCRIPTION_VALUE.text(statistics) && "~"}${formatCost(statistics.cost)}`,
}

const zeroText = ({ mark }: CostAmount) => `${mark}$0.00`

export interface TotalValueCopy {
  readonly title: string
  readonly amounts: readonly { readonly label: string; readonly amount: string }[]
  readonly notes: readonly string[]
}

/** The breakdown behind the total value reading, shared by the terminal and
 *  the web client. Null while the amounts are unknown and when nothing was used. */
export function totalValueCopy(statistics: HeaderStatistics | undefined): TotalValueCopy | null {
  if (statistics === undefined || statistics.loading || TOTAL_VALUE.text(statistics) === "") return null
  return {
    title: TOTAL_VALUE.label,
    amounts: [MONEY_SPENT, SUBSCRIPTION_VALUE].map((cost) => ({ label: cost.label, amount: cost.text(statistics) || zeroText(cost) })),
    notes: [
      "Subscription value is what that usage would cost at API prices.",
      ...(statistics.priceUnavailable ? ["Some usage has no known price, so the real total can be higher."] : []),
    ],
  }
}

/** A cost reading. Every cost reading carries the remarks about the session's
 *  totals, because each can be the only one that the person chose. `action`
 *  is what choosing it does once there is something to open. */
function costValue(statistics: HeaderStatistics | undefined, cost: CostAmount, none: string, action: HeaderReadingAction | undefined): HeaderReadingValue {
  const zero = nothing(none, zeroText(cost))
  const unknown = `${cost.mark}$…`
  if (statistics === undefined) return zero
  const opens = action === undefined ? {} : { action }
  if (statistics.loading) return { ...nothing(LOADING, unknown), remark: LOADING, ...opens }
  const text = cost.text(statistics)
  if (statistics.priceUnavailable) {
    const known = text ? { ...plain(text), words: `${text}, ${PRICE_UNAVAILABLE}` } : nothing(PRICE_UNAVAILABLE, unknown)
    return { ...known, remark: PRICE_UNAVAILABLE, ...opens }
  }
  return text ? { ...plain(text), ...opens } : zero
}

/** The session readings that the kernel contributes to every client's header. */
export const KERNEL_HEADER_READINGS = [
  { id: "context", label: "Context", select: contextValue },
  { id: "money-spent", label: MONEY_SPENT.label, select: ({ statistics, hostCommand }) => costValue(statistics, MONEY_SPENT, "nothing spent yet", hostCommand("sessionStatistics")) },
  { id: "subscription-value", label: SUBSCRIPTION_VALUE.label, select: ({ statistics, hostCommand }) => costValue(statistics, SUBSCRIPTION_VALUE, "nothing used yet", hostCommand("sessionStatistics")) },
  {
    id: "total-value", label: TOTAL_VALUE.label,
    select: ({ statistics }) => costValue(statistics, TOTAL_VALUE, "nothing used yet", totalValueCopy(statistics) === null ? undefined : { kind: "total-value" }),
  },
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
