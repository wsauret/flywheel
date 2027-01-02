import { reportedUsageFraction } from "../../../infra/providers/llm/usage/subscription-usage.js"
import { MONEY_SPENT } from "../../session/budget-protocol-types.js"
import { formatUsd, type UsageAccountSource, type UsageHistorySource, type UsageSubscriptionObservation } from "../subscription-usage.js"

/** What a provider reports about an account's usage windows and balances, as every client reads it: the share, words and
 *  color of one window, the window that heads an account row, and the history charts. Pure readings of the results that
 *  `../subscription-usage.ts` declares. */

type UsageMetric = UsageHistorySource["latest"][number]
type Value = NonNullable<UsageMetric["used"]>

type UsageSeriesTone = "warn" | "error"

/** A window the provider classified as detail most readers never need; both
 *  clients hide it until asked. */
export function isDetailWindow(metric: Pick<UsageMetric, "detail">): boolean {
  return metric.detail === true
}

/** The total for a native count reading: the provider's matching limit, else the local cap. */
export function usageCountTotal(metric: UsageMetric, cap: number | undefined): number | undefined {
  if (metric.used?.kind !== "count") return undefined
  return metric.limit?.kind === "count" && metric.limit.unit === metric.used.unit ? metric.limit.value : cap
}

/** How much of a metric is used, between 0 and 1, from whichever pair the
 *  provider reported, else against a cap of Flywheel's own; nothing when
 *  neither gives a usable pair. */
export function usageFraction(metric: UsageMetric, cap: number | undefined): number | undefined {
  return reportedUsageFraction(metric) ?? (cap !== undefined && cap > 0 && metric.used?.kind === "count" ? Math.min(1, metric.used.value / cap) : undefined)
}

/** The time until a usage window resets, as every usage surface words it:
 *  whole hours below two days, then whole days, both rounded up. Undefined
 *  once the reset time has come. */
export function usageResetSpan(resetAtMs: number, now: number): string | undefined {
  if (resetAtMs <= now) return undefined
  const hours = Math.ceil((resetAtMs - now) / 3_600_000)
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"}`
  return `${Math.ceil(hours / 24)} days`
}

function windowResetAt({ timing }: UsageMetric): number | undefined {
  return timing.kind === "exact" ? timing.endMs : timing.resetAtMs
}

/** When a metric's window resets, as Usage shows it on every client. */
export function usageResetText(metric: UsageMetric, now: number): string | undefined {
  const resetAtMs = windowResetAt(metric)
  if (resetAtMs === undefined) return metric.timing.kind === "unavailable" && metric.timing.resetId ? `Reset: ${metric.timing.resetId}` : undefined
  const span = usageResetSpan(resetAtMs, now)
  return span === undefined ? "Reset due" : `Resets in ${span}`
}

/** Formats a bounded share as a whole percentage without rounding a partial reading to full. */
export function formatUsagePercent(fraction: number): string {
  const rounded = Math.round(fraction * 100)
  return rounded === 100 && fraction < 1 ? "<100%" : `${rounded}%`
}

/** Format a reported value with its unit, in the same units as the usage history. */
export function formatUsageValue(value: Value): string {
  switch (value.kind) {
    case "percentage":
      return formatUsagePercent(value.value)
    case "money":
      return value.value.toLocaleString("en-US", { style: "currency", currency: value.currency })
    case "count":
      return `${value.value.toLocaleString("en-US")} ${value.unit}`
  }
}

/** A window's reading in words: its fraction when one is known, else the
 *  value the provider sent. */
function latestReading(metric: UsageMetric): string {
  const fraction = usageFraction(metric, undefined)
  if (fraction !== undefined) return `${formatUsagePercent(fraction)} used`
  if (metric.used !== undefined && metric.limit !== undefined) return `${formatUsageValue(metric.used)} of ${formatUsageValue(metric.limit)}`
  if (metric.remaining !== undefined) return `${formatUsageValue(metric.remaining)} left`
  if (metric.used !== undefined) return `${formatUsageValue(metric.used)} used`
  return "No reading"
}

/** Colors one window from its own reading, never from the account's status, which another window can set. */
export function usageWindowTone(metric: UsageMetric, fraction: number | undefined): UsageSeriesTone | undefined {
  if (metric.providerStatus === "exhausted" || fraction === 1) return "error"
  if (metric.providerStatus === "warning") return "warn"
  return undefined
}

/** Only a matching allowance cap applies to this metric. */
export function capFor(source: UsageAccountSource, metric: UsageMetric): number | undefined {
  return source.kind === "subscription" && source.allowanceCap?.metricKey === metric.metricKey ? source.allowanceCap.value : undefined
}

/** Credit Flywheel only for a cap that supplies the missing provider total. */
export function capNote(metric: UsageMetric, cap: number | undefined): string | undefined {
  return cap !== undefined && metric.used?.kind === "count" && usageCountTotal(metric, undefined) === undefined ? "Flywheel cap" : undefined
}

/** The window that a closed account row reads (PI-MODEL-124): the one with the highest used share among those that cover
 *  the whole account and have not reached their reset time. When all of them have, each one counts. An account that
 *  reports no account-wide window reads its first window. A window without a share ranks below every share, and the
 *  provider's order breaks ties. Undefined when the account reports no windows. */
export function headlineWindow(source: UsageAccountSource, now: number): UsageMetric | undefined {
  if (source.kind !== "subscription" || !("metrics" in source.observation)) return undefined
  const windows = source.observation.metrics.toSorted((left, right) => left.rank - right.rank)
  const accountWide = windows.filter((metric) => metric.scope.kind === "account")
  if (accountWide.length === 0) return windows[0]
  const running = accountWide.filter((metric) => (windowResetAt(metric) ?? Infinity) > now)
  const share = (metric: UsageMetric) => usageFraction(metric, capFor(source, metric)) ?? -1
  return (running.length > 0 ? running : accountWide).reduce((fullest, metric) => share(metric) > share(fullest) ? metric : fullest)
}

/** What an account that pays for each request says when its provider reports no balance. */
export const PAY_PER_USE = "Pay per use, no plan limit"

/** The prepaid balances an observation reports, in the provider's order: what
 *  is left of each funded balance, else one line saying none is left. Empty
 *  when the provider reported no prepaid balance. An account row shows the
 *  first line; the open account shows them all. */
export function prepaidBalances(observation: UsageSubscriptionObservation): readonly string[] {
  if (!("spendSources" in observation)) return []
  const prepaid = observation.spendSources.filter((source) => source.kind === "prepaid")
  const funded = prepaid.flatMap((source) => source.availability === "funded" && source.remaining !== undefined ? [`${formatUsageValue(source.remaining)} left`] : [])
  if (funded.length > 0) return funded
  return prepaid.some((source) => source.availability === "empty") ? ["No balance left"] : []
}

/** Usage history as every client draws it: one series per window the
 *  provider still reports that saw use in the range, and spend over the
 *  range as one more series. The web charts a series as a line and the
 *  terminal as a sparkline, from the same points, so a window that is
 *  worth showing on one client is worth showing on the other. */

interface HistoryPoint {
  readonly atMs: number
  readonly fraction: number
}

/** One window's use over a range: a point per hourly sample that carried a
 *  usable reading, the provider's resets inside the range, and the latest and
 *  peak readings as the person reads them. */
export interface HistorySeries {
  readonly metricKey: string
  readonly label: string
  readonly points: readonly HistoryPoint[]
  readonly resets: readonly number[]
  readonly latest: string
  readonly peak?: string
  readonly tone?: UsageSeriesTone
}

/** The windows a history source reports, over the range the result covers:
 *  the ones the provider named in its newest reading, because a key it has
 *  stopped using is a retired spelling, not a window, and among those the
 *  ones that saw any use in the range, because an untouched reserve window
 *  is an empty chart. The first window stays whatever it saw, so a source is
 *  never blank. */
export function historySeries(source: UsageHistorySource, showDetail: boolean): readonly HistorySeries[] {
  const current = new Set(source.samples.at(-1)?.metrics.map((metric) => metric.metricKey) ?? source.latest.map((metric) => metric.metricKey))
  const peakOf = (key: string) => {
    const peak = source.peak.find((candidate) => candidate.metricKey === key)
    return peak === undefined ? undefined : usageFraction(peak, undefined)
  }
  return source.latest
    .filter((metric) => current.has(metric.metricKey) && (showDetail || !isDetailWindow(metric)))
    .toSorted((left, right) => left.rank - right.rank)
    .filter((metric, index) => index === 0 || (peakOf(metric.metricKey) ?? 0) > 0)
    .map((metric): HistorySeries => {
      const points = source.samples.flatMap((sample): HistoryPoint[] => {
        const reading = sample.metrics.find((candidate) => candidate.metricKey === metric.metricKey)
        const fraction = reading === undefined ? undefined : usageFraction(reading, undefined)
        return fraction === undefined ? [] : [{ atMs: sample.hourStartMs, fraction }]
      })
      const fraction = usageFraction(metric, undefined)
      const peakFraction = peakOf(metric.metricKey)
      const seriesTone = usageWindowTone(metric, fraction)
      return {
        metricKey: metric.metricKey,
        label: metric.label,
        points,
        resets: source.resetMarkers.flatMap((marker) => (marker.metricName === metric.metricKey && marker.resetAtMs !== undefined ? [marker.resetAtMs] : [])),
        latest: latestReading(metric),
        ...(peakFraction === undefined ? {} : { peak: `${formatUsagePercent(peakFraction)} peak` }),
        ...(seriesTone === undefined ? {} : { tone: seriesTone }),
      }
    })
}

/** Spend over the range as a series: the billed total climbing hour by hour
 *  for a metered key, and for a subscription only when something was billed
 *  beyond the plan, since its windows already show the plan's use. Nothing
 *  when nothing was billed, so the client can say so instead. */
export function spendSeries(source: UsageHistorySource, startMs: number): readonly HistorySeries[] {
  const billed = source.spend.reduce((total, point) => total + point.billedUsd, 0)
  if (billed <= 0) return []
  let running = 0
  const points = source.spend.map((point): HistoryPoint => ({ atMs: point.hourStartMs, fraction: (running += point.billedUsd) / billed }))
  return [{
    metricKey: "spend",
    label: MONEY_SPENT.label,
    points: [{ atMs: startMs, fraction: 0 }, ...points],
    resets: [],
    latest: `${formatUsd(billed)} in range`,
  }]
}
