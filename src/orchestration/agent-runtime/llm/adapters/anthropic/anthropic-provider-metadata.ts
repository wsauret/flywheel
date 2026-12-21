import { asRecord } from "../../../../../infra/guards/record.js";
import { DebugLog } from "../../../../../infra/diagnostics/debug-log.js";

const BINDING_REASONS = new Set(["model_binding_mismatch", "prefix_binding_mismatch", "organization_binding_mismatch", "end_user_binding_mismatch"]);

interface TransformationCounts {
  readonly removedThinking: { readonly [reason: string]: number };
  readonly otherTransformations: number;
}

/** The final message delta can replace the start report after server-side fallback, even with an empty list. */
export function anthropicTransformations(source: unknown, previous?: TransformationCounts): TransformationCounts | undefined {
  const transformations = asRecord(source)?.input_transformations;
  if (!Array.isArray(transformations)) return previous;
  if (transformations.length === 0) return undefined;
  const removedThinking: { [reason: string]: number } = {};
  let otherTransformations = 0;
  for (const item of transformations) {
    const change = asRecord(item);
    if (change?.type !== "thinking_dropped") {
      otherTransformations += 1;
      continue;
    }
    const reason = typeof change.reason === "string" && BINDING_REASONS.has(change.reason) ? change.reason : "other";
    removedThinking[reason] = (removedThinking[reason] ?? 0) + 1;
  }
  return { removedThinking, otherTransformations };
}

/** Records the final transformation report once, without paths or unrecognized provider text (ARCH-CONTEXT-043). */
export function recordAnthropicTransformations(counts: TransformationCounts | undefined, responseId: string, model: string): void {
  if (!counts) return;
  DebugLog.record({
    type: "model.input_transformations.reported",
    notable: Object.keys(counts.removedThinking).length > 0,
    payload: { responseId, model, state: "reported", ...counts },
  });
}

interface AnthropicProviderMetadata {
  [key: string]: unknown;
}

export function anthropicProviderMetadata(event: unknown): AnthropicProviderMetadata {
  const data = asRecord(event);
  const delta = asRecord(data?.delta);
  const contentBlock = asRecord(data?.content_block);
  const message = asRecord(data?.message);
  return {
    index: data?.index,
    deltaType: delta?.type,
    ...(typeof delta?.estimated_tokens === "number" ? { estimatedTokens: delta.estimated_tokens } : {}),
    contentBlockType: contentBlock?.type,
    responseId: message?.id,
    // The served model, as `message_start` names it: a dated id, never content.
    ...(typeof message?.model === "string" ? { responseModel: message.model } : {}),
    hasUsage: data?.usage !== undefined,
  };
}
