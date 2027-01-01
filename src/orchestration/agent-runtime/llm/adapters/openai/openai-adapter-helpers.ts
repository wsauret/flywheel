import type { ResponseCreateParamsStreaming, ResponseInput } from "openai/resources/responses/responses.js";
import type { AccessProviderId } from "../../../../../infra/providers/llm/access/access-provider.js";
import { toOpenAIResponsesRequestInput, type ReasoningEffortUpdates } from "../../conversions/openai-responses.js";
import type { ReasoningEffort } from "../../../../../infra/providers/llm/models/models.js";
import { sanitizeSurrogates } from "../../history/sanitize-unicode.js";
import { extractSystemPrompt } from "./openai-helpers.js";
import { renderSystemPrompt, stableSystemPrompt, type SystemPromptTiers } from "../../system-prompt-tiers.js";
import { OPENAI_RESPONSES_TOOL_PRESENTATION } from "../../provider-description.js";
import type { StreamOptions, ToolPresentation } from "../../types.js";
import type { ConversationMessage } from "../../../../../infra/providers/llm/conversation/conversation-message.js";
import type { ProviderHistoryTarget } from "../../history/provider-history.js";

export function createOpenAITools(
  tools: StreamOptions["tools"],
  presentation: ToolPresentation,
): ResponseCreateParamsStreaming["tools"] {
  return tools.map((tool) => {
    const descriptor = presentation.present(tool);
    return descriptor.kind === "custom"
      ? {
          type: "custom" as const,
          name: tool.name,
          description: descriptor.description,
          format: descriptor.inputFormat,
        }
      : {
          type: "function" as const,
          name: tool.name,
          description: descriptor.description,
          parameters: descriptor.inputFormat,
          strict: false,
        };
  });
}

/** The system prompt of a Responses request: the request's tiers, or the system message of a history that carries the
 *  prompt itself. */
export function resolveOpenAISystemPrompt(options: {
  messages: ConversationMessage[];
  systemPrompt?: SystemPromptTiers;
}): SystemPromptTiers {
  const { messages, systemPrompt } = options;
  return systemPrompt && renderSystemPrompt(systemPrompt) ? systemPrompt : stableSystemPrompt(extractSystemPrompt(messages));
}

/** How a route ends a cached prefix inside the system prompt. `item`: where an input item ends. `breakpoint`: where
 *  an item ends with an explicit breakpoint. */
export type OpenAIPromptCacheBoundary = "item" | "breakpoint";

/**
 * The system prompt as the opening items of a Responses request, with the developer role (ARCH-PROVIDERS-084). With a
 * `boundary`, each tier is its own item, so agents that share the stable or the session tier read it from the cache
 * although each agent's own text follows. Without one the prompt is one item: a server that renders the input through a
 * chat template can refuse a second system message. Sanitized like every other outbound string: an unpaired surrogate
 * in the prompt fails the whole request.
 */
export function openAIDeveloperItems(
  systemPrompt: SystemPromptTiers,
  boundary: OpenAIPromptCacheBoundary | undefined,
): ResponseInput {
  const item = (text: string, breakpoint: boolean): ResponseInput[number] => ({
    role: "developer",
    content: [{ type: "input_text", text: sanitizeSurrogates(text), ...(breakpoint ? { prompt_cache_breakpoint: { mode: "explicit" as const } } : {}) }],
  });
  if (boundary === undefined) {
    const text = renderSystemPrompt(systemPrompt);
    return text ? [item(text, false)] : [];
  }
  const { stable, session, conversation } = systemPrompt;
  const shared = boundary === "breakpoint";
  // The breakpoint that OpenAI places at the last message covers the conversation tier.
  return ([[stable, shared], [session, shared], [conversation, false]] as const)
    .filter(([tier]) => tier.length > 0)
    .map(([tier, breakpoint]) => item(tier, breakpoint));
}

/** The replay identity that a Responses adapter stamps on its turns and lowers history for. */
export function openAIResponsesTarget(accessProvider: AccessProviderId, model: string): ProviderHistoryTarget {
  return { accessProvider, provider: "openai", api: "openai-responses", model, sharedHost: false };
}

/** The input of a Responses request, the same input without the system prompt, and the request-level effort. */
interface OpenAIResponseInput {
  readonly input: ResponseInput;
  readonly history: ResponseInput;
  readonly reasoningEffort: ReasoningEffort | undefined;
}

/**
 * The input of a Responses request: the system prompt's `developer` items (`openAIDeveloperItems`), then the history.
 * With `effortUpdates`, a change of effort inside the conversation is an appended configuration update and
 * `reasoningEffort` is the conversation's baseline (ARCH-CONTEXT-041); without it `reasoningEffort` is undefined and
 * the request runs at its own effort. `history` is the input without the system prompt.
 */
export function buildOpenAIResponseInput(options: {
  developer: ResponseInput;
  messages: ConversationMessage[];
  accessProvider: AccessProviderId;
  model: string;
  supportsImages: boolean;
  labelImage?: StreamOptions["labelImage"];
  labelPersonMessage?: StreamOptions["labelPersonMessage"];
  tools: StreamOptions["tools"];
  toolPresentation: ToolPresentation;
  effortUpdates?: ReasoningEffortUpdates;
}): OpenAIResponseInput {
  const converted = toOpenAIResponsesRequestInput(
    {
      ...openAIResponsesTarget(options.accessProvider, options.model),
      supportsImages: options.supportsImages,
      ...(options.labelImage === undefined ? {} : { labelImage: options.labelImage }),
      ...(options.labelPersonMessage === undefined ? {} : { labelPersonMessage: options.labelPersonMessage }),
      ...(options.toolPresentation === OPENAI_RESPONSES_TOOL_PRESENTATION
        ? { customToolNames: new Set(options.tools.filter((tool) => tool.wire?.kind === "custom").map((tool) => tool.name)) }
        : {}),
    },
    options.messages,
    options.effortUpdates,
  );
  // SAFETY: the converter returns our canonical OpenAIResponseInputItem[] (the hand-built Responses-input union in
  // conversions/openai-responses.ts), which is structurally a wire-compatible subset of the SDK's ResponseInputItem
  // union, except that a `configuration_update` effort is a models.dev wire tier, which can lead the SDK's effort union.
  // The converter is the single producer of these items; the cast crosses our canonical shape into the SDK input type
  // at the one adapter boundary.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: convert the canonical response input union to the SDK wire union
  const history = converted.input as ResponseInput;
  return { input: [...options.developer, ...history], history, reasoningEffort: converted.reasoningEffort };
}
