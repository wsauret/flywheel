import { resolveAuthContext, type AuthContext } from "../../infra/providers/auth/auth-context.js"
import type { KeyResolver } from "../../infra/providers/auth/resolve-key.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { AuthCatalogSettlement } from "./auth-actions.js"
import { resolveProviderModelCatalog } from "../config/models/model-assignment-providers.js"
import { type FirstPartyModuleSnapshot, credentialSlotClassifier } from "../module-contract/module-catalog.js"
import { installedCredentialProviderIds } from "../module-contract/module-composition.js"
import { isWebProviderId } from "../../infra/providers/auth/web-providers.js"
import type { AccessProviderDefinition } from "../../infra/providers/llm/access/access-provider.js"

import { accessProviderRegistry } from "../config/models/access-provider-registry.js"
import { credentialIdOf, type AccessProviderAccountIdentity, accessProviderAccountKey } from "../../infra/providers/auth/provider-account.js"

export interface CatalogSettlementOptions {
  readonly userDataRoot: string
  readonly resolveKey: KeyResolver
  /** The login command's launch authority, for a provider whose listing runs a local process. */
  readonly launcher?: LauncherScope
  readonly moduleSelection: FirstPartyModuleSnapshot
  readonly signal?: AbortSignal
  readonly resolveAuth?: typeof resolveAuthContext
  readonly resolveCatalog?: typeof resolveProviderModelCatalog
}

/** The credentials of one account and nothing else. A listing contacts every
 *  provider its context names and can refresh an expired OAuth token as it
 *  does, so a login that listed the whole profile would rotate the tokens of
 *  accounts the person did not touch (PI-MODEL-009). */
function accountAuth(auth: AuthContext, definition: AccessProviderDefinition, account: AccessProviderAccountIdentity): AuthContext {
  const credentialId = credentialIdOf(definition)
  const state = auth.providers.get(credentialId)
  const instances = (auth.subscriptionCredentials?.get(account.providerId) ?? [])
    .filter((instance) => account.kind === "subscription" && instance.instanceId === account.instanceId)
  return {
    ...auth,
    providers: new Map(state === undefined ? [] : [[credentialId, state]]),
    subscriptionCredentials: new Map(instances.length === 0 ? [] : [[account.providerId, instances]]),
  }
}

/** Why a login ended without a usable catalog. A provider that answered 401, 403, or its own equivalent refused the
 *  key; every other cause leaves the key unjudged. */
export function unusableCatalogError(account: AccessProviderAccountIdentity, provider: Pick<AccessProviderDefinition, "displayName" | "shortName">, reason: string | undefined): Error {
  return new Error(account.kind === "singleton" && reason === "authentication-invalid"
    ? `${provider.shortName} refused the key`
    : `No usable model catalog is available for ${provider.displayName}`)
}

/** Settles the authenticated profile against the configured provider catalog
 *  before a login is reported as a success. Shared by every non-TUI login
 *  entry point (the headless CLI and the editor's login service), so a stored
 *  credential that cannot serve a single model fails the login instead of
 *  surfacing later as an empty picker. The settlement lists only the account
 *  that logged in, and it reads model preferences without writing them,
 *  because a partial listing must never prune the preferences of the
 *  accounts it did not list. */
export function createCatalogSettlement(options: CatalogSettlementOptions): AuthCatalogSettlement {
  return async (account, authDirectory) => {
    // A web-search credential serves no model, so it has no model catalog to settle.
    if (isWebProviderId(account.providerId)) return
    const modules = options.moduleSelection()
    const definition = accessProviderRegistry(modules).selection.definitions.find((provider) => provider.id === account.providerId)
    if (!definition) throw new Error(`No enabled model provider exists for ${account.providerId}`)
    const auth = await (options.resolveAuth ?? resolveAuthContext)({ authDir: authDirectory, resolveKey: options.resolveKey, credentialProviderIds: installedCredentialProviderIds(), credentialSlotClassifier: credentialSlotClassifier(modules), definitions: [definition] })
    const resolved = await (options.resolveCatalog ?? resolveProviderModelCatalog)({
      userDataRoot: options.userDataRoot,
      authDirectory: () => authDirectory,
      moduleSelection: options.moduleSelection,
      auth: accountAuth(auth, definition, account),
      signal: options.signal,
      discoveryMode: "fresh",
      preferencePersistence: "read-only",
      ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    })
    const candidate = resolved.inventoryCandidates.get(accessProviderAccountKey(account))
    if (candidate?.configured !== true
      || !candidate.currentConnection
      || (candidate.outcome?.kind === "unavailable" && candidate.outcome.reason !== "discovery-pending")
      || candidate.inventoryOfferings === null
      || candidate.inventoryOfferings.size === 0) {
      throw unusableCatalogError(account, definition, candidate?.outcome?.kind === "unavailable" ? candidate.outcome.reason : undefined)
    }
  }
}
