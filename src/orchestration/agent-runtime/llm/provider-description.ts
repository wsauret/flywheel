import type { AccessProviderId } from "../../../infra/providers/llm/access/access-provider.js";
import { computeUsagePrice, servedPricing, type ServedTier } from "../../../infra/providers/llm/models/llm-helpers.js";
import type { ModelFamily } from "../../../infra/providers/llm/models/model-family.js";
import { supportsGrammarTools } from "../../../infra/providers/llm/models/model-compat.js";
import type { ModelInfo } from "../../../infra/providers/llm/models/models.js";
import { FUNCTION_TOOL_PRESENTATION, type ServingAttempt, type ToolDef, type ToolPresentation } from "./types.js";

// The facts of each wire protocol live here, apart from its adapter: a provider describes a model when it builds
// its client, and loads the adapter, with its SDK, only when it opens its first connection.

// Anthropic prices a one-hour cache write at two times the base input rate. models.dev states no one-hour rate.
export const ANTHROPIC_CACHE_RATES = { cacheReadRatio: 0.1, cacheWriteRatio: 1.25, cacheWrite1hRatio: 2 } as const;

export const GOOGLE_CACHE_RATES = { cacheReadRatio: 0.25, cacheWriteRatio: 1.0 } as const;

export const OPENAI_CACHE_RATES = { cacheReadRatio: 0.5, cacheWriteRatio: 1.0 } as const;

// Chat Completions is no one vendor's price list, so a catalog row that states no cache price bills a cached token at the
// input rate: no discount on a read, and no surcharge on a write.
export const CHAT_COMPLETIONS_CACHE_RATES = { cacheReadRatio: 1.0, cacheWriteRatio: 1.0 } as const;

export const OPENAI_RESPONSES_TOOL_PRESENTATION: ToolPresentation = Object.freeze({
  format: "openai-responses",
  present: (tool: ToolDef) => tool.wire?.kind === "custom"
    ? Object.freeze({ kind: "custom" as const, description: tool.description, inputFormat: Object.freeze({ type: "grammar" as const, syntax: tool.wire.grammar.syntax, definition: tool.wire.grammar.definition }) })
    : FUNCTION_TOOL_PRESENTATION.present(tool),
});

/** The form in which a Responses route sends its tools to `model` (ARCH-PROVIDERS-098). */
export function responsesToolPresentation(model: string): ToolPresentation {
  return supportsGrammarTools(model) ? OPENAI_RESPONSES_TOOL_PRESENTATION : FUNCTION_TOOL_PRESENTATION;
}

type Protocol = "anthropic" | "openai-responses" | "chat-completions" | "google";

/** The wire family that each protocol serves as, and the cache rates it bills when the catalog states none. */
const PROTOCOL_FAMILIES = {
  anthropic: { modelFamily: "anthropic", cacheRates: ANTHROPIC_CACHE_RATES },
  "openai-responses": { modelFamily: "openai", cacheRates: OPENAI_CACHE_RATES },
  "chat-completions": { modelFamily: "chat-completions", cacheRates: CHAT_COMPLETIONS_CACHE_RATES },
  google: { modelFamily: "google", cacheRates: GOOGLE_CACHE_RATES },
} as const satisfies { readonly [protocol in Protocol]: { readonly modelFamily: ModelFamily; readonly cacheRates: Parameters<typeof computeUsagePrice>[2] } };

export interface ProviderDescriptionOptions {
  readonly accessProvider: AccessProviderId;
  readonly protocol: Protocol;
  readonly providerHint: string;
  readonly providerOutputCap?: number;
  readonly availableModels?: ReadonlySet<string>;
  /** The tool form of a route whose model names say nothing about the model. Absent, the protocol and the model decide. */
  readonly toolPresentation?: ToolPresentation;
  readonly resolvedModelMetadata: ModelInfo;
}

/** The metadata that admission resolved for `model`. A provider reads it before it describes the model or builds its
 *  adapter. Throws when admission resolved none, because no limit, price, or capability of the model is known. */
export function requireModelMetadata(model: string, info: ModelInfo | undefined): ModelInfo {
  if (info === undefined) throw new Error(`Model info unavailable for ${model}`);
  return info;
}

/** Resolves static provider and model facts without constructing an SDK client. */
export async function describeProvider(model: string, options: ProviderDescriptionOptions): Promise<ServingAttempt> {
  const info = options.resolvedModelMetadata;
  const protocol = options.protocol;
  const outputLimit = info.outputLimit === undefined ? options.providerOutputCap : Math.min(info.outputLimit, options.providerOutputCap ?? Number.POSITIVE_INFINITY);
  return Object.freeze({
    accessProvider: options.accessProvider,
    modelFamily: PROTOCOL_FAMILIES[protocol].modelFamily,
    model,
    toolPresentation: options.toolPresentation ?? (protocol === "openai-responses" ? responsesToolPresentation(model) : FUNCTION_TOOL_PRESENTATION),
    // The Responses routes group their prompt cache by the request's prompt-cache
    // key: the OpenAI API reads the body `prompt_cache_key`, and the ChatGPT
    // backend reads the session-id header, which carries the same key (openai-helpers.ts).
    ...(protocol === "openai-responses" ? { sharedPromptPrefix: "cache-key" } : {}),
    ...(options.availableModels === undefined ? {} : { availableModels: options.availableModels }),
    contextLimit: info.contextLimit,
    ...(info.totalContextLimit === undefined ? {} : { totalContextLimit: info.totalContextLimit }),
    ...(outputLimit === undefined ? {} : { outputLimit }),
    supportsReasoning: info.reasoning,
    priceFor: (tokens: Parameters<ServingAttempt["priceFor"]>[0], servedTier?: ServedTier) => computeUsagePrice(tokens, servedPricing(info, servedTier), PROTOCOL_FAMILIES[protocol].cacheRates),
  });
}
