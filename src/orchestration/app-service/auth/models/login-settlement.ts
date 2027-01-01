import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { accessProviderAccountKey, type AccessProviderAccountIdentity } from "../../../../infra/providers/auth/provider-account.js"
import { isWebProviderId } from "../../../../infra/providers/auth/web-providers.js"
import type { SettledLogin } from "../../../auth/auth-actions.js"
import type { AuthProfileResolution } from "../../../auth/auth-profile-manager.js"
import { unusableCatalogError } from "../../../auth/catalog-settlement.js"
import { accessProviderRegistry } from "../../../config/models/access-provider-registry.js"
import type { FirstPartyModuleComposition, FirstPartyModuleSnapshot } from "../../../module-contract/module-catalog.js"
import type { ProviderModelEligibilityState } from "./provider-model-preference-service.js"

const log = Log.create({ service: "auth-login-settlement" })

interface LoginSettlementOptions {
  readonly resolveLoginProfile: (directory: string) => AuthProfileResolution | undefined
  readonly prepareEligibility: (profile: AuthProfileResolution, options: { readonly mode: "fresh"; readonly freshAccount: AccessProviderAccountIdentity; readonly signal?: AbortSignal; readonly composition?: FirstPartyModuleComposition }) => Promise<ProviderModelEligibilityState>
  readonly moduleSelection: FirstPartyModuleSnapshot
  /** Lifts what the availability authority holds against an account whose token was replaced. */
  readonly renewAccount: (profileId: string, account: Extract<AccessProviderAccountIdentity, { readonly kind: "subscription" }>) => void
  /** Starts a new subscription usage generation. */
  readonly refreshUsage: () => Promise<void>
  /** Admits the profile's changed credentials to its sessions and workflows and publishes its auth view. */
  readonly admitCredentials: (profile: AuthProfileResolution) => Promise<void>
}

/** The runtime's settlement of a stored login credential, which runs before the login is reported as a success. A
 *  rejection rolls the stored credential back. A login can keep its admitted provider `composition`, while
 *  publication uses the live selection. */
export function createLoginSettlement(options: LoginSettlementOptions): (account: SettledLogin, authDirectory: string, signal?: AbortSignal, composition?: FirstPartyModuleComposition) => Promise<void> {
  return async (account, authDirectory, signal, composition) => {
    const profile = options.resolveLoginProfile(authDirectory)
    if (profile === undefined) throw new Error("Auth settlement profile is no longer available")
    // First, because the new token stays stored when the rest of the settlement fails.
    if (account.kind === "subscription" && account.renewedToken) options.renewAccount(profile.id, account)
    // A web-search credential serves no model, so it has no model catalog or subscription usage to settle.
    if (!isWebProviderId(account.providerId)) {
      const state = await options.prepareEligibility(profile, { mode: "fresh", freshAccount: account, signal, composition })
      signal?.throwIfAborted()
      requireLoginCatalog(state, account, composition ?? options.moduleSelection())
      // Usage captures its accounts per generation, so a credential stored after
      // startup is polled only by a new one. Usage is an observation: its failure
      // must not roll back the login that this settlement confirms.
      await options.refreshUsage().catch((err: unknown) => {
        log.warn("subscription usage generation refresh failed", { providerId: account.providerId, error: errorMessage(err) })
      })
    }
    await options.admitCredentials(profile)
  }
}

/** A completed login must leave its exact account with a usable catalog before requests resume. */
function requireLoginCatalog(state: ProviderModelEligibilityState, account: AccessProviderAccountIdentity, composition: FirstPartyModuleComposition): void {
  const candidate = state.inventoryCandidates.get(accessProviderAccountKey(account))
  if (candidate?.configured === true
    && candidate.currentConnection
    && (candidate.catalog.kind !== "unavailable" || candidate.catalog.reason === "discovery-pending")
    && candidate.inventoryOfferings !== null
    && candidate.inventoryOfferings.size > 0) return
  const { selection } = accessProviderRegistry(composition)
  throw unusableCatalogError(account, { displayName: selection.displayName(account.providerId), shortName: selection.shortName(account.providerId) }, candidate?.catalog.kind === "unavailable" ? candidate.catalog.reason : undefined)
}
