import type { EligibilityInputRevision } from "../../../../infra/providers/auth/provider-models/provider-model-preference-store.js"
import type { AccessProviderAccountIdentity } from "../../../../infra/providers/auth/provider-account.js"
import type { ResolvedModelCatalog } from "../../../../infra/providers/llm/catalog/model-catalog-resolution.js"
import type { ProviderCatalogDiscovery } from "../../../../protocol/auth/provider-model-preference-protocol-types.js"
import type { ProviderModelEligibilityState } from "./provider-model-preference-service.js"

/** Where one owned discovery stands. Its access audit starts only from `listing`, so a forced run that arrives
 *  first keeps the audit from starting, and one that arrives later aborts it. */
export type DiscoveryStep =
  | { readonly kind: "listing" }
  | { readonly kind: "auditing"; readonly superseded: AbortController }
  /** `by` is the discovery that takes over the audit, and the readiness that this one has not reached. */
  | { readonly kind: "superseded"; readonly by: OwnedDiscovery }

/** `audit-started`: the discovery reached its audit. `forced-run`: a login or forced refresh supersedes the audit,
 *  started or not, because the forced run's own discovery audits after it. `recheck`: a manual recheck supersedes
 *  only an audit that runs, and otherwise follows the discovery. */
export type DiscoveryEvent = { readonly kind: "audit-started" } | { readonly kind: "forced-run" | "recheck"; readonly by: OwnedDiscovery }

export function nextDiscoveryStep(step: DiscoveryStep, event: DiscoveryEvent): DiscoveryStep {
  if (step.kind === "superseded") return step
  if (event.kind === "audit-started") return step.kind === "listing" ? { kind: "auditing", superseded: new AbortController() } : step
  if (step.kind === "auditing" || event.kind === "forced-run") return { kind: "superseded", by: event.by }
  return step
}

/** A manual recheck of one account, with the inputs it was asked against. */
export interface QueuedRecheck { readonly account: AccessProviderAccountIdentity; readonly expected: EligibilityInputRevision }

/** A discovery that lists only these config-declared providers, after an edit added or changed their entries. */
export interface ProviderListing { readonly providerIds: ReadonlySet<string> }

/** One owned background discovery of a profile: the listing, then the access audit. */
export interface OwnedDiscovery {
  /** Written only by `advanceDiscovery`. */
  step: DiscoveryStep
  /** Present when the audit is a manual recheck, which the store arms only when the audit starts. */
  readonly recheck?: QueuedRecheck
  /** Present when the discovery lists only these config-declared providers. */
  readonly providerIds?: ReadonlySet<string>
  /** Every step of the discovery. Later owned work for the profile orders after it. */
  readonly done: Promise<ProviderModelEligibilityState>
  /** The state that its listing published, before the access audit, or its end when it lists nothing. A listing of
   *  changed config-declared providers orders after this, so it never waits for an unrelated audit. */
  readonly listed: Promise<ProviderModelEligibilityState>
  /** The first state that a caller about to route requests can use: the listing is
   *  published and some account can serve a request, the settlement deadline after
   *  the listing has passed, or the discovery has ended. A superseded discovery
   *  ends without its audit, so its successor's readiness stands in for that end. */
  readonly ready: Promise<ProviderModelEligibilityState>
}

/** Whether some account of `state` waits for a listing to settle its catalog. An account of a provider in `except`
 *  does not count, because another listing owns it. */
export function hasPendingDiscovery(state: ProviderModelEligibilityState, except: ReadonlySet<string> = new Set()): boolean {
  return [...state.inventoryCandidates.values()].some(({ candidate, catalog }) => catalog.kind === "unavailable" && catalog.reason === "discovery-pending" && !except.has(candidate.providerId))
}

/** How a listing outcome reads as the discovery state of one account's catalog. */
export function catalogDiscovery(outcome: ResolvedModelCatalog | undefined): ProviderCatalogDiscovery {
  if (outcome === undefined) return { kind: "available", provenance: "static", liveOutcome: "valid" }
  if (outcome.kind === "unavailable") return { kind: "unavailable", reason: outcome.reason, ...(outcome.discoveryReason === undefined ? {} : { discoveryReason: outcome.discoveryReason }) }
  return outcome.liveOutcome === "authentication-absent"
    ? { kind: "unavailable", reason: outcome.liveOutcome }
    : { kind: "available", provenance: outcome.provenance, liveOutcome: outcome.liveOutcome }
}
