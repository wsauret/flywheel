import { isRecord } from "../../../infra/guards/record.js";
import type { OfferingTransport } from "../../../infra/providers/catalog-model-offering.js";
import { canonicalizeIdCatalogRow, type CatalogSourceRow, type CatalogWireIdentity } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { providerModelInfo } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import { offeringTransportFamily } from "../../../infra/providers/llm/models/model-family.js";
import type { ModelPricing } from "../../../infra/providers/llm/models/models.js";
import { canonicalCatalogModelId } from "../../../infra/providers/model-id.js";
import { OMP_PASS_METADATA_PROVIDER } from "./wire.js";

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Reads a list price, which Stencil Cloud states in USD per million tokens. A price without both base rates is unstated. */
function listPricing(listPrice: unknown, wireModelId: string): ModelPricing | undefined {
  if (!isRecord(listPrice)) return undefined;
  const input = finiteNonNegative(listPrice.input);
  const output = finiteNonNegative(listPrice.output);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = finiteNonNegative(listPrice.cacheRead);
  const cacheWrite = finiteNonNegative(listPrice.cacheWrite);
  return {
    status: "available",
    rateCard: { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) },
    provenance: { source: "provider-api", provider: OMP_PASS_METADATA_PROVIDER, model: wireModelId },
  };
}

/** The wire that serves a model. The list does not state it; the vendor prefix of the wire id decides it. */
function vendorTransport(wireModelId: string): OfferingTransport {
  switch (wireModelId.split("/", 1)[0]) {
    case "openai": return "openai-responses";
    case "anthropic": return "anthropic-messages";
    default: return "chat-completions";
  }
}

/** Drops the vendor prefix, so a model joins the same model of other providers. The OpenRouter rows that describe the
 *  listed models carry the same kind of prefix, so they meet the listed models on this identity too. */
export function canonicalizeOmpPassWireId(wireModelId: string): CatalogWireIdentity {
  return canonicalCatalogModelId(wireModelId.slice(wireModelId.indexOf("/") + 1));
}

/** Normalizes one row of the Stencil Cloud model list. Returns undefined for a row that Flywheel cannot use: one that
 *  is marked unavailable, or one whose capabilities do not include streaming. A fact that the row omits stays
 *  unstated, so the shared metadata fills it. */
export function canonicalizeOmpPassCatalogRow(row: unknown): CatalogSourceRow | undefined {
  const canonical = canonicalizeIdCatalogRow(row);
  if (canonical === undefined || !isRecord(row) || row.available === false) return undefined;
  const capabilities = Array.isArray(row.capabilities) ? new Set<unknown>(row.capabilities) : undefined;
  if (capabilities?.has("streaming") === false) return undefined;
  const { wireModelId } = canonical;
  const identity = canonicalizeOmpPassWireId(wireModelId);
  const transport = vendorTransport(wireModelId);
  const pricing = listPricing(row.listPrice, wireModelId);
  const media = capabilities === undefined ? [] : [...(capabilities.has("vision") ? ["image"] : []), ...(capabilities.has("audio") ? ["audio"] : [])];
  return {
    ...canonical,
    ...identity,
    transport,
    resolvedMetadata: providerModelInfo({
      provider: OMP_PASS_METADATA_PROVIDER,
      id: identity.modelId,
      family: offeringTransportFamily(transport),
      ...(typeof row.name === "string" && row.name.length > 0 ? { name: row.name } : {}),
      ...(typeof row.contextWindow === "number" && Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? { contextLimit: row.contextWindow } : {}),
      ...(capabilities === undefined ? {} : {
        reasoning: capabilities.has("reasoning"),
        toolCall: capabilities.has("tools"),
        attachment: media.length > 0,
        modalities: { input: ["text", ...media], output: ["text"] },
      }),
      ...(pricing === undefined ? {} : { pricing }),
    }),
  };
}
