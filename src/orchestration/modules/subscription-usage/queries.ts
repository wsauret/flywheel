import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js"
import type { UsageQuotaAccounting } from "../../../infra/providers/llm/usage/usage-authority.js"
import type { UsageAuthorityMetadata } from "../../../infra/providers/llm/usage/usage-authority-host.js"
import { localMonthBounds } from "../../../infra/providers/llm/usage/usage-authority-codec.js"
import type { SubscriptionUsageService } from "../../auth/provider-observations/subscription-usage-service.js"
import type { SubscriptionUsageServiceLease } from "../../auth/provider-observations/subscription-usage-service-pool.js"
import type { RuntimeAuthStatusScope } from "../../../protocol/auth/auth-status-protocol-types.js"
import { USAGE_LEDGER_UNAVAILABLE, type UsageAccountsResult, type UsageHistoryRange, type UsageHistoryResult, type UsageMutationResult, type UsageProtocolMetadata, type UsageSpendResult } from "../../../protocol/modules/subscription-usage.js"
import { subscriptionSpendAccountCorrelationId } from "../../../protocol/auth/subscription-spend-consent-protocol-types.js"
import { holdLedgerParts, projectUsageAccounts, projectUsageHistory, projectUsageSpend, type CurrentUsageAccount, type CurrentUsageObservationSet, type MeteredUsageSource, type UsageHistoryObservation } from "./usage-projection.js"
import { historyAccount } from "./usage-history.js"
import type { RuntimeConfigProjection } from "../../app-service/projections/runtime-config-projection.js"

/** What the accounts last got while the ledger answered, for the time in which it does not open. */
interface LastLedgerParts {
  readonly current: CurrentUsageObservationSet
  readonly answer: UsageAccountsResult
}

export interface UnifiedUsageDeps {
  readonly subscriptionUsage?: {
    acquireScope(scope: RuntimeAuthStatusScope): Promise<SubscriptionUsageServiceLease>
  }
  readonly meteredUsageSources?: (profile: SubscriptionUsageServiceLease["profile"]) => readonly MeteredUsageSource[]
  readonly usageProviderDisplayName?: (providerId: string) => string
  /** The enabled provider definitions, for each provider's own reading of its usage. */
  readonly providerDefinitions?: () => readonly AccessProviderDefinition[]
  readonly usageIncomplete?: (profileId: string) => Promise<boolean>
  readonly refreshSubscriptionSpendConsent?: (scope: RuntimeAuthStatusScope, service: SubscriptionUsageService) => Promise<void>
  readonly now?: () => number
  readonly config: Pick<RuntimeConfigProjection, "view">
}

/** The unified Usage reads and mutations the app service serves (ARCH-PROVIDERS-050, ARCH-PROTOCOL-041):
 *  one lease per scoped call, current observations reconciled against the
 *  generation, and the spend, accounts, and history projections over the
 *  profile ledger. */
export function createUnifiedUsage(deps: UnifiedUsageDeps) {
  const usageNow = deps.now ?? Date.now
  const usageAuthority = deps.subscriptionUsage
  /** A service that ends takes its parts with it. */
  const lastParts = new WeakMap<SubscriptionUsageService, LastLedgerParts>()

  async function withUsage<T>(scope: RuntimeAuthStatusScope, operation: (service: SubscriptionUsageService, profile: SubscriptionUsageServiceLease["profile"]) => Promise<T> | T): Promise<T> {
    if (!usageAuthority) throw new Error("Subscription usage is unavailable")
    const lease = await usageAuthority.acquireScope(scope)
    try {
      return await operation(lease.service, lease.profile)
    } finally {
      await lease.release()
    }
  }

  function usageGeneration(service: SubscriptionUsageService) {
    return service.generation()
  }

  /** What the profile's usage authority states of itself, or undefined while its database does not open. A request reads
   *  it before anything else, so a change that commits during the request leaves its result with the older revision, and
   *  the client reads again. */
  function statedAuthority(service: SubscriptionUsageService): Promise<UsageAuthorityMetadata | undefined> {
    return service.authority.call("metadata").catch(() => undefined)
  }

  /** The same for an answer that is nothing without the ledger. It rejects, so a client keeps what it read before. */
  async function requiredAuthority(service: SubscriptionUsageService): Promise<UsageAuthorityMetadata> {
    try {
      return await service.authority.call("metadata")
    } catch (cause) {
      throw new Error(`Usage ledger unavailable: ${errorMessage(cause)}`, { cause })
    }
  }

  /** What the last check of the present accounts published, or undefined until one ends. */
  function currentCheck(service: SubscriptionUsageService) {
    const published = service.snapshot()
    return published?.generation === usageGeneration(service)?.generation ? published : undefined
  }

  function protocolMetadata(service: SubscriptionUsageService, stated: UsageAuthorityMetadata | undefined, asOf: number, fallbackProfileId: string): UsageProtocolMetadata {
    const generation = usageGeneration(service)
    const profileId = service.snapshot()?.profileId ?? generation?.profileId ?? fallbackProfileId
    return { profileId, authorityIncarnation: stated?.incarnation ?? USAGE_LEDGER_UNAVAILABLE, revision: stated?.revision ?? 0, generation: generation?.generation ?? 0, asOf, ...(currentCheck(service) === undefined ? { checking: true as const } : {}) }
  }

  async function usageMetadata(service: SubscriptionUsageService, asOf: number, fallbackProfileId: string): Promise<UsageProtocolMetadata> {
    return protocolMetadata(service, await statedAuthority(service), asOf, fallbackProfileId)
  }

  const USAGE_CURRENT_FRESHNESS_MS = 15 * 60_000
  async function currentUsageResult(service: SubscriptionUsageService, stated: UsageAuthorityMetadata | undefined, freshnessMs: number, asOf: number, profileId: string): Promise<CurrentUsageObservationSet> {
    const generation = usageGeneration(service)
    const currentPublished = currentCheck(service)
    // Stated before the reads below, so a check that ends during them leaves the answer marked and the client reads again.
    const metadata = protocolMetadata(service, stated, currentPublished?.checkedAtMs ?? asOf, profileId)
    const accounts = currentPublished !== undefined
      ? currentPublished.accounts
      : await Promise.all(generation?.accounts.map(async (account) => {
          const snapshot = stated && account.identity !== undefined ? await service.authority.call("current", { providerId: account.providerId, instanceId: account.instanceId, identity: account.identity }) : undefined
          if (snapshot === undefined) return { kind: "pending" as const, account }
          return { kind: asOf - snapshot.observedAtMs > freshnessMs ? "stale" as const : "supported" as const, account, snapshot }
        }) ?? [])
    // No check has answered for these accounts yet, so the last reading of each stands in for its answer.
    const checking = currentPublished === undefined ? { checking: true as const } : {}
    return {
      ...metadata,
      accounts: accounts.map((entry): CurrentUsageAccount => {
        const account = entry.account
        switch (entry.kind) {
          case "supported": {
            const snapshot = entry.snapshot
            return { ...account, state: "supported", ...checking, ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }), ...(snapshot.tier === undefined ? {} : { tier: snapshot.tier }), providerStatus: snapshot.providerStatus, observedAtMs: snapshot.observedAtMs, readerGeneration: snapshot.readerGeneration, metrics: snapshot.metrics, spendSources: snapshot.spendSources, ...(snapshot.resetCredits === undefined ? {} : { resetCredits: snapshot.resetCredits }) }
          }
          case "stale": {
            const snapshot = entry.snapshot
            return { ...account, state: "stale", ...checking, ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }), ...(snapshot.tier === undefined ? {} : { tier: snapshot.tier }), providerStatus: snapshot.providerStatus, observedAtMs: snapshot.observedAtMs, readerGeneration: snapshot.readerGeneration, metrics: snapshot.metrics, spendSources: snapshot.spendSources, ...(snapshot.resetCredits === undefined ? {} : { resetCredits: snapshot.resetCredits }), ...("message" in entry && typeof entry.message === "string" ? { message: entry.message } : {}) }
          }
          case "failure": {
            const snapshot = entry.snapshot
            if (snapshot === undefined) return { ...account, state: "failure", observation: "absent", message: entry.message }
            return { ...account, state: "failure", observation: "retained", ...(snapshot.plan === undefined ? {} : { plan: snapshot.plan }), ...(snapshot.tier === undefined ? {} : { tier: snapshot.tier }), providerStatus: snapshot.providerStatus, observedAtMs: snapshot.observedAtMs, readerGeneration: snapshot.readerGeneration, metrics: snapshot.metrics, spendSources: snapshot.spendSources, message: entry.message }
          }
          case "pending": {
            const last = stated ? undefined : lastParts.get(service)?.current.accounts.find((kept) => kept.providerId === account.providerId && kept.instanceId === account.instanceId && kept.identity === account.identity)
            return last !== undefined && "metrics" in last ? { ...last, ...account, ...checking } : { ...account, state: "pending" }
          }
          case "unsupported":
            return { ...account, state: "unsupported", ...("message" in entry && typeof entry.message === "string" ? { message: entry.message } : {}) }
          case "identity-unavailable":
            return { ...account, state: "identity-unavailable", ...("message" in entry && typeof entry.message === "string" ? { message: entry.message } : {}) }
          case "expired-auth":
            return { ...account, state: "expired-auth", message: entry.message }
        }
        return entry satisfies never
      }),
    }
  }

  async function historyUsageResult(service: SubscriptionUsageService, range: UsageHistoryRange, asOf: number): Promise<UsageHistoryObservation> {
    const generation = usageGeneration(service)
    const monthStart = localMonthBounds(asOf).startMs
    const requestedStart = range === "24h" ? asOf - 24 * 60 * 60_000 : range === "7d" ? asOf - 7 * 24 * 60 * 60_000 : range === "Month" ? monthStart : 0
    const histories = await Promise.all(generation?.accounts.map(async (account) => ({ account, entries: account.identity !== undefined ? await service.authority.call("history", { providerId: account.providerId, instanceId: account.instanceId, identity: account.identity }, { startMs: requestedStart, endMs: asOf }) : [] })) ?? [])
    const startMs = range === "All" ? Math.min(asOf, ...histories.flatMap(({ entries }) => entries.map((entry) => entry.hourStartMs))) : requestedStart
    const accounts = histories.map(({ account, entries }) => historyAccount(account, entries, startMs, asOf))
    return { range, startMs, endMs: asOf, accounts }
  }

  function providerDisplayName(providerId: string): string {
    return deps.usageProviderDisplayName?.(providerId) ?? providerId
  }

  function providerDefinition(providerId: string): AccessProviderDefinition | undefined {
    return deps.providerDefinitions?.().find((definition) => definition.id === providerId)
  }

  /** Whether a metric is provider detail readers hide until asked; the provider classifies its own metrics. */
  function metricDetail(providerId: string, metricKey: string): boolean {
    return providerDefinition(providerId)?.usage?.metricDetail?.(metricKey) ?? false
  }

  async function unifiedUsageSpend(service: SubscriptionUsageService, profile: SubscriptionUsageServiceLease["profile"], range: UsageHistoryRange = "Month", asOf = usageNow(), observed?: CurrentUsageObservationSet): Promise<UsageSpendResult> {
    const stated = await requiredAuthority(service)
    const monthStart = localMonthBounds(asOf).startMs
    const startMs = range === "24h" ? asOf - 24 * 60 * 60_000 : range === "7d" ? asOf - 7 * 24 * 60 * 60_000 : range === "Month" ? monthStart : Math.min(asOf, Date.parse(stated.trackingStart))
    const entries = startMs === asOf
      ? { start: new Date(asOf).toISOString(), end: new Date(asOf).toISOString(), groups: [] }
      : await service.authority.call("rangeEntries", { startMs, endMs: asOf })
    const metadata = protocolMetadata(service, stated, asOf, profile.id)
    if (metadata.profileId !== profile.id || stated.profileId !== profile.id) throw new Error("Usage authority does not match the resolved profile")
    const current = observed ?? await currentUsageResult(service, stated, USAGE_CURRENT_FRESHNESS_MS, asOf, profile.id)
    return projectUsageSpend({ metadata, range, entries, trackingStart: stated.trackingStart, incomplete: (await deps.usageIncomplete?.(profile.id)) ?? false, current, metered: deps.meteredUsageSources?.(profile) ?? [], providerDisplayName })
  }

  async function unifiedUsageAccounts(service: SubscriptionUsageService, profile: SubscriptionUsageServiceLease["profile"], asOf = usageNow(), freshnessMs = USAGE_CURRENT_FRESHNESS_MS): Promise<UsageAccountsResult> {
    const stated = await statedAuthority(service)
    if (stated && stated.profileId !== profile.id) throw new Error("Usage authority does not match the resolved profile")
    const current = await currentUsageResult(service, stated, freshnessMs, asOf, profile.id)
    const identified = current.accounts.flatMap((account) => account.identity === undefined ? [] : [{ sourceId: subscriptionSpendAccountCorrelationId(profile.id, account.providerId, account.instanceId), providerId: account.providerId, instanceId: account.instanceId, identity: account.identity }])
    const captured = stated && await service.authority.call("accountsQuotaAccounting", { accounts: identified, asOf })
    const quotaBySource = new Map<string, UsageQuotaAccounting>(captured?.results.map((result) => [result.sourceId, result.quotaAccounting]))
    for (const account of current.accounts) {
      const sourceId = subscriptionSpendAccountCorrelationId(profile.id, account.providerId, account.instanceId)
      if (account.identity === undefined) quotaBySource.set(sourceId, { state: "window-unavailable" })
      else if (!stated) quotaBySource.set(sourceId, { state: "ledger-unavailable" })
    }
    // Each provider reads its own cap from its settings for this profile; the
    // config view already carries every declared key with its default.
    const providerSettings = deps.config.view().values.profiles[profile.id]?.providers ?? {}
    const allowanceCaps = new Map<string, number>((deps.providerDefinitions?.() ?? []).flatMap((definition) => {
      const cap = definition.usage?.allowanceCap?.(providerSettings[definition.id] ?? {})
      return cap === undefined ? [] : [[definition.id, cap] as const]
    }))
    const projectedCurrent = captured === undefined ? current : { ...current, asOf: captured.asOf }
    const activity = stated ? await unifiedUsageSpend(service, profile, "Month", asOf, projectedCurrent) : undefined
    const answer = projectUsageAccounts({ current: projectedCurrent, metered: deps.meteredUsageSources?.(profile) ?? [], quotaBySource, providerDisplayName, metricDetail, allowanceCaps, activity })
    if (stated) {
      lastParts.set(service, { current: projectedCurrent, answer })
      return answer
    }
    const last = lastParts.get(service)
    return last === undefined ? answer : holdLedgerParts(answer, last.answer)
  }

  async function unifiedUsageHistory(service: SubscriptionUsageService, profile: SubscriptionUsageServiceLease["profile"], range: UsageHistoryRange, asOf = usageNow()): Promise<UsageHistoryResult> {
    const stated = await requiredAuthority(service)
    const metadata = protocolMetadata(service, stated, asOf, profile.id)
    if (metadata.profileId !== profile.id) throw new Error("Usage authority does not match the resolved profile")
    const observed = await historyUsageResult(service, range, asOf)
    // The All range reaches back to the ledger's first entry as well as the first sample, so spend and samples share one axis.
    const history = range === "All" ? { ...observed, startMs: Math.min(observed.startMs, Date.parse(stated.trackingStart)) } : observed
    return projectUsageHistory({ metadata, history, spend: history.startMs < asOf ? await service.authority.call("hourlySpend", { startMs: history.startMs, endMs: asOf }) : undefined, current: await currentUsageResult(service, stated, USAGE_CURRENT_FRESHNESS_MS, asOf, profile.id), metered: deps.meteredUsageSources?.(profile) ?? [], providerDisplayName, metricDetail })
  }

  async function openUnifiedUsage(scope: RuntimeAuthStatusScope, freshnessMs = 15 * 60_000, forceRefresh = false): Promise<UsageMutationResult> {
    if (!usageAuthority) return { ok: false, error: "Usage is unavailable" }
    const { usage, service } = await withUsage(scope, async (leased, profile) => {
      const current = leased.snapshot()
      if (forceRefresh || current === undefined || usageNow() - current.checkedAtMs > freshnessMs) await leased.check({ forceRefresh })
      const metadata = await usageMetadata(leased, usageNow(), profile.id)
      if (metadata.profileId !== profile.id) throw new Error("Usage authority does not match the resolved profile")
      return { usage: metadata, service: leased }
    })
    // The consent read takes the profile lock. A profile deletion holds that lock while it waits for this lease, so the
    // lease is released first.
    await deps.refreshSubscriptionSpendConsent?.(scope, service)
    return { ok: true, usage }
  }

  return { withUsage, usageMetadata, usageNow, unifiedUsageAccounts, unifiedUsageSpend, unifiedUsageHistory, openUnifiedUsage }
}
