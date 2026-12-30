import { subscriptionUsageProtocol, USAGE_LEDGER_UNAVAILABLE } from "../../../protocol/modules/subscription-usage.js"
import { subscriptionSpendAccountCorrelationId } from "../../../protocol/auth/subscription-spend-consent-protocol-types.js"
import type { ModuleProtocolRuntime, ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import { subscriptionUsageService } from "./service.js"

/** Registry routing for the module's scoped queries and lossless mutations.
 *  A live toggle refuses new operations before they acquire a profile lease. */
export function createSubscriptionUsageProtocol(services: Pick<ModuleProtocolServices, "backgroundQuery" | "enabled" | "modules">): ModuleProtocolRuntime<typeof subscriptionUsageProtocol> {
  const current = () => services.enabled() ? services.modules.get(subscriptionUsageService)?.queries : undefined
  const requireQueries = () => {
    const queries = current()
    if (!queries) throw new Error("Usage is off")
    return queries
  }
  return {
    serve: {
      "usage.metadata": async (request) => { const q = requireQueries(); return q.withUsage(request.scope, async (service, profile) => ({ ...await q.usageMetadata(service, q.usageNow(), profile.id), kind: "usage.metadata" as const })) },
      "usage.stats": async (request) => {
        if (!services.enabled()) throw new Error("Usage is off")
        return services.backgroundQuery(request)
      },
      "usage.settledTokens": async (request) => {
        if (!services.enabled()) throw new Error("Usage is off")
        return services.backgroundQuery(request)
      },
      "usage.accounts": async (request) => { const q = requireQueries(); return q.withUsage(request.scope, (service, profile) => q.unifiedUsageAccounts(service, profile, request.asOf, request.freshnessMs)) },
      "usage.spend": async (request) => { const q = requireQueries(); return q.withUsage(request.scope, (service, profile) => q.unifiedUsageSpend(service, profile, request.range ?? "Month", request.asOf)) },
      "usage.history": async (request) => { const q = requireQueries(); return q.withUsage(request.scope, (service, profile) => q.unifiedUsageHistory(service, profile, request.range, request.asOf)) },
    },
    mutate: {
      "usage.open": async (request) => current()?.openUnifiedUsage(request.scope, request.freshnessMs) ?? { ok: false, error: "Usage is off" },
      "usage.refresh": async (request) => current()?.openUnifiedUsage(request.scope, 0, true) ?? { ok: false, error: "Usage is off" },
      "usage.apply_reset": async (request) => {
        const q = current()
        if (!q) return { kind: "stale" }
        return q.withUsage(request.scope, async (service, profile) => {
          const account = service.generation()?.accounts.find((candidate) => subscriptionSpendAccountCorrelationId(profile.id, candidate.providerId, candidate.instanceId) === request.sourceId)
          if (!account) { await service.refresh(); await service.check({ forceRefresh: true }); return { kind: "stale" } }
          // The person saw a reading that no check of the present accounts confirmed, or one that the ledger did not give.
          if (service.snapshot()?.generation !== service.generation()?.generation || request.authorityIncarnation === USAGE_LEDGER_UNAVAILABLE) {
            await service.check({ forceRefresh: true })
            return { kind: "stale" }
          }
          return service.applyReset({ providerId: account.providerId, instanceId: account.instanceId, authorityIncarnation: request.authorityIncarnation, revision: request.revision, actionId: request.redeemRequestId })
        })
      },
    },
    dispose() {},
  }
}
