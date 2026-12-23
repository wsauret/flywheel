import {
  applyProviderExtraBody,
  OPENAI_RESPONSES_RESERVED_BODY_KEYS,
  type OpenAIReasoningSummary,
  type ProviderRequestOptions,
} from "../../../../../infra/providers/llm/access/provider-options.js";
import type { ServedTier } from "../../../../../infra/providers/llm/models/llm-helpers.js";
import type { ModelInfo } from "../../../../../infra/providers/llm/models/models.js";
import type { StreamOptions } from "../../types.js";
import { supportsParallelToolCalls } from "../../../../../infra/providers/llm/models/model-compat.js";

export interface UnknownFields { [key: string]: unknown }

function isRecord<Value>(value: Value): value is Value & UnknownFields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function openAIReasoningSummary(
  providerOptions: ProviderRequestOptions | undefined,
): Exclude<OpenAIReasoningSummary, "off"> | undefined {
  const summary = providerOptions?.openai?.reasoning_summary ?? "auto";
  return summary === "off" ? undefined : summary;
}

/** The service tier that a request asks for. An explicit `service_tier` wins over the role's speed. Fast asks for the
 *  fast tier only on a route that offers it for the model: the ChatGPT backend takes the tier id of its own catalog,
 *  and the OpenAI API takes the tier's current name. */
export function openAIRequestServiceTier(
  options: Pick<StreamOptions, "providerOptions" | "speed">,
  info: Pick<ModelInfo, "fast">,
  isChatGPT: boolean,
): string | undefined {
  const explicit = options.providerOptions?.openai?.service_tier;
  if (explicit !== undefined) return explicit;
  return options.speed === "fast" && info.fast !== undefined ? (isChatGPT ? "priority" : "fast") : undefined;
}

/** The tier that OpenAI billed. The API reports the tier that it served, so a request that fell back to standard
 *  service reports "default". The ChatGPT backend reports "default" for every request and never confirms the tier, so
 *  there the requested tier counts. */
export function openAIServedTier(requested: string | undefined, reported: string | undefined, isChatGPT: boolean): ServedTier | undefined {
  const tier = isChatGPT ? requested ?? reported : reported;
  if (tier === "flex") return "flex";
  // "fast" is OpenAI's current name of priority processing, and older models still report the former one.
  return tier === "fast" || tier === "priority" ? "fast" : undefined;
}

export function applyOpenAIResponsesOptions(
  params: UnknownFields,
  input: {
    model: string;
    hasTools: boolean;
    isChatGPT?: boolean;
    providerOptions: ProviderRequestOptions | undefined;
    serviceTier: string | undefined;
  },
): void {
  const options = input.providerOptions?.openai;
  // ChatGPT path (ChatGPT backend): send `parallel_tool_calls: true` and
  // `tool_choice: "auto"` on every request, the wire shape that the backend
  // expects. Explicit tool_choice set by the caller (via
  // `StreamOptions.toolChoice` and `buildOpenAIParams`) wins over the default "auto".
  if (input.isChatGPT) {
    if (options?.parallel_tool_calls !== false) params.parallel_tool_calls = true;
    if (input.hasTools && params.tool_choice === undefined) params.tool_choice = "auto";
  } else if (input.hasTools && options?.parallel_tool_calls !== false && supportsParallelToolCalls(input.model)) {
    // OpenAI API path: o-series models (o1, o3, o4-mini) reject
    // `parallel_tool_calls`. gpt-5 + non-reasoning models accept it.
    params.parallel_tool_calls = true;
  }

  // `text.verbosity` defaults to "low" only on the ChatGPT subscription path.
  // On plain OpenAI API path, omit so the API default ("medium") applies
  // unless the user explicitly opts in via `providerOptions.openai.text_verbosity`.
  const verbosity = options?.text_verbosity ?? (input.isChatGPT ? "low" : undefined);
  if (verbosity) {
    params.text = { ...(isRecord(params.text) ? params.text : {}), verbosity };
  }

  if (input.serviceTier !== undefined) params.service_tier = input.serviceTier;

  applyProviderExtraBody(params, options?.extra_body, OPENAI_RESPONSES_RESERVED_BODY_KEYS);
}
