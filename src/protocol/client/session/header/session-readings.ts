import type { HeaderReading, HeaderReadingAction, HeaderReadingValue, HeaderStatistics, HeaderViews } from "../../../protocol-module.js"
import type { BudgetView } from "../../../session/budget-protocol-types.js"
import { compactionTrigger, contextGaugeCopy } from "../../chat/context-compaction.js"
import { formatClock, formatCost } from "../../format.js"

const LOADING = "totals loading"
const UPDATING = "totals updating"
const PRICE_UNAVAILABLE = "price unavailable"

type ReadyTotals = Omit<Extract<BudgetView, { readonly totalsLoading: false }>, "tokens">

/** A session row's recorded totals, which stand in until its live totals land. */
type RecordedTotals = { readonly totalsLoading: true } | {
  readonly totalsLoading: false
  readonly totalsUpdating?: true
  readonly totalCost: number
  readonly totalBilledCost: number
  readonly priceUnavailable: boolean
  readonly contextPercent: number
  readonly contextPromptTokens: number
  readonly compactionTriggerTokens?: number
}

/** Joins a session's live totals with its row's recorded ones. Live values
 *  win, and the readings load only while neither side knows the totals. The
 *  updating mark belongs to the totals whose numbers show, so an updating row
 *  never marks exact live totals, and an exact row never unmarks updating ones. */
export function headerStatistics(source: {
  readonly budget: { readonly totalsLoading: true } | ReadyTotals | undefined
  readonly row?: RecordedTotals | undefined
  readonly elapsedMs: number
  readonly elapsedUpdating: boolean
  /** Undefined until the configuration arrives. */
  readonly compactionThreshold: number | undefined
}): HeaderStatistics {
  const { budget, row, elapsedMs, elapsedUpdating, compactionThreshold } = source
  const live = budget?.totalsLoading === false ? budget : undefined
  const recorded = row?.totalsLoading === false ? row : undefined
  const totals = live ?? recorded
  const cost = live?.cost ?? recorded?.totalCost ?? 0
  return {
    loading: totals === undefined && (budget !== undefined || row !== undefined),
    updating: totals?.totalsUpdating === true, elapsedMs, elapsedUpdating, cost,
    billedCost: live?.billedCost ?? recorded?.totalBilledCost ?? 0,
    priceUnavailable: totals?.priceUnavailable ?? false,
    context: totals === undefined || compactionThreshold === undefined ? undefined : {
      contextPercent: totals.contextPercent, contextPromptTokens: totals.contextPromptTokens, compactionThreshold,
      compactionTriggerTokens: live?.compactionTriggerTokens ?? recorded?.compactionTriggerTokens,
    },
    averageGenerationTokensPerSecond: live?.averageGenerationTokensPerSecond,
  }
}

const nothing = (reason: string, placeholder: string): HeaderReadingValue => ({ parts: [], words: reason, placeholder })

/** The web header names the project and the branch beside the chat's title
 *  (PI-INTERACTION-084), so their readings never show there, not even as a placeholder. */
const BESIDE_THE_TITLE: HeaderReadingValue = { parts: [], words: "beside the session title, when there is room" }

const plain = (text: string) => ({ parts: [{ text }], words: text })

/** Marks a last known value while the runtime recalculates it (PI-INTERACTION-237). */
const recalculated = (reading: HeaderReadingValue, updating: boolean): HeaderReadingValue =>
  updating ? { ...reading, words: `${reading.words}, ${UPDATING}`, state: UPDATING } : reading

function contextValue({ surface, statistics }: HeaderViews): HeaderReadingValue {
  if (statistics === undefined) return nothing("nothing in context yet", "0% ctx")
  const { context } = statistics
  if (context === undefined) return { parts: [{ text: "… ctx" }], words: "loading" }
  // With compaction off there is no runway to measure against, so the terminal reads a size.
  // The web header draws a ring, which is always a share.
  const used = surface === "terminal" && context.compactionThreshold === 0 && compactionTrigger(context) === 0
    ? `${(context.contextPromptTokens / 1000).toFixed(1)}k`
    : `${Math.round(contextGaugeCopy(context).used * 100)}%`
  const words = used.endsWith("k") ? `${used} tokens` : used
  return recalculated({ parts: [{ text: `${used} ctx` }], words, action: { kind: "context" } }, statistics.updating)
}

/** One amount of the session's cost, as its reading and the breakdown of the
 *  total value name it. */
interface CostAmount {
  readonly label: string
  /** Stands before an amount that is zero or unknown. */
  readonly mark: "" | "~"
  readonly usd: (statistics: HeaderStatistics) => number
  /** Stands before an amount that shows: "~" when part of it is an estimate. */
  readonly estimate: (statistics: HeaderStatistics) => "" | "~"
}

const MONEY_SPENT: CostAmount = { label: "Money spent", mark: "", usd: ({ billedCost }) => billedCost, estimate: () => "" }
const SUBSCRIPTION_VALUE: CostAmount = { label: "Subscription value", mark: "~", usd: ({ cost, billedCost }) => cost - billedCost, estimate: () => "~" }
/** An estimate only when part of it is one, so real money alone reads without a mark. */
const TOTAL_VALUE: CostAmount = {
  label: "Total value", mark: "", usd: ({ cost }) => cost,
  estimate: (statistics) => SUBSCRIPTION_VALUE.usd(statistics) > 0 ? "~" : "",
}

/** Empty for an amount that rounds to no cent. */
function costText(cost: CostAmount, statistics: HeaderStatistics): string {
  const value = formatCost(cost.usd(statistics))
  return value && `${cost.estimate(statistics)}${value}`
}

const zeroText = ({ mark }: CostAmount) => `${mark}$0.00`

export interface TotalValueCopy {
  readonly title: string
  readonly amounts: readonly { readonly label: string; readonly amount: string }[]
  readonly notes: readonly string[]
}

/** The breakdown behind the total value reading, shared by the terminal and
 *  the web client. Null while the amounts are unknown and when the total rounds to no cent. */
export function totalValueCopy(statistics: HeaderStatistics | undefined): TotalValueCopy | null {
  if (statistics === undefined || statistics.loading || costText(TOTAL_VALUE, statistics) === "") return null
  return {
    title: TOTAL_VALUE.label,
    amounts: [MONEY_SPENT, SUBSCRIPTION_VALUE].map((cost) => ({ label: cost.label, amount: costText(cost, statistics) || zeroText(cost) })),
    notes: [
      "Subscription value is what that usage would cost at API prices.",
      ...(statistics.priceUnavailable ? ["Some usage has no known price, so the real total can be higher."] : []),
    ],
  }
}

/** A cost reading. Every cost reading carries the remark and the state of the
 *  session's totals, because each can be the only one that the person chose.
 *  `action` is what choosing it does once there is something to open. */
function costValue(statistics: HeaderStatistics | undefined, cost: CostAmount, none: string, action: HeaderReadingAction | undefined): HeaderReadingValue {
  const unknown = `${cost.mark}$…`
  if (statistics === undefined) return nothing(none, zeroText(cost))
  const opens = action === undefined ? {} : { action }
  if (statistics.loading) return { ...nothing(LOADING, unknown), state: LOADING, ...opens }
  const { priceUnavailable, updating } = statistics
  const text = costText(cost, statistics)
  const reading = text ? plain(text) : nothing(cost.usd(statistics) > 0 ? "less than a cent" : none, priceUnavailable ? unknown : zeroText(cost))
  const priced: HeaderReadingValue = priceUnavailable
    // Without a price, no amount does not mean that nothing was spent.
    ? { ...reading, words: text ? `${text}, ${PRICE_UNAVAILABLE}` : PRICE_UNAVAILABLE, remarks: [PRICE_UNAVAILABLE] }
    : reading
  return recalculated(text || priceUnavailable || updating ? { ...priced, ...opens } : priced, updating)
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
    select: ({ statistics }) => statistics !== undefined && statistics.elapsedMs >= 1000
      ? recalculated(plain(formatClock(statistics.elapsedMs)), statistics.elapsedUpdating)
      : nothing("no work yet", formatClock(0)),
  },
  {
    id: "token-speed", label: "Token speed",
    select: ({ statistics, hostCommand }) => {
      const average = statistics?.averageGenerationTokensPerSecond
      if (statistics === undefined || average === undefined) return nothing("not measured yet", "… tok/s")
      const action = hostCommand("sessionStatistics")
      return recalculated({ ...plain(`${Math.round(average)} tok/s`), ...(action === undefined ? {} : { action }) }, statistics.updating)
    },
  },
  {
    id: "project", label: "Project",
    select: ({ surface, project }) => {
      if (surface === "webview") return BESIDE_THE_TITLE
      return project === undefined ? nothing("not known yet", "project") : plain(project)
    },
  },
  {
    id: "branch", label: "Branch",
    select: ({ surface, branch }) => {
      if (surface === "webview") return BESIDE_THE_TITLE
      return branch === undefined ? nothing("not on a branch", "no branch") : plain(branch)
    },
  },
] as const satisfies readonly HeaderReading[]

export type KernelHeaderReadingId = (typeof KERNEL_HEADER_READINGS)[number]["id"]
