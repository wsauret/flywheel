import type { UsageHourlySpend, UsageLedgerGroup, UsageQuotaAccounting as AuthorityQuotaAccounting, UsageRangeEntries } from "../../../infra/providers/llm/usage/usage-authority.js"
import { availableSubscriptionUsageResetCredits } from "../../../infra/providers/llm/usage/subscription-usage.js"
import type { SubscriptionUsageHistoryEntry } from "../../../infra/providers/llm/usage/subscription-usage-store-codec.js"
import { subscriptionSpendAccountCorrelationId } from "../../../protocol/auth/subscription-spend-consent-protocol-types.js"
import type { SubscriptionUsageMetric, SubscriptionUsageSpendSource } from "../../../infra/providers/llm/usage/subscription-usage.js"
import { accountLogins } from "../../../protocol/modules/subscription-usage.js"
import type { UsageAccountSource, UsageAccountsResult, UsageHistoryResult, UsageHistorySource, UsageModelSummary, UsageProtocolMetadata, UsageQuotaAccounting, UsageSpendPoint, UsageSpendResult, UsageSpendSource, UsageSubscriptionObservation, UsageTokens } from "../../../protocol/modules/subscription-usage.js"

interface CurrentUsageAccountBase {
  readonly providerId: string
  readonly instanceId: string
  readonly identity?: string
  readonly label?: string
}

interface CurrentUsageObservation {
  readonly plan?: string
  readonly tier?: string
  readonly providerStatus: "ok" | "warning" | "exhausted" | "unknown"
  readonly observedAtMs: number
  /** No check has confirmed the reading for the present accounts yet. */
  readonly checking?: true
  readonly readerGeneration: number
  readonly metrics: readonly SubscriptionUsageMetric[]
  readonly spendSources: readonly SubscriptionUsageSpendSource[]
  readonly resetCredits?: import("../../../infra/providers/llm/usage/subscription-usage.js").SubscriptionUsageResetCredits
}

type ObservedCurrentUsageAccount = CurrentUsageAccountBase & CurrentUsageObservation
export type CurrentUsageAccount =
  | (ObservedCurrentUsageAccount & { readonly state: "supported" })
  | (ObservedCurrentUsageAccount & { readonly state: "stale"; readonly message?: string })
  | (ObservedCurrentUsageAccount & { readonly state: "failure"; readonly observation: "retained"; readonly message: string })
  | (CurrentUsageAccountBase & { readonly state: "failure"; readonly observation: "absent"; readonly message: string })
  | (CurrentUsageAccountBase & { readonly state: "pending" })
  | (CurrentUsageAccountBase & { readonly state: "unsupported"; readonly message?: string })
  | (CurrentUsageAccountBase & { readonly state: "identity-unavailable"; readonly message?: string })
  | (CurrentUsageAccountBase & { readonly state: "expired-auth"; readonly message: string })

export interface CurrentUsageObservationSet extends UsageProtocolMetadata {
  readonly accounts: readonly CurrentUsageAccount[]
}

export interface UsageHistoryObservation {
  readonly range: UsageHistoryResult["range"]
  readonly startMs: number
  readonly endMs: number
  readonly accounts: ReadonlyArray<Omit<UsageHistoryResult["sources"][number], "sourceId" | "kind" | "label" | "samples" | "spend"> & {
    readonly instanceId: string
    readonly identity?: string
    readonly label?: string
    readonly samples: readonly SubscriptionUsageHistoryEntry[]
  }>
}

export interface MeteredUsageSource {
  readonly kind: "metered"
  readonly sourceId: string
  readonly providerId: string
  readonly label: string
  readonly spendMode: "direct_api" | "aggregator"
  /** Masked key hint, so the Usage view names which key a profile holds. */
  readonly identity?: string
}

interface ActiveSubscriptionSource {
  readonly kind: "subscription"
  readonly sourceId: string
  readonly providerId: string
  readonly instanceId: string
  readonly label: string
  readonly identity?: string
  readonly account: CurrentUsageAccount
}

type ActiveUsageSource = ActiveSubscriptionSource | MeteredUsageSource

interface MutableSummary {
  attempts: number
  unmeasuredAttempts: number
  partialAttempts: number
  cacheComplete: boolean
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  estimatedBilledUsd: number
  includedValueUsd: number
  priceUnavailable: boolean
}

interface MutableSourceSummary extends MutableSummary {
  readonly sourceId: string
  readonly kind: UsageSpendSource["kind"]
  readonly providerId: string
  readonly label: string
  readonly active: boolean
  readonly spendModes: Set<UsageLedgerGroup["spendMode"]>
  readonly models: Map<string, MutableSummary>
}

const emptySummary = (): MutableSummary => ({ attempts: 0, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, estimatedBilledUsd: 0, includedValueUsd: 0, priceUnavailable: false })

/** Output already includes reasoning (ARCH-PROVIDERS-076), so the total leaves the reasoning breakdown out. */
function tokens(summary: Pick<MutableSummary, "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning">): UsageTokens {
  return { input: summary.input, output: summary.output, cacheRead: summary.cacheRead, cacheWrite: summary.cacheWrite, reasoning: summary.reasoning, total: summary.input + summary.output + summary.cacheRead + summary.cacheWrite }
}

function addGroup(summary: MutableSummary, group: UsageLedgerGroup): void {
  summary.attempts += group.attempts
  summary.unmeasuredAttempts += group.unmeasuredAttempts
  summary.partialAttempts += group.partialAttempts
  summary.cacheComplete &&= group.cacheComplete
  summary.input += group.inputTokens
  summary.output += group.outputTokens
  summary.cacheRead += group.cacheReadTokens
  summary.cacheWrite += group.cacheWriteTokens
  summary.reasoning += group.reasoningTokens
  summary.priceUnavailable ||= group.priceUnavailable
  if (group.classification === "real_spend") summary.estimatedBilledUsd += group.estimatedUsd
  else summary.includedValueUsd += group.estimatedUsd
}

function sortModels(models: Iterable<[string, MutableSummary]>): UsageModelSummary[] {
  return [...models].map(([model, summary]): UsageModelSummary => ({ model, attempts: summary.attempts, unmeasuredAttempts: summary.unmeasuredAttempts, partialAttempts: summary.partialAttempts, cacheComplete: summary.cacheComplete, tokens: tokens(summary), estimatedBilledUsd: summary.estimatedBilledUsd, includedValueUsd: summary.includedValueUsd, priceUnavailable: summary.priceUnavailable })).toSorted((left, right) =>
    (right.estimatedBilledUsd + right.includedValueUsd) - (left.estimatedBilledUsd + left.includedValueUsd)
    || right.tokens.total - left.tokens.total
    || left.model.localeCompare(right.model))
}

/** Whether a usage account is this metered key's balance reading: the
 *  service names that account by the key's lineage, which is the source id. */
function readsKey(source: MeteredUsageSource, account: Pick<CurrentUsageAccount, "providerId" | "instanceId">): boolean {
  return source.providerId === account.providerId && source.sourceId === account.instanceId
}

function isMeteredAccount(account: Pick<CurrentUsageAccount, "providerId" | "instanceId">, metered: readonly MeteredUsageSource[]): boolean {
  return metered.some((source) => readsKey(source, account))
}

/** What every projection reads to name its active sources: the current subscription accounts, the metered keys,
 *  and the provider names that label an account without one. */
interface UsageSourceInputs {
  readonly current: CurrentUsageObservationSet
  readonly metered: readonly MeteredUsageSource[]
  readonly providerDisplayName: (providerId: string) => string
}

function activeSources(profileId: string, { current, metered, providerDisplayName }: UsageSourceInputs) {
  const subscriptions = current.accounts.filter((account) => !isMeteredAccount(account, metered)).map((account) => ({
    kind: "subscription" as const,
    sourceId: subscriptionSpendAccountCorrelationId(profileId, account.providerId, account.instanceId),
    providerId: account.providerId,
    instanceId: account.instanceId,
    label: account.label || providerDisplayName(account.providerId),
    ...(account.identity === undefined ? {} : { identity: account.identity }),
    account,
  }))
  // Number before filtering by spend range so the same account keeps its number in all three views.
  return namedSources<ActiveUsageSource>([...subscriptions, ...metered])
}

function namedSources<T extends { readonly sourceId: string; readonly label: string }>(sources: readonly T[]) {
  const named = new Map(sources.map((source) => [source.sourceId, source]))
  const groups = Map.groupBy(sources, (source) => source.label)
  for (const [label, group] of groups) {
    if (group.length === 1) continue
    let number = 1
    for (const source of group) {
      while (groups.has(`${label} ${number}`)) number++
      named.set(source.sourceId, { ...source, label: `${label} ${number++}` })
    }
  }
  return named
}

function entrySource(entry: UsageLedgerGroup, profileId: string, active: ReadonlyMap<string, ActiveUsageSource>, providerDisplayName: (providerId: string) => string): Pick<MutableSourceSummary, "sourceId" | "kind" | "providerId" | "label" | "active"> {
  const { providerId } = entry
  if (entry.instanceId !== undefined) {
    const sourceId = subscriptionSpendAccountCorrelationId(profileId, providerId, entry.instanceId)
    const activeSource = active.get(sourceId)
    return { sourceId, kind: activeSource?.kind ?? "subscription", providerId, label: activeSource?.label ?? providerDisplayName(providerId), active: activeSource !== undefined }
  }
  const activeSource = active.get(entry.credentialLineage)
  return { sourceId: entry.credentialLineage, kind: "metered", providerId, label: activeSource?.label ?? providerDisplayName(providerId), active: activeSource !== undefined }
}

function period(range: UsageHistoryResult["range"], entries: UsageRangeEntries, trackingStart: string, incomplete: boolean) {
  const startMs = Date.parse(entries.start)
  const endMs = Date.parse(entries.end)
  const trackingStartMs = Date.parse(trackingStart)
  return { range, startMs, endMs, trackingStartMs, partial: trackingStartMs > startMs, incomplete }
}

export function projectUsageSpend(input: UsageSourceInputs & {
  readonly metadata: UsageProtocolMetadata
  readonly range: UsageHistoryResult["range"]
  readonly entries: UsageRangeEntries
  readonly trackingStart: string
  readonly incomplete: boolean
}): UsageSpendResult {
  const active = activeSources(input.metadata.profileId, input)
  const logins = accountLogins(active.values())
  const summaries = new Map<string, MutableSourceSummary>()
  for (const entry of input.entries.groups) {
    const source = entrySource(entry, input.metadata.profileId, active, input.providerDisplayName)
    let summary = summaries.get(source.sourceId)
    if (summary === undefined) {
      summary = { ...emptySummary(), ...source, spendModes: new Set(), models: new Map() }
      summaries.set(source.sourceId, summary)
    }
    addGroup(summary, entry)
    summary.spendModes.add(entry.spendMode)
    let model = summary.models.get(entry.model)
    if (model === undefined) { model = emptySummary(); summary.models.set(entry.model, model) }
    addGroup(model, entry)
  }
  const sorted = [...summaries.values()].toSorted((left, right) => Number(right.active) - Number(left.active) || left.label.localeCompare(right.label) || left.sourceId.localeCompare(right.sourceId))
  const inactive = namedSources(sorted.filter((summary) => !summary.active))
  const sources = sorted.map((summary): UsageSpendSource => {
    return {
      ...logins.get(summary.sourceId),
      kind: summary.kind, providerId: summary.providerId, sourceId: summary.sourceId, label: inactive.get(summary.sourceId)?.label ?? summary.label, active: summary.active, spendModes: [...summary.spendModes].toSorted(), attempts: summary.attempts,
      unmeasuredAttempts: summary.unmeasuredAttempts, partialAttempts: summary.partialAttempts, cacheComplete: summary.cacheComplete,
      tokens: tokens(summary), estimatedBilledUsd: summary.estimatedBilledUsd, includedValueUsd: summary.includedValueUsd,
      priceUnavailable: summary.priceUnavailable, models: sortModels(summary.models),
    }
  })
  return {
    kind: "usage.spend", ...input.metadata, ...period(input.range, input.entries, input.trackingStart, input.incomplete),
    estimatedBilledUsd: sources.reduce((total, source) => total + source.estimatedBilledUsd, 0),
    includedValueUsd: sources.reduce((total, source) => total + source.includedValueUsd, 0), sources,
  }
}

function quotaAccounting(value: AuthorityQuotaAccounting | undefined): UsageQuotaAccounting {
  if (value === undefined || value.state !== "available") return value ?? { state: "window-unavailable" }
  return { state: "available", windows: value.windows.map((window) => window.state === "window-unavailable" ? window : ({ state: "available", metricKey: window.metricKey, startMs: window.startMs, endMs: window.endMs, trackingStartMs: window.trackingStartMs, partial: window.partial, attempts: window.attempts, unmeasuredAttempts: window.unmeasuredAttempts, partialAttempts: window.partialAttempts, cacheComplete: window.cacheComplete, tokens: tokens({ input: window.inputTokens, output: window.outputTokens, cacheRead: window.cacheReadTokens, cacheWrite: window.cacheWriteTokens, reasoning: window.reasoningTokens }), includedValueUsd: window.includedValueUsd, priceUnavailable: window.priceUnavailable })) }
}

type MetricDetail = (providerId: string, metricKey: string) => boolean

/** Stamps the provider's own classification on each metric the wire carries,
 *  so a client hides provider detail without knowing which provider it is. */
function withDetail(metrics: readonly SubscriptionUsageMetric[], providerId: string, metricDetail: MetricDetail): readonly SubscriptionUsageMetric[] {
  return metrics.map((metric) => metricDetail(providerId, metric.metricKey) ? { ...metric, detail: true as const } : metric)
}

function observation(account: CurrentUsageAccount, metricDetail: MetricDetail): UsageSubscriptionObservation {
  if (account.state === "failure" && account.observation === "absent") return { state: "failure", message: account.message }
  if (account.state === "pending") return { state: "pending" }
  if (account.state === "unsupported" || account.state === "identity-unavailable" || account.state === "expired-auth") return { state: account.state, ...("message" in account && account.message !== undefined ? { message: account.message } : {}) }
  const observed = {
    ...(account.plan === undefined ? {} : { plan: account.plan }), ...(account.tier === undefined ? {} : { tier: account.tier }),
    providerStatus: account.providerStatus, observedAtMs: account.observedAtMs, metrics: withDetail(account.metrics, account.providerId, metricDetail), spendSources: account.spendSources,
    ...(account.checking === undefined ? {} : { checking: account.checking }),
  }
  if (account.state === "supported") return { ...observed, state: "supported" }
  if (account.state === "stale") return { ...observed, state: "stale", ...(account.message === undefined ? {} : { message: account.message }) }
  return { ...observed, state: "failure", message: account.message }
}

export function projectUsageAccounts(input: UsageSourceInputs & {
  readonly metricDetail: MetricDetail
  readonly quotaBySource: ReadonlyMap<string, AuthorityQuotaAccounting>
  /** Flywheel's monthly cap per provider id, applied to that provider's pooled allowance metric. */
  readonly allowanceCaps: ReadonlyMap<string, number>
  readonly activity: UsageSpendResult | undefined
}): UsageAccountsResult {
  const active = activeSources(input.current.profileId, input)
  const activityBySource = new Map(input.activity?.sources.map((source) => [source.sourceId, source]))
  const activity = (sourceId: string) => {
    if (input.activity === undefined) return { state: "ledger-unavailable" as const }
    const source = activityBySource.get(sourceId)
    return {
      state: "available" as const,
      startMs: input.activity.startMs, endMs: input.activity.endMs, trackingStartMs: input.activity.trackingStartMs,
      partial: input.activity.partial, incomplete: input.activity.incomplete,
      attempts: source?.attempts ?? 0, unmeasuredAttempts: source?.unmeasuredAttempts ?? 0, partialAttempts: source?.partialAttempts ?? 0, cacheComplete: source?.cacheComplete ?? true,
      tokens: source?.tokens ?? tokens(emptySummary()),
      estimatedBilledUsd: source?.estimatedBilledUsd ?? 0, includedValueUsd: source?.includedValueUsd ?? 0,
      priceUnavailable: source?.priceUnavailable ?? false,
    }
  }
  const sources = Array.from(active.values(), (source): UsageAccountSource => {
    if (source.kind === "subscription") {
      const resets = "resetCredits" in source.account ? source.account.resetCredits : undefined
      const credits = availableSubscriptionUsageResetCredits(resets).map(({ expiresAtMs, title, description }) => ({
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
      }))
      const pooled = ("metrics" in source.account ? source.account.metrics : []).find((metric) => metric.allowanceMode === "pooled")
      const cap = input.allowanceCaps.get(source.providerId)
      return { kind: "subscription" as const, ...(source.account.identity === undefined ? {} : { identity: source.account.identity }), ...(pooled === undefined || cap === undefined ? {} : { allowanceCap: { metricKey: pooled.metricKey, value: cap } }), sourceId: source.sourceId, providerId: source.providerId, label: source.label, active: true as const, activity: activity(source.sourceId), quotaAccounting: quotaAccounting(input.quotaBySource.get(source.sourceId)), observation: observation(source.account, input.metricDetail), ...(resets === undefined ? {} : { bankedResets: { availableCount: resets.availableCount, credits } }) }
    }
    const balance = input.current.accounts.find((account) => readsKey(source, account))
    return { ...source, active: true, activity: activity(source.sourceId), ...(balance === undefined ? {} : { observation: observation(balance, input.metricDetail) }) }
  })
  const { accounts: _accounts, ...metadata } = input.current
  return { kind: "usage.accounts", ...metadata, sources }
}

/** Gives `answer`, which was made without the ledger, the activity and quota accounting of `last`, the newest answer that
 *  had it. A source that `last` does not state for the same identity stays `ledger-unavailable`. */
export function holdLedgerParts(answer: UsageAccountsResult, last: UsageAccountsResult): UsageAccountsResult {
  const lastBySource = new Map(last.sources.map((source) => [source.sourceId, source]))
  return {
    ...answer, ledgerHeldFrom: last.asOf,
    sources: answer.sources.map((source): UsageAccountSource => {
      const kept = lastBySource.get(source.sourceId)
      if (kept === undefined || kept.identity !== source.identity) return source
      return source.kind === "subscription" && kept.kind === "subscription"
        ? { ...source, activity: kept.activity, quotaAccounting: kept.quotaAccounting }
        : { ...source, activity: kept.activity }
    }),
  }
}

/** Spend by hour for every source of the range, keyed by source id. */
function spendPointsBySource(spend: UsageHourlySpend, profileId: string, active: ReadonlyMap<string, ActiveUsageSource>, providerDisplayName: (providerId: string) => string): ReadonlyMap<string, readonly UsageSpendPoint[]> {
  const hours = new Map<string, Map<number, { billedUsd: number; includedUsd: number }>>()
  for (const group of spend.groups) {
    const source = entrySource(group, profileId, active, providerDisplayName)
    let bySource = hours.get(source.sourceId)
    if (bySource === undefined) { bySource = new Map(); hours.set(source.sourceId, bySource) }
    let hour = bySource.get(group.hourStartMs)
    if (hour === undefined) { hour = { billedUsd: 0, includedUsd: 0 }; bySource.set(group.hourStartMs, hour) }
    if (group.classification === "real_spend") hour.billedUsd += group.estimatedUsd
    else hour.includedUsd += group.estimatedUsd
  }
  return new Map([...hours].map(([sourceId, bySource]) => [sourceId, [...bySource].toSorted(([left], [right]) => left - right).map(([hourStartMs, totals]) => ({ hourStartMs, ...totals }))]))
}

/** The history result: every subscription account's samples, and every
 *  active source's spend by hour, so a metered key has a history too. */
export function projectUsageHistory(input: UsageSourceInputs & { readonly metadata: UsageProtocolMetadata; readonly history: UsageHistoryObservation; readonly spend: UsageHourlySpend | undefined; readonly metricDetail: MetricDetail }): UsageHistoryResult {
  const profileId = input.metadata.profileId
  const active = activeSources(profileId, input)
  const logins = accountLogins(active.values())
  const spend = input.spend === undefined ? new Map<string, readonly UsageSpendPoint[]>() : spendPointsBySource(input.spend, profileId, active, input.providerDisplayName)
  const subscriptions = input.history.accounts.filter((account) => !isMeteredAccount(account, input.metered)).map(({ providerId, instanceId, identity: _identity, label, samples, latest, peak, ...account }): UsageHistorySource => {
    const sourceId = subscriptionSpendAccountCorrelationId(profileId, providerId, instanceId)
    const source = active.get(sourceId)
    const current = source?.kind === "subscription" && "metrics" in source.account ? source.account.metrics : []
    const names = new Map(current.map(metric => [metric.metricKey, metric.label]))
    return {
      ...account, ...logins.get(sourceId), sourceId, kind: "subscription", providerId,
      label: source?.label ?? (label || input.providerDisplayName(providerId)),
      samples: samples.map(({ providerId: _providerId, instanceId: _instanceId, readerGeneration: _readerGeneration, ...sample }) => ({ ...sample, metrics: withDetail(sample.metrics, providerId, input.metricDetail) })),
      latest: withDetail(latest, providerId, input.metricDetail).map(metric => ({ ...metric, label: names.get(metric.metricKey) ?? metric.label })),
      peak: withDetail(peak, providerId, input.metricDetail),
      spend: spend.get(sourceId) ?? [],
    }
  })
  const metered = [...active.values()].filter(source => source.kind === "metered").map(({ sourceId, providerId, label }): UsageHistorySource => ({ ...logins.get(sourceId), sourceId, kind: "metered", providerId, label, spendSources: [], count: 0, samples: [], latest: [], peak: [], resetMarkers: [], spend: spend.get(sourceId) ?? [] }))
  return { kind: "usage.history", ...input.metadata, range: input.history.range, startMs: input.history.startMs, endMs: input.history.endMs, sources: [...subscriptions, ...metered] }
}
