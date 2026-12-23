import { openExistingAuthProfileDirectory } from "./store/auth-profile-store.js";
import { AuthStoreMutationError, ensureCredentialLineages } from "./store/auth-store-mutations.js";
import { isCredentialCollection, type CredentialSlotClassifier } from "./store/auth-store-types.js";
import { loadAuthStoreWithDiagnostics, type AuthStoreLoadResult } from "./store/auth-store.js";
import { credentialIdOf, type ModelPreferenceSource, type CredentialProvider } from "./provider-account.js";
import { adoptPreviousProviderModelCatalogs } from "./provider-models/provider-model-catalog-store.js";
import { adoptProviderModelDefaults } from "./provider-models/provider-model-preference-store.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../model-catalog-rows.js";
import { Log } from "../../diagnostics/log.js";

const log = Log.create({ service: "auth-profile-normalization" });

/** Accounts for preference migration, independent of module admission, key resolution and catalog availability. */
export function configuredModelAccounts(directory: string, definitions: readonly CredentialProvider[], { store, conditions }: AuthStoreLoadResult, version: 1 | 4 = 4): ModelPreferenceSource[] {
  const accounts: ModelPreferenceSource[] = [];
  for (const definition of definitions) {
    const { id: providerId, auth } = definition;
    const slot = credentialIdOf(definition);
    if (version === 4 && conditions.some((condition) => condition.scope === "provider" && condition.providerId === slot)) {
      accounts.push({ kind: "provider", providerId });
      continue;
    }
    if (auth.kind === "external") {
      for (const { accountId } of auth.accounts(directory)) accounts.push({ kind: "subscription", providerId, instanceId: accountId });
      continue;
    }
    const stored = store[slot];
    if (isCredentialCollection(stored)) {
      for (const { id } of stored) accounts.push({ kind: "subscription", providerId, instanceId: id });
    } else if (auth.kind === "none" || stored !== undefined || (version === 1 && definition.billing === "metered")) {
      // A v1 choice already names its singleton even if the key is absent. The v4 switch names no provider.
      accounts.push({ kind: "singleton", providerId });
    }
  }
  return accounts;
}

/** Normalizes known credentials and saved catalogs under their existing locks.
 * A strict credential refusal preserves all bytes and returns read-only; other
 * failures propagate. Pass the complete installed vocabulary and definitions,
 * never the enabled ones. */
export async function normalizeAuthProfile(directory: string, classifySlot: CredentialSlotClassifier, installedIds: readonly string[], definitions: readonly CredentialProvider[]): Promise<"normalized" | "read-only"> {
  const access = openExistingAuthProfileDirectory(directory);
  try {
    try {
      await ensureCredentialLineages(access, classifySlot, installedIds);
    } catch (error) {
      if (!(error instanceof AuthStoreMutationError)) throw error;
      return "read-only";
    }
    await adoptProviderModelDefaults(access, () => configuredModelAccounts(directory, definitions, loadAuthStoreWithDiagnostics(directory, installedIds, classifySlot, false)));
    if (await adoptPreviousProviderModelCatalogs(access, DEFAULT_DYNAMIC_CATALOG_LIMITS)) {
      log.info("adopted saved provider catalogs from a previous version", { directory });
    }
    return "normalized";
  } finally {
    access.close();
  }
}
