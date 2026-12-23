import { Option, Schema } from "effect";

export const MAX_MODELS_DOCUMENT_BYTES = 8 * 1024 * 1024;
export type ModelsDevCatalogProvenance = "live" | "last-known-good" | "bundled";

// models.dev is an external boundary. Validate only fields normalization
// consumes, so unused external metadata never enters the admitted catalog.
const RawModelCostTierSchema = Schema.Struct({
  input: Schema.optionalKey(Schema.Number),
  output: Schema.optionalKey(Schema.Number),
  cache_read: Schema.optionalKey(Schema.Number),
  cache_write: Schema.optionalKey(Schema.Number),
  reasoning: Schema.optionalKey(Schema.Number),
});

// `tier` stays unknown so a tier kind or shape that normalization does not
// read never fails document admission; normalization reads only context tiers.
const RawModelPriceTierSchema = Schema.Struct({
  ...RawModelCostTierSchema.fields,
  tier: Schema.optionalKey(Schema.Unknown),
});

const RawModelCostSchema = Schema.Struct({
  ...RawModelCostTierSchema.fields,
  context_over_200k: Schema.optionalKey(RawModelCostTierSchema),
  tiers: Schema.optionalKey(Schema.Array(RawModelPriceTierSchema)),
});

const RawModelSchema = Schema.Struct({
  id: Schema.String,
  canonical_model_id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  family: Schema.optionalKey(Schema.String),
  release_date: Schema.optionalKey(Schema.String),
  knowledge: Schema.optionalKey(Schema.String),
  last_updated: Schema.optionalKey(Schema.String),
  open_weights: Schema.optionalKey(Schema.Boolean),
  reasoning: Schema.optionalKey(Schema.Boolean),
  tool_call: Schema.optionalKey(Schema.Boolean),
  attachment: Schema.optionalKey(Schema.Boolean),
  temperature: Schema.optionalKey(Schema.Boolean),
  // models.dev writes `true` or `{ field }`; normalization reads only the
  // object form, so an unfamiliar shape never fails document admission.
  interleaved: Schema.optionalKey(Schema.Unknown),
  // Request modes such as `modes.fast`. They stay unknown for the same reason, and `fastModeOf` reads the one it knows.
  experimental: Schema.optionalKey(Schema.Unknown),
  reasoning_options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        values: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      }),
    ),
  ),
  limit: Schema.optionalKey(
    Schema.Struct({
      context: Schema.optionalKey(Schema.Number),
      input: Schema.optionalKey(Schema.Number),
      output: Schema.optionalKey(Schema.Number),
    }),
  ),
  cost: Schema.optionalKey(RawModelCostSchema),
  modalities: Schema.optionalKey(
    Schema.Struct({
      input: Schema.optionalKey(Schema.Array(Schema.String)),
      output: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  provider: Schema.optionalKey(
    Schema.Struct({
      npm: Schema.optionalKey(Schema.String),
    }),
  ),
});

const RawProviderSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.String,
  env: Schema.optionalKey(Schema.Array(Schema.String)),
  npm: Schema.optionalKey(Schema.String),
  models: Schema.Record(Schema.String, RawModelSchema),
});

const RawApiSchema = Schema.Record(Schema.String, RawProviderSchema);
const RawModelMapSchema = Schema.Record(Schema.String, RawModelSchema);
const RawCombinedCatalogSchema = Schema.Struct({
  models: RawModelMapSchema,
  providers: RawApiSchema,
});

export type RawModelCost = typeof RawModelCostSchema.Type;
type RawModelCostTier = typeof RawModelCostTierSchema.Type;

/** The long-context price steps of a models.dev cost, smallest first. Each
 *  entry prices a whole request whose prompt is larger than `size` tokens.
 *  The `tiers` array states the real step sizes; the older
 *  `context_over_200k` field counts only when no context tier exists. Tiers of
 *  another kind, or without a positive integer size, are ignored. */
export function contextPriceSteps(cost: RawModelCost): readonly { readonly size: number; readonly price: RawModelCostTier }[] {
  const steps = (cost.tiers ?? []).flatMap((price) => {
    const tier = price.tier;
    if (!isUnknownRecord(tier) || tier.type !== "context") return [];
    const size = tier.size;
    return typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? [{ size, price }] : [];
  });
  if (steps.length > 0) return steps.toSorted((left, right) => left.size - right.size);
  return cost.context_over_200k === undefined ? [] : [{ size: 200_000, price: cost.context_over_200k }];
}
export type RawModel = typeof RawModelSchema.Type;

/** The fast mode that models.dev states for one provider's model. */
export interface RawFastMode {
  readonly cost?: RawModelCost;
  readonly headers?: { readonly [name: string]: string };
  /** The mode is a service tier, which keeps the model's long-context price step. A mode that sets the request's speed
   *  has one rate over the whole context window. */
  readonly serviceTier: boolean;
}

const decodeRawModelCost = Schema.decodeUnknownOption(RawModelCostSchema);
const decodeHeaders = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String));

/** Reads `experimental.modes.fast`. A shape that Flywheel does not know offers no fast mode, and never fails the document. */
export function fastModeOf(model: RawModel): RawFastMode | undefined {
  const modes = isUnknownRecord(model.experimental) ? model.experimental.modes : undefined;
  const fast = isUnknownRecord(modes) ? modes.fast : undefined;
  const request = isUnknownRecord(fast) ? fast.provider : undefined;
  if (!isUnknownRecord(fast) || !isUnknownRecord(request) || !isUnknownRecord(request.body)) return undefined;
  const serviceTier = request.body.service_tier === "priority" || request.body.service_tier === "fast";
  if (!serviceTier && request.body.speed !== "fast") return undefined;
  const headers = request.headers === undefined ? Option.some(undefined) : decodeHeaders(request.headers);
  // The provider refuses a request without its header, so a header that cannot be read leaves no usable mode.
  if (Option.isNone(headers)) return undefined;
  const cost = Option.getOrUndefined(decodeRawModelCost(fast.cost));
  return {
    serviceTier,
    ...(cost !== undefined && validCost(cost) ? { cost } : {}),
    ...(headers.value === undefined ? {} : { headers: headers.value }),
  };
}
export type RawApi = typeof RawApiSchema.Type;
type RawModelMap = typeof RawModelMapSchema.Type;

export interface AdmittedModelsDocument {
  readonly document: RawApi;
  readonly modelMap: RawModelMap;
  readonly providerOrder: readonly string[];
  readonly provenance: ModelsDevCatalogProvenance;
}

/** Admits one complete combined models.dev document after enforcing its byte, schema,
 * and plausibility contracts. Throws on invalid content. All runtime and
 * snapshot publication paths use this boundary before exposing document content. */
export function admitModelsDocument(bytes: Uint8Array | string): AdmittedModelsDocument {
  const encoded = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  if (encoded.byteLength === 0) throw new Error("models.dev document is empty");
  if (encoded.byteLength > MAX_MODELS_DOCUMENT_BYTES) throw new Error("models.dev document exceeds 8 MiB");
  const parsed: unknown = JSON.parse(new TextDecoder().decode(encoded));
  if (!isUnknownRecord(parsed) || !Object.hasOwn(parsed, "models") || !Object.hasOwn(parsed, "providers") || Object.keys(parsed).length !== 2) {
    throw new Error("models.dev document is not a combined catalog");
  }
  const { models: modelMap, providers: document } = Schema.decodeUnknownSync(RawCombinedCatalogSchema)(parsed);
  assertPlausibleDocument(document);
  assertValidCosts(document);
  assertValidModelCosts(modelMap);
  if (Object.keys(modelMap).length === 0) throw new Error("models.dev model map is empty");
  for (const [identity, model] of Object.entries(modelMap)) {
    if (model.id !== identity) throw new Error("models.dev model map identity does not match its row");
  }
  return { document, modelMap, providerOrder: Object.keys(document), provenance: "live" };
}

function assertPlausibleDocument(document: RawApi): void {
  const providerOrder = Object.keys(document);
  if (providerOrder.length < 10 || Object.keys(document.anthropic?.models ?? {}).length === 0) {
    throw new Error("models.dev document is implausible");
  }
}

function assertValidCosts(document: RawApi): void {
  for (const provider of Object.values(document)) {
    assertValidModelCosts(provider.models);
  }
}

function assertValidModelCosts(models: RawModelMap): void {
  for (const model of Object.values(models)) {
    if (model.cost !== undefined && !validCost(model.cost)) throw new Error("models.dev model cost is invalid");
  }
}

function validCost(cost: RawModelCost): boolean {
  if (![cost.input, cost.output, cost.cache_read, cost.cache_write, cost.reasoning].every(optionalNonNegative)) return false;
  return contextPriceSteps(cost).every(({ price }) =>
    [price.input, price.output, price.cache_read, price.cache_write, price.reasoning].every(optionalNonNegative));
}

function optionalNonNegative(value: number | undefined): boolean {
  return value === undefined || (Number.isFinite(value) && value >= 0);
}

interface UnknownRecord {
  readonly [key: string]: unknown;
}

function isUnknownRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
