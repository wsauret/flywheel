import { type FirstPartyModuleComposition, credentialSlotClassifier } from "../../module-contract/module-catalog.js";
/**
 * Process-shared LLM metadata clients.
 *
 * Model listings are account-bound generations. The models.dev catalog is
 * account-independent, and each account root keeps one client for the process
 * lifetime because the client archives the catalog under that root. A
 * production process serves one account, so it holds one models client.
 */

import { captureSubscriptionCredentials } from "../../../infra/providers/auth/auth-context.js";
import { loadAuthStoreWithDiagnostics } from "../../../infra/providers/auth/store/auth-store.js";
import { createModelListingClient, type ModelListingClient } from "../../../infra/providers/llm/access/model-listing.js";
import { createModelsClient, type ModelsClient } from "../../../infra/providers/llm/models/models.js";
import { modelsSnapshotFile } from "../../../infra/platform/files/paths.js";
import { accessProviderRegistry } from "./access-provider-registry.js";
import type { AccessProviderDefinition } from "../../../infra/providers/llm/access/access-provider.js";

const listingClients = new Map<string, ModelListingClient>();
/** A process-local number for each provider definition a listing client was built from. A provider definition is a
 *  stable value, and a config-declared provider gets a new one when its entry changes, so the number names exactly
 *  the endpoint, models, and auth strategy that a client lists with. */
const definitionSerials = new WeakMap<AccessProviderDefinition, number>();
let nextDefinitionSerial = 0;
function definitionSerial(definition: AccessProviderDefinition): number {
  let serial = definitionSerials.get(definition);
  if (serial === undefined) {
    serial = nextDefinitionSerial++;
    definitionSerials.set(definition, serial);
  }
  return serial;
}
/** Catalog discovery diagnostics already recorded in this process. It
 *  outlives the listing generations an auth change replaces, so an unchanged
 *  unresolved set records once per process. */
const diagnosedDiscoveries = new Map<string, string>();
const modelsClients = new Map<string, ModelsClient>();

/** Returns the process-shared listing generation for one account, auth profile, and enabled provider definitions.
 * Callers must normalize legacy credential lineages before the first catalog read. */
export function getSharedModelListingClient(userDataRoot: string, authDir: string, composition: FirstPartyModuleComposition): ModelListingClient {
  const providerIdentity = composition.contributions
    .flatMap((contribution) => contribution.domain === "providers" ? [`${contribution.id}#${definitionSerial(contribution.value.definition)}`] : [])
    .sort()
    .join("\0");
  const key = `${userDataRoot}\0${authDir}\0${providerIdentity}`;
  let client = listingClients.get(key);
  if (client) return client;
  const registry = accessProviderRegistry(composition);
  const classifySlot = credentialSlotClassifier(composition);
  client = createModelListingClient({
    providers: registry.selection,
    authDir,
    classifySlot,
    modelsClient: getSharedModelsClient(userDataRoot),
    captureSubscriptions: () => captureSubscriptionCredentials(
      registry.selection.definitions,
      { kind: "persisted", authDir, classifySlot, report: false },
    ),
    captureCredentialLineages: () => loadAuthStoreWithDiagnostics(authDir, undefined, classifySlot, false).credentialLineages,
    diagnosedDiscoveries,
  });
  listingClients.set(key, client);
  return client;
}

/** Returns the process-shared models.dev client that archives under `userDataRoot`. */
export function getSharedModelsClient(userDataRoot: string): ModelsClient {
  const snapshotFile = modelsSnapshotFile(userDataRoot);
  let client = modelsClients.get(snapshotFile);
  if (client) return client;
  client = createModelsClient(snapshotFile);
  modelsClients.set(snapshotFile, client);
  return client;
}

/** Invalidates first-party listing generations without discarding process-owned public metadata. */
export function clearSharedModelListingClients(authDirectory?: string): void {
  if (authDirectory === undefined) {
    listingClients.clear();
    return;
  }
  const segment = `\0${authDirectory}\0`;
  for (const key of listingClients.keys()) {
    if (key.includes(segment)) listingClients.delete(key);
  }
}
