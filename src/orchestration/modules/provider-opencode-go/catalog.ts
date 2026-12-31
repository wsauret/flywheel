import { asRecord, isRecord, type UnknownRecord } from "../../../infra/guards/record.js";
import { canonicalizeProviderIdCatalogRow, type CatalogDiscovery, type CatalogSourceRow } from "../../../infra/providers/llm/catalog/model-catalog-resolution.js";
import { providerModelInfo } from "../../../infra/providers/llm/catalog/provider-model-info.js";
import { listedReasoningEfforts, type ModelPricing } from "../../../infra/providers/llm/models/models.js";
import { OPENCODE_GO_METADATA_PROVIDER } from "./wire.js";

const STANDARD = "deepseek-v4.1-flash"; // provider-model-literal-allow: identity -- Go lists one snapshot under two chat wires
/** Go publishes Fast as a separate wire of the same snapshot, not a second model. */
export const flashFast = { modelId: `${STANDARD}-1214`, wireModelId: `${STANDARD}-fast` };

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function pricing(row: UnknownRecord, model: string): ModelPricing {
  const text = asRecord(asRecord(row.cost)?.text);
  const input = asRecord(text?.input);
  const price = positive(input?.price);
  const output = positive(asRecord(text?.output)?.price);
  const cacheRead = positive(asRecord(input?.cache)?.read);
  if (price === undefined || output === undefined || cacheRead === undefined) return { status: "unavailable", reason: "missing-rate-card" };
  return {
    status: "available",
    rateCard: { input: price, output, cacheRead },
    provenance: { source: "provider-api", provider: OPENCODE_GO_METADATA_PROVIDER, model },
  };
}

function usageImpact(standard: UnknownRecord, fast: UnknownRecord, base: ModelPricing, priority: ModelPricing): string {
  if (base.status !== "available" || priority.status !== "available") return "Faster replies use more of your Go allowance";
  const ratio = priority.rateCard.input / base.rateCard.input;
  const monthly = asRecord(asRecord(standard.go)?.monthly_usage);
  const fastMonthly = asRecord(asRecord(fast.go)?.monthly_usage);
  // Each plan states a monthly dollar budget per wire. Equal token counts spend both the price ratio and the budget ratio.
  const shares = [["go", "Go"], ["go-plus", "Go Plus"]] as const;
  const usage = shares.flatMap(([key, name]) => {
    const normal = positive(monthly?.[key]);
    const faster = positive(fastMonthly?.[key]);
    return normal === undefined || faster === undefined ? [] : [`${Number((ratio * normal / faster).toPrecision(3))}x on ${name}`];
  });
  return `${Number(ratio.toPrecision(3))}x token price${usage.length ? `. Monthly usage: ${usage.join(", ")}` : ""}`;
}

/** Pair before the listing groups wires by snapshot. Only a matching chat pair can enable Fast. */
export function pairGoWires(discovery: CatalogDiscovery): CatalogDiscovery {
  if (discovery.kind !== "rows") return discovery;
  const fast = asRecord(discovery.rows.find((row) => asRecord(row)?.id === flashFast.wireModelId));
  if (fast === undefined) return discovery;
  const matches = (row: UnknownRecord) => row.canonical_id === `deepseek/${flashFast.modelId}` && row.type === "chat" && row.recommended_api === "chat-completions";
  const rows = discovery.rows.flatMap((raw): readonly CatalogSourceRow[] => {
    const row = canonicalizeGoRow(raw);
    if (!row) return [];
    const standard = asRecord(raw);
    if (row.wireModelId !== STANDARD || !standard || !matches(standard) || !matches(fast)) return [row];
    const base = pricing(standard, STANDARD);
    const priority = pricing(fast, flashFast.wireModelId);
    return [{
      ...row,
      resolvedMetadata: providerModelInfo({
        provider: OPENCODE_GO_METADATA_PROVIDER, id: row.modelId, pricing: base,
        ...(row.resolvedMetadata?.providerFields?.includes("reasoning") === true ? { reasoning: row.resolvedMetadata.reasoning } : {}),
        ...(row.resolvedMetadata?.reasoningEfforts === undefined ? {} : { reasoningEfforts: row.resolvedMetadata.reasoningEfforts }),
        fast: { pricing: priority, description: usageImpact(standard, fast, base, priority) },
      }),
    }];
  });
  return { kind: "decoded-rows", rows };
}

/** A Fast wire alone cannot serve a standard request. */
export function canonicalizeGoRow(raw: unknown): CatalogSourceRow | undefined {
  if (asRecord(raw)?.id === flashFast.wireModelId) return undefined;
  const canonical = canonicalizeProviderIdCatalogRow(OPENCODE_GO_METADATA_PROVIDER, raw);
  if (canonical === undefined || !isRecord(raw)) return canonical;
  const stated = asRecord(asRecord(raw.capabilities)?.reasoning);
  const efforts = listedReasoningEfforts(stated?.effort);
  const reasoning = typeof stated?.supported === "boolean" ? stated.supported : efforts?.length ? true : undefined;
  return {
    ...canonical,
    resolvedMetadata: providerModelInfo({
      provider: OPENCODE_GO_METADATA_PROVIDER,
      id: canonical.modelId,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(efforts?.length ? { reasoningEfforts: efforts } : {}),
    }),
  };
}
