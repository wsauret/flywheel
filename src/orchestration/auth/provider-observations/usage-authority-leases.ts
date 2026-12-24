import type { SubscriptionUsageAccount } from "../../../infra/providers/llm/usage/subscription-usage-store.js"
import type { SubscriptionUsageSnapshot } from "../../../infra/providers/llm/usage/subscription-usage-store-codec.js"
import type { UsageSettlementAuthorityLease } from "../../session/history/usage-settlement.js"
import type { SubscriptionUsageProfile } from "./subscription-usage-service.js"
import type { SubscriptionUsageServicePool } from "./subscription-usage-service-pool.js"

/** The latest usage reading of each account that the profile's usage authority holds. Causes no provider read. */
export async function readProfileUsage(pool: Pick<SubscriptionUsageServicePool, "acquire">, profile: SubscriptionUsageProfile, accounts: readonly SubscriptionUsageAccount[]): Promise<readonly (SubscriptionUsageSnapshot | undefined)[]> {
  const lease = await pool.acquire(profile, { monitor: false })
  try {
    return await Promise.all(accounts.map((account) => lease.service.authority.call("current", account)))
  } finally {
    await lease.release()
  }
}

/** Leases the profile's usage authority for one settlement, which the closing of the profile waits for. Rejects with the
 *  reason, and holds no lease, while the authority does not open. */
export async function acquireUsageSettlementLease(pool: Pick<SubscriptionUsageServicePool, "acquireSettlement">, profile: SubscriptionUsageProfile): Promise<UsageSettlementAuthorityLease> {
  const lease = await pool.acquireSettlement(profile)
  try {
    const { profileId, incarnation } = await lease.service.authority.call("metadata")
    return {
      profileId,
      authorityIncarnation: incarnation,
      append: (entry) => lease.service.authority.call("append", entry),
      release: lease.release,
    }
  } catch (error) {
    await lease.release()
    throw error
  }
}
