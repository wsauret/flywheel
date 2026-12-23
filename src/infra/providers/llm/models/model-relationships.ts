import { canonicalCatalogModelId } from "../../model-id.js";

export interface RelationshipModel {
  readonly id: string;
  readonly limit?: {
    readonly context?: number;
    readonly input?: number;
    readonly output?: number;
  };
}

export interface CanonicalModelRelationship {
  readonly providerId: string;
  readonly modelId: string;
}

/** Treats bare wires as provider-owned identities and resolves qualified wires only from exact combined model-map evidence. */
export function resolveModelMapRelationship(
  modelMap: ReadonlyMap<string, RelationshipModel>,
  providerId: string,
  wireModelId: string,
): CanonicalModelRelationship | null {
  const relationshipIdentity = exactCatalogRelationshipIdentity(wireModelId);
  if (!relationshipIdentity.includes("/")) {
    if (relationshipIdentity.startsWith("~")) return null;
    return Object.freeze({
      providerId,
      modelId: canonicalCatalogModelId(relationshipIdentity).modelId,
    });
  }
  const relationshipId = relationshipIdentity;
  if (!modelMap.has(relationshipId)) return null;
  const separator = relationshipId.indexOf("/");
  if (separator <= 0 || separator === relationshipId.length - 1) return null;
  return Object.freeze({
    providerId: relationshipId.slice(0, separator),
    modelId: canonicalCatalogModelId(relationshipId.slice(separator + 1)).modelId,
  });
}

export function modelMapIndex(
  modelMap: { readonly [identity: string]: RelationshipModel },
): ReadonlyMap<string, RelationshipModel> {
  const index = new Map<string, RelationshipModel>();
  for (const key in modelMap) {
    if (!Object.hasOwn(modelMap, key)) continue;
    const model = modelMap[key];
    if (model !== undefined && hasValidModelLimits(model) && model.id === key) index.set(key, model);
  }
  return index;
}

export function hasValidModelLimits(raw: RelationshipModel): boolean {
  return [raw.limit?.context, raw.limit?.input, raw.limit?.output].every(
    (value) => value === undefined || (Number.isSafeInteger(value) && value > 0),
  );
}

function exactCatalogRelationshipIdentity(wireModelId: string): string {
  const contributorMarker = "-contributor";
  return wireModelId.endsWith(contributorMarker)
    ? wireModelId.slice(0, -contributorMarker.length)
    : wireModelId;
}
