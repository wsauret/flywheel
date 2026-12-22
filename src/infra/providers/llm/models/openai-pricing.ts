import { Log } from "../../../diagnostics/log.js";
import { loggedOperation } from "../../../diagnostics/operation-log.js";
import type { CatalogJsonValue } from "../../catalog-model-offering.js";
import type { MeasuredUsageEntry } from "../usage/usage-entry.js";
import type { ModelPricing } from "./models.js";

const log = Log.create({ service: "openai-pricing" });

const PRICING_URL = "https://developers.openai.com/api/docs/pricing.md";
const MAX_PRICING_BYTES = 512 * 1024;
const LONG_CONTEXT_THRESHOLD = 272_000;
const COMPLETED_REFRESH_WINDOW_MS = 5_000;
let currentPricing: ReadonlyMap<string, OpenAiRateCard> = new Map();
let currentImagePricing: ReadonlyMap<string, OpenAiImageRates> = new Map();
let refreshInFlight: Promise<void> | undefined;
let refreshCompletedAt = Number.NEGATIVE_INFINITY;

interface OpenAiRateTier {
  readonly input: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly output: number;
}

interface OpenAiRateCard extends OpenAiRateTier {
  readonly highContext?: OpenAiRateTier & { readonly threshold: number };
}

/** USD for one million tokens of each kind that an image request uses. */
interface OpenAiImageRates {
  readonly textInput: number;
  readonly imageInput: number;
  readonly imageOutput: number;
}

function price(value: string): number | undefined {
  const normalized = value.trim();
  if (normalized === "-") return undefined;
  if (!/^\$\d+(?:\.\d+)?$/.test(normalized)) return undefined;
  const parsed = Number(normalized.slice(1));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Reads one input, cached input, cache write, output column group. Input and output are required. */
function rateTier([inputCell, cacheReadCell, cacheWriteCell, outputCell]: readonly string[]): OpenAiRateTier | undefined {
  const input = price(inputCell ?? "");
  const output = price(outputCell ?? "");
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = price(cacheReadCell ?? "");
  const cacheWrite = price(cacheWriteCell ?? "");
  return { input, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }), output };
}

/** Parses only OpenAI's named Standard table. Any structural drift fails closed. */
function parseOpenAiStandardPricing(markdown: string): ReadonlyMap<string, OpenAiRateCard> {
  const start = markdown.indexOf("### Standard pricing data");
  if (start < 0) return new Map();
  const rest = markdown.slice(start);
  const end = rest.slice(1).search(/\n### /);
  const section = end < 0 ? rest : rest.slice(0, end + 1);
  const result = new Map<string, OpenAiRateCard>();
  for (const line of section.split("\n")) {
    if (!line.startsWith("| ") || line.startsWith("| Model ") || line.startsWith("| ---")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length !== 9 || !/^[a-z0-9][a-z0-9._-]*(?: \(<[^)]+\))?$/.test(cells[0] ?? "")) continue;
    const model = cells[0]?.replace(/ \(<[^)]+\)$/, "");
    if (!model || result.has(model)) return new Map();
    // A "-" cell means OpenAI lists no rate for that column, as for cache writes on older models.
    const short = rateTier(cells.slice(1, 5));
    if (short === undefined) continue;
    const long = rateTier(cells.slice(5, 9));
    result.set(model, { ...short, ...(long === undefined ? {} : { highContext: { threshold: LONG_CONTEXT_THRESHOLD, ...long } }) });
  }
  return result;
}

const IMAGE_TABLE_HEADER = "| Model | Modality | Input | Output | Cached input |";

/** Parses the Standard table of the page's Images section, which states an Image row and a Text row for each model.
 *  The Batch table follows it in the same section under the same header. Any structural drift fails closed. */
function parseOpenAiImagePricing(markdown: string): ReadonlyMap<string, OpenAiImageRates> {
  const section = markdown.slice(Math.max(0, markdown.indexOf('<a id="image-generation"></a>')));
  const header = section.indexOf(IMAGE_TABLE_HEADER);
  const lead = section.slice(0, header).split("\n").map((line) => line.trim());
  if (header < 0 || lead[0] !== '<a id="image-generation"></a>' || !lead.includes("Standard") || lead.includes("Batch")) return new Map();
  const rows = new Map<string, { input: number; output: number | undefined }>();
  for (const line of section.slice(header).split("\n").slice(2)) {
    if (!line.startsWith("| ")) break;
    const [model, modality, inputCell, outputCell] = line.split("|").slice(1, -1).map((cell) => cell.trim());
    const input = price(inputCell ?? "");
    const key = `${model} ${modality}`;
    if (input === undefined || rows.has(key)) return new Map();
    rows.set(key, { input, output: price(outputCell ?? "") });
  }
  return new Map([...rows].flatMap(([key, image]) => {
    if (!key.endsWith(" Image") || image.output === undefined) return [];
    const model = key.slice(0, -" Image".length);
    const text = rows.get(`${model} Text`);
    return text === undefined ? [] : [[model, { textInput: text.input, imageInput: image.input, imageOutput: image.output }] as const];
  }));
}

interface OpenAiPriceTables {
  readonly standard: ReadonlyMap<string, OpenAiRateCard>;
  readonly images: ReadonlyMap<string, OpenAiImageRates>;
}

/** Fetches the official rate cards. Pricing is optional enrichment, so every
 *  failure records once and yields empty cards that keep the last good ones. */
async function fetchOpenAiPricing(signal: AbortSignal): Promise<OpenAiPriceTables> {
  try {
    return await loggedOperation({
      log,
      operation: "OpenAI pricing refresh",
      level: "debug",
      failureLevel: "warn",
      summarize: ({ standard, images }) => ({ models: standard.size, imageModels: images.size }),
    }, async () => {
      const response = await fetch(PRICING_URL, { signal });
      const contentType = response.headers.get("content-type");
      if (!response.ok) throw new TypeError(`OpenAI pricing request failed with status ${response.status}`);
      if (contentType?.startsWith("text/markdown") !== true) throw new TypeError(`OpenAI pricing response has content type ${contentType ?? "none"}`);
      const length = Number(response.headers.get("content-length"));
      if (Number.isFinite(length) && length > MAX_PRICING_BYTES) throw new TypeError("OpenAI pricing response exceeds the size limit");
      const markdown = await readBoundedText(response, MAX_PRICING_BYTES);
      return { standard: parseOpenAiStandardPricing(markdown), images: parseOpenAiImagePricing(markdown) };
    });
  } catch {
    return { standard: new Map(), images: new Map() };
  }
}

/** The official rates of the image models, by model, as the last completed refresh read them. */
export function currentOpenAiImagePricing(): ReadonlyMap<string, OpenAiImageRates> {
  return currentImagePricing;
}

/** Prices one image request on the official rates, or states that `model` has none. */
export function openAiImagePrice(model: string, tokens: { readonly textInput: number; readonly imageInput: number; readonly imageOutput: number }, rates: ReadonlyMap<string, OpenAiImageRates>): MeasuredUsageEntry["price"] {
  const rate = rates.get(model);
  if (rate === undefined) return { kind: "unavailable", reason: "missing-rate-card" };
  return {
    kind: "priced",
    estimatedUsd: (tokens.textInput * rate.textInput + tokens.imageInput * rate.imageInput + tokens.imageOutput * rate.imageOutput) / 1_000_000,
    rateCard: { ...rate },
    provenance: JSON.stringify({ source: "provider-docs", provider: "openai", model }),
  };
}

/** Returns the last completed official OpenAI rate-card snapshot without I/O. */
export function currentOpenAiStandardPricing(): ReadonlyMap<string, OpenAiRateCard> {
  return currentPricing;
}

/** Coalesces optional provider-document enrichment. Callers never await it for model admission. */
export function refreshOpenAiStandardPricing(): Promise<void> {
  if (Date.now() - refreshCompletedAt < COMPLETED_REFRESH_WINDOW_MS) return Promise.resolve();
  refreshInFlight ??= fetchOpenAiPricing(AbortSignal.timeout(10_000))
    .then(({ standard, images }) => {
      if (standard.size > 0) currentPricing = standard;
      if (images.size > 0) currentImagePricing = images;
    })
    .finally(() => {
      refreshCompletedAt = Date.now();
      refreshInFlight = undefined;
    });
  return refreshInFlight;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new TypeError("OpenAI pricing response body is missing");
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    byteLength += next.value.byteLength;
    if (byteLength > maxBytes) {
      await reader.cancel();
      throw new TypeError("OpenAI pricing response exceeds the size limit");
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export function openAiPricingMetadata(model: string, rateCards: ReadonlyMap<string, OpenAiRateCard>): CatalogJsonValue | undefined {
  const rateCard = rateCards.get(model);
  return rateCard === undefined ? undefined : {
    standardPricing: {
      ...rateTierMetadata(rateCard),
      ...(rateCard.highContext === undefined ? {} : { highContext: { threshold: rateCard.highContext.threshold, ...rateTierMetadata(rateCard.highContext) } }),
    },
  };
}

function rateTierMetadata(tier: OpenAiRateTier) {
  return {
    input: tier.input,
    output: tier.output,
    ...(tier.cacheRead === undefined ? {} : { cacheRead: tier.cacheRead }),
    ...(tier.cacheWrite === undefined ? {} : { cacheWrite: tier.cacheWrite }),
  };
}

export function openAiPricingFromMetadata(value: unknown, model: string): ModelPricing | undefined {
  if (!isRecord(value) || !isRecord(value.standardPricing)) return undefined;
  const rate = value.standardPricing;
  if (!nonNegative(rate.input) || !nonNegative(rate.output)
    || !optionalNonNegative(rate.cacheRead) || !optionalNonNegative(rate.cacheWrite) || !optionalNonNegative(rate.reasoning)) return undefined;
  if (rate.highContext !== undefined && (!isRecord(rate.highContext)
    || !positiveInteger(rate.highContext.threshold)
    || !nonNegative(rate.highContext.input)
    || !nonNegative(rate.highContext.output)
    || !optionalNonNegative(rate.highContext.cacheRead)
    || !optionalNonNegative(rate.highContext.cacheWrite)
    || !optionalNonNegative(rate.highContext.reasoning))) return undefined;
  const high = isRecord(rate.highContext) ? rate.highContext : undefined;
  const highThreshold = high?.threshold;
  const highInput = high?.input;
  const highOutput = high?.output;
  return {
    status: "available",
    rateCard: {
      input: rate.input,
      output: rate.output,
      ...(typeof rate.cacheRead === "number" ? { cacheRead: rate.cacheRead } : {}),
      ...(typeof rate.cacheWrite === "number" ? { cacheWrite: rate.cacheWrite } : {}),
      ...(typeof rate.reasoning === "number" ? { reasoning: rate.reasoning } : {}),
      ...(typeof highThreshold !== "number" || typeof highInput !== "number" || typeof highOutput !== "number" ? {} : {
        highContext: {
          threshold: highThreshold,
          input: highInput,
          output: highOutput,
          ...(typeof high?.cacheRead === "number" ? { cacheRead: high.cacheRead } : {}),
          ...(typeof high?.cacheWrite === "number" ? { cacheWrite: high.cacheWrite } : {}),
          ...(typeof high?.reasoning === "number" ? { reasoning: high.reasoning } : {}),
        },
      }),
    },
    provenance: { source: "provider-docs", provider: "openai", model },
  };
}

interface UnknownRecord { readonly [key: string]: unknown }

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function optionalNonNegative(value: unknown): boolean {
  return value === undefined || nonNegative(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
