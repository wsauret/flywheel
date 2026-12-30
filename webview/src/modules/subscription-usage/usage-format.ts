import { AUTH_READINGS } from "../../../../src/protocol/client/auth/auth-status-state.js"
import type { RuntimeAuthView } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import { capFor, capNote, consentStatus, formatUsageValue, formatUsagePercent, isDetailWindow, prepaidBalances, usageCountTotal, usageFraction, usageResetText, usageWindowTone, type UsageAccountSource, type UsageHistorySource } from "../../../../src/protocol/modules/subscription-usage.js"
import { firstReadWords } from "../../../../src/protocol/runtime/reading.js"

/** Usage, in words a sheet can show.
 *
 *  Providers report what is left in their own vocabulary (different metric
 *  names, different units, some with a limit and some only with a fraction),
 *  so the rendering says what the provider said rather than normalising it
 *  into a shape that would misreport at least one of them. Everything here is
 *  a pure projection of protocol results, so it is testable without a sheet.
 *
 *  The sheet follows the terminal's usage modal: one compact reading per
 *  account in the list, and the open account's allowance, banked reset, and
 *  Flywheel activity beneath it. */

/** The metric wire shape, named off the protocol result that carries it. */
type UsageMetric = UsageHistorySource["latest"][number]
type Subscription = Extract<UsageAccountSource, { kind: "subscription" }>

type UsageTone = "warn" | "error"

/** One fact as a row: a short reading sits in the value column; a long one
 *  goes under the label as detail, where it can wrap. */
export interface UsageLine {
  readonly label: string
  readonly value?: string
  readonly detail?: string
  readonly tone?: UsageTone
}

/** A metric reported the way the provider reported it. A used/limit pair reads
 *  as a fraction; a bare `usedFraction` reads as a percentage; anything else
 *  reads as whatever single value arrived. Inventing the missing half of a pair
 *  would put a number in front of someone that no provider ever sent. */
export function describeMetric(metric: UsageMetric): string {
  if (metric.used !== undefined && metric.limit !== undefined) return `${metric.label} ${formatUsageValue(metric.used)}/${formatUsageValue(metric.limit)}`
  if (metric.usedFraction !== undefined) return `${metric.label} ${formatUsagePercent(metric.usedFraction)}`
  if (metric.remaining !== undefined) return `${metric.label} ${formatUsageValue(metric.remaining)} left`
  if (metric.used !== undefined) return `${metric.label} ${formatUsageValue(metric.used)} used`
  return metric.label
}

/** A metric's reading against its total: the provider's limit in the same
 *  unit, else Flywheel's cap, else whatever the provider said. */
function metricReading(metric: UsageMetric, cap: number | undefined, fraction: number | undefined): string {
  if (fraction !== undefined) return `${formatUsagePercent(fraction)} used`
  if (metric.used?.kind === "count") {
    const total = usageCountTotal(metric, cap)
    if (total !== undefined) return `${metric.used.value.toLocaleString()} of ${total.toLocaleString()}`
  }
  return describeMetric(metric).slice(metric.label.length).trim() || "No reading"
}

function observedMetrics(source: UsageAccountSource): readonly UsageMetric[] {
  return source.kind === "subscription" && "metrics" in source.observation ? source.observation.metrics.toSorted((left, right) => left.rank - right.rank) : []
}

/** How many of a provider's windows are detail windows, which hide until asked for. */
export function detailWindowCount(metrics: readonly UsageMetric[]): number {
  return metrics.filter((metric) => isDetailWindow(metric)).length
}

export function detailMetricCount(source: UsageAccountSource): number {
  return detailWindowCount(observedMetrics(source))
}

function joined(parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part.length > 0).join(" · ")
}

export interface AccountStatus {
  readonly text: string
  readonly tone?: UsageTone
}

/** Why an account has no reading, in two or three words for a list row. */
function stateStatus(observation: Subscription["observation"]): AccountStatus {
  switch (observation.state) {
    case "pending": return { text: firstReadWords() }
    case "unsupported": return { text: "Not reported" }
    case "identity-unavailable": return { text: "Account unknown" }
    case "expired-auth": return { text: AUTH_READINGS.expired.text, tone: "warn" }
    case "stale": return { text: "Stale reading", tone: "warn" }
    case "failure": return { text: "Reading failed", tone: "error" }
    default: return { text: "No reading" }
  }
}

function observedTone(observation: Extract<Subscription["observation"], { metrics: unknown }>): UsageTone | undefined {
  return observation.providerStatus === "exhausted" ? "error" : observation.providerStatus === "warning" || observation.state !== "supported" ? "warn" : undefined
}

/** The one reading a list row carries: how much of the first window is
 *  used, else why there is no reading. A banked reset is the open account's
 *  business, so every subscription row reads the same way. A metered key has
 *  no allowance: its reading is the balance its provider reports, if any. */
export function accountStatus(source: UsageAccountSource): AccountStatus {
  if (source.kind === "metered") {
    const observation = source.observation
    if (observation === undefined) return { text: "Pay per use" }
    if (!("metrics" in observation)) return stateStatus(observation)
    const tone = observedTone(observation)
    return { text: prepaidBalances(observation)[0] ?? "Pay per use", ...(tone === undefined ? {} : { tone }) }
  }
  const observation = source.observation
  const [first] = observedMetrics(source)
  if (!("metrics" in observation) || first === undefined) return stateStatus(observation)
  const cap = capFor(source, first)
  const fraction = usageFraction(first, cap)
  const tone = observation.state === "supported" ? usageWindowTone(first, fraction, observation.providerStatus) : stateStatus(observation).tone
  return { text: metricReading(first, cap, fraction), ...(tone === undefined ? {} : { tone }) }
}

/** What sits under an account's name: its plan, who it is signed in as, and
 *  whether paid use is allowed. Never an internal account id. */
export function accountSubtitle(source: UsageAccountSource, auth: RuntimeAuthView | undefined, showLogin = true): string | undefined {
  const login = showLogin ? source.identity : undefined
  if (source.kind === "metered") return joined([source.spendMode === "direct_api" ? "Direct API" : "Aggregator", login])
  const observation = source.observation
  const plan = "plan" in observation ? [observation.plan, observation.tier].filter(Boolean).join(" ") : ""
  return joined([plan, login, consentStatus(auth, source.providerId, source.sourceId)]) || undefined
}

/** The provider's own words for a reading that is stale or failed, shown
 *  above the allowance or the balance so it is read with that in mind. */
export function providerNotice(source: UsageAccountSource): UsageLine | undefined {
  const observation = source.observation
  if (observation === undefined || observation.state === "supported") return undefined
  if (observation.state === "stale") return { label: "Stale reading", ...(observation.message === undefined ? {} : { detail: observation.message }), tone: "warn" }
  if (observation.state === "failure") return { label: "Reading failed", detail: observation.message, tone: "error" }
  const status = stateStatus(observation)
  return { label: status.text, ...("message" in observation && observation.message !== undefined ? { detail: observation.message } : {}), ...(status.tone === undefined ? {} : { tone: status.tone }) }
}

/** Every prepaid balance a metered key's provider reports, one line each, in
 *  the provider's colour. Empty for a key whose provider reports none. */
export function prepaidBalanceLines(source: UsageAccountSource): readonly UsageLine[] {
  if (source.kind !== "metered" || source.observation === undefined || !("metrics" in source.observation)) return []
  const tone = observedTone(source.observation)
  return prepaidBalances(source.observation).map((label) => ({ label, ...(tone === undefined ? {} : { tone }) }))
}

/** One metric as a bar: its reading, how full it is, when it resets, and the cap it reads against. */
export interface MetricBar {
  readonly metricKey: string
  readonly label: string
  readonly reading: string
  readonly fraction?: number
  readonly note?: string
  readonly tone?: UsageTone
}

type ProviderStatus = UsageHistorySource["providerStatus"]

function barFor(metric: UsageMetric, cap: number | undefined, now: number, status: ProviderStatus): MetricBar {
  const fraction = usageFraction(metric, cap)
  const note = joined([usageResetText(metric, now), capNote(metric, cap)])
  const tone = usageWindowTone(metric, fraction, status)
  return {
    metricKey: metric.metricKey,
    label: metric.label,
    reading: metricReading(metric, cap, fraction),
    ...(fraction === undefined ? {} : { fraction }),
    ...(note.length === 0 ? {} : { note }),
    ...(tone === undefined ? {} : { tone }),
  }
}

export function metricBars(source: UsageAccountSource, now: number, showDetail: boolean): readonly MetricBar[] {
  if (source.kind !== "subscription" || !("metrics" in source.observation)) return []
  const status = source.observation.providerStatus
  return observedMetrics(source)
    .filter((metric) => showDetail || !isDetailWindow(metric))
    .map((metric) => barFor(metric, capFor(source, metric), now, status))
}
