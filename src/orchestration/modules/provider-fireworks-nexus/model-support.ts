import { asRecord, isRecord, type UnknownRecord } from "../../../infra/guards/record.js";
import type { CatalogSourceRow, CatalogWireIdentity } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { providerModelInfo } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import type { ModelCost, ModelFast, ModelPricing } from "../../../infra/providers/llm/models/models.js";
import { canonicalCatalogModelId } from "../../../infra/providers/model-id.js";
import { FIREWORKS_METADATA_PROVIDER, NEXUS_AUTO_WIRE_ID } from "./wire.js";

const MODEL_PREFIX = "accounts/fireworks/models/";
const NEXUS_AUTO_MODEL_ID = "nexus-auto";

/** Names the model of a standard wire, which spells a version point as `p` (`glm-5p3` is GLM 5.3), and Nexus Auto,
 *  which is a model of its own. Every other wire is a serving lane of a model or a moving alias and names no model. */
export function canonicalizeNexusWireId(wireModelId: string): CatalogWireIdentity | undefined {
  if (wireModelId === NEXUS_AUTO_WIRE_ID) return { modelId: NEXUS_AUTO_MODEL_ID };
  if (!wireModelId.startsWith(MODEL_PREFIX)) return undefined;
  return canonicalCatalogModelId(wireModelId.slice(MODEL_PREFIX.length).replace(/(\d)p(?=\d)/g, "$1."));
}

/** The rate that a row states for one kind of token, in USD per million tokens. */
function skuRate(row: UnknownRecord, sku: string): number | undefined {
  const prices: readonly unknown[] = Array.isArray(row.pricing) ? row.pricing : [];
  const amount = prices.map(asRecord).find((price) => price?.sku === sku)?.amount;
  const rate = typeof amount === "string" && amount.length > 0 ? Number(amount) : Number.NaN;
  return Number.isFinite(rate) && rate >= 0 ? rate : undefined;
}

/** Reads the rates of one row. A row without both base rates states no price. */
function rowPricing(row: UnknownRecord, wireModelId: string): Extract<ModelPricing, { status: "available" }> | undefined {
  const input = skuRate(row, "LLM input tokens (uncached)");
  const output = skuRate(row, "LLM output tokens");
  const cacheRead = skuRate(row, "LLM input tokens (cached)");
  if (input === undefined || output === undefined) return undefined;
  const rateCard: ModelCost = { input, output, ...(cacheRead === undefined ? {} : { cacheRead }) };
  return { status: "available", rateCard, provenance: { source: "provider-api", provider: FIREWORKS_METADATA_PROVIDER, model: wireModelId } };
}

function wireOf(row: UnknownRecord): string | undefined {
  const wire = row.usage_identifier ?? row.id;
  return typeof wire === "string" ? wire : undefined;
}

/** The model's Fast service: its Ultra-fast lane, else its Fast lane. */
function fastLane(lanes: readonly UnknownRecord[], standard: ModelPricing | undefined): ModelFast | undefined {
  const lane = lanes.find((row) => row.serverless_mode === "ultrafast") ?? lanes.find((row) => row.serverless_mode === "fast");
  const wire = lane === undefined ? undefined : wireOf(lane);
  if (lane === undefined || wire === undefined) return undefined;
  const pricing = rowPricing(lane, wire);
  if (pricing === undefined || standard?.status !== "available") return undefined;
  const ratio = Number((pricing.rateCard.input / standard.rateCard.input).toPrecision(3));
  return { pricing, description: `${lane.serverless_mode === "ultrafast" ? "Ultra-fast" : "Fast"} on Nexus. ${ratio}x token price` };
}

/** Nexus Auto. Its row states only its ids, so the facts here are what Auto accepted and answered on 2027-01-01. The
 *  context is the smallest one of the open models that it picks from. */
const NEXUS_AUTO_ROW: CatalogSourceRow = {
  modelId: NEXUS_AUTO_MODEL_ID, wireModelId: NEXUS_AUTO_WIRE_ID, metadata: null, transport: "chat-completions",
  resolvedMetadata: providerModelInfo({
    provider: FIREWORKS_METADATA_PROVIDER, id: NEXUS_AUTO_MODEL_ID, family: "chat-completions", name: "Nexus Auto",
    reasoning: true, reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"], toolCall: true, contextLimit: 1_048_573,
    attachment: true, modalities: { input: ["text", "image"], output: ["text"] },
    pricing: { status: "unavailable", reason: "response-stated" },
  }),
};

/** Joins the rows of the list, which states one row for each serving lane of a model, into one row for each model on
 *  its standard lane. A row that returns no text, such as an embedding model, is no chat model. */
export function nexusCatalogRows(rows: readonly unknown[]): readonly CatalogSourceRow[] {
  const records = rows.filter(isRecord);
  return records.flatMap((row): readonly CatalogSourceRow[] => {
    const wireModelId = wireOf(row);
    if (wireModelId === NEXUS_AUTO_WIRE_ID) return [NEXUS_AUTO_ROW];
    if (row.serverless_mode !== "standard" || wireModelId === undefined) return [];
    if (!Array.isArray(row.output_modalities) || !row.output_modalities.includes("text")) return [];
    const identity = canonicalizeNexusWireId(wireModelId);
    if (identity === undefined) return [];
    const pricing = rowPricing(row, wireModelId);
    const fast = fastLane(records.filter((lane) => lane.id === row.id), pricing);
    const image = Array.isArray(row.input_modalities) && row.input_modalities.includes("image");
    return [{
      ...identity, wireModelId, metadata: null, transport: "chat-completions",
      resolvedMetadata: providerModelInfo({
        provider: FIREWORKS_METADATA_PROVIDER, id: identity.modelId, family: "chat-completions",
        ...(typeof row.display_name === "string" && row.display_name.length > 0 ? { name: row.display_name } : {}),
        ...(typeof row.context_length === "number" && Number.isSafeInteger(row.context_length) && row.context_length > 0 ? { contextLimit: row.context_length } : {}),
        attachment: image, modalities: { input: image ? ["text", "image"] : ["text"], output: ["text"] },
        ...(pricing === undefined ? {} : { pricing }), ...(fast === undefined ? {} : { fast }),
      }),
    }];
  });
}
