import { customProviderDefinitionKey, customProviders } from "../../../../infra/providers/llm/custom-provider-registry.js"
import type { ProviderModelEligibilityState } from "./provider-model-preference-service.js"

/** Which config-declared providers each profile's listings fetched, as the entry stood when a listing fetched it.
 *  An edit of [custom_providers] or [local_providers] that adds or changes an entry leaves it unlisted until a
 *  listing fetches it again, and a removed entry leaves the record when the profile is next read. */
export interface ConfigProviderListings {
  /** Records the entries that a listing of the profile fetched: those in `scope`, or every entry without one. */
  record(profileId: string, scope: ReadonlySet<string> | undefined): void
  /** The config-declared providers of `state` whose endpoint lists their models and that no listing of the profile
   *  fetched since their entry last changed. An entry that declares its models has nothing to list. */
  unlisted(profileId: string, state: ProviderModelEligibilityState): ReadonlySet<string>
  clear(): void
}

export function createConfigProviderListings(): ConfigProviderListings {
  const listed = new Map<string, ReadonlyMap<string, string>>()
  return {
    record: (profileId, scope) => {
      const previous = listed.get(profileId)
      listed.set(profileId, new Map(customProviders().flatMap((definition) => {
        const key = scope === undefined || scope.has(definition.id) ? customProviderDefinitionKey(definition) : previous?.get(definition.id)
        return key === undefined ? [] : [[definition.id, key] as const]
      })))
    },
    unlisted: (profileId, state) => {
      const definitions = customProviders()
      const present = new Set(definitions.map(({ id }) => id))
      let keys = listed.get(profileId)
      // A removed entry forgets its listing now, so the same entry added back is listed again.
      if (keys !== undefined && [...keys.keys()].some((id) => !present.has(id))) {
        keys = new Map([...keys].filter(([id]) => present.has(id)))
        listed.set(profileId, keys)
      }
      const candidates = new Set([...state.inventoryCandidates.values()].map(({ candidate }) => candidate.providerId))
      return new Set(definitions.flatMap((definition) =>
        definition.modelIds === undefined && candidates.has(definition.id) && keys?.get(definition.id) !== customProviderDefinitionKey(definition) ? [definition.id] : []))
    },
    clear: () => { listed.clear() },
  }
}
