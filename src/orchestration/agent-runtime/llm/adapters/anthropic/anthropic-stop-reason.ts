import { Log } from "../../../../../infra/diagnostics/log.js";
import type { CompletedStopReason } from "../../../../../infra/providers/llm/conversation/messages.js";

const log = Log.create({ service: "llm-anthropic" });

type AnthropicStopResolution =
  | { readonly truncated: true }
  | { readonly truncated?: undefined; readonly stopReason: CompletedStopReason };

/** Maps a raw Anthropic stop_reason wire value to the canonical completed
 *  stop reason plus the reactions the stream loop owes it: `truncated` throws
 *  the typed length-recovery error. */
export function resolveAnthropicStopReason(raw: string): AnthropicStopResolution {
  // `model_context_window_exceeded` is truncation by the context ceiling
  // rather than by max_tokens; both get length semantics.
  if (raw === "max_tokens" || raw === "model_context_window_exceeded") return { truncated: true };
  // `pause_turn` (Anthropic paused; client should resubmit unchanged) maps to
  // `end_turn` so the agent loop treats it as a normal stop.
  if (raw === "pause_turn") return { stopReason: "end_turn" };
  // `refusal` / `sensitive` surface as `content_filter` so the loop doesn't
  // silently treat them like a successful end_turn.
  if (raw === "refusal" || raw === "sensitive") return { stopReason: "content_filter" };
  if (raw === "end_turn" || raw === "stop_sequence" || raw === "tool_use") return { stopReason: raw };
  // A wire value this adapter does not know stays "unknown" instead of leaking
  // into the LlmStopReason union as a raw string.
  log.warn("Anthropic stream: unknown stop_reason", { stopReason: raw });
  return { stopReason: "unknown" };
}
