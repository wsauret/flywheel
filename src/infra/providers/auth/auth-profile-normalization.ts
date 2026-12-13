import { openExistingAuthProfileDirectory } from "./store/auth-profile-store.js";
import { AuthStoreMutationError, ensureCredentialLineages } from "./store/auth-store-mutations.js";
import { isCredentialCollection, type CredentialSlotClassifier } from "./store/auth-store-types.js";
import { loadAuthStoreWithDiagnostics, type AuthStoreLoadResult } from "./store/auth-store.js";
import { credentialIdOf, type ModelPreferenceSource, type AuthProfileConversion, type AuthProfileConversionInput, type CredentialProvider } from "./provider-account.js";
import { adoptPreviousProviderModelCatalogs } from "./provider-models/provider-model-catalog-store.js";
import { adoptProviderModelDefaults } from "./provider-models/provider-model-preference-store.js";
import { DEFAULT_DYNAMIC_CATALOG_LIMITS } from "../model-catalog-rows.js";
import { Log } from "../../diagnostics/log.js";
import type { NotificationOccurrence } from "../../substrate/events/notification-episode.js";

const log = Log.create({ service: "auth-profile-normalization" });

/** Accounts for preference migration, independent of module admission, key resolution and catalog availability. */
export function configuredModelAccounts(directory: string, definitions: readonly CredentialProvider[], { store, conditions, diagnostics }: AuthStoreLoadResult, version: 1 | 4 = 4): ModelPreferenceSource[] {
  const accounts: ModelPreferenceSource[] = [];
  for (const definition of definitions) {
    const { id: providerId, auth } = definition;
    const slot = credentialIdOf(definition);
    if (version === 4) {
      const rejected = conditions.some((condition) => condition.scope === "provider" && condition.providerId === slot);
      const replaced = diagnostics.some((entry) => entry.kind === "unknown_provider" && definition.profileConversions?.some((conversion) => conversion.replacesProviderId === entry.providerId));
      if (rejected || replaced) {
        accounts.push({ kind: "provider", providerId });
        continue;
      }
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
 * failures propagate. Each provider's own profile conversions run in their
 * phase, by provider id, and state what the person must act on through
 * `notify` when a person reads notifications. Pass the complete installed
 * vocabulary and definitions, never the enabled ones. */
export async function normalizeAuthProfile(directory: string, classifySlot: CredentialSlotClassifier, installedIds: readonly string[], definitions: readonly CredentialProvider[], notify?: (occurrence: NotificationOccurrence) => void): Promise<"normalized" | "read-only"> {
  const access = openExistingAuthProfileDirectory(directory);
  try {
    const configuredAccounts = (version: 1 | 4 = 4) => configuredModelAccounts(directory, definitions, loadAuthStoreWithDiagnostics(directory, installedIds, classifySlot, false), version);
    const profile: AuthProfileConversionInput = { access, classifySlot, installedIds, configuredAccounts, ...(notify === undefined ? {} : { notify }) };
    await runProfileConversions(definitions, "before-decode", profile);
    try {
      await ensureCredentialLineages(access, classifySlot, installedIds);
    } catch (error) {
      if (!(error instanceof AuthStoreMutationError)) throw error;
      return "read-only";
    }
    await runProfileConversions(definitions, "after-decode", profile);
    await adoptProviderModelDefaults(access, configuredAccounts);
    if (await adoptPreviousProviderModelCatalogs(access, DEFAULT_DYNAMIC_CATALOG_LIMITS)) {
      log.info("adopted saved provider catalogs from a previous version", { directory });
    }
    return "normalized";
  } finally {
    access.close();
  }
}

async function runProfileConversions(definitions: readonly CredentialProvider[], phase: AuthProfileConversion["phase"], profile: AuthProfileConversionInput): Promise<void> {
  for (const definition of definitions.toSorted((left, right) => left.id.localeCompare(right.id))) {
    for (const conversion of definition.profileConversions ?? []) {
      if (conversion.phase === phase) await conversion.convert(profile);
    }
  }
}
