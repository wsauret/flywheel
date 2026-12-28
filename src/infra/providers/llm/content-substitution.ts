import { Schema } from "effect";
import type { ContentBlock, ConversationMessage } from "./conversation/conversation-message.js";

/** The canonical `LlmToolOutputPart` types that a provider can refuse. */
export const RefusedPartKindSchema = Schema.Literals(["text", "image"]);

/** A recorded decision that substitutes a note for conversation content a provider refused. It holds identities
 *  only: the decision note is the one home of the provider's reason. `withhold` replaces one tool result part; `remove`
 *  drops the tool calls of one assistant message and their results. */
export const ContentSubstitutionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("withhold"), toolUseId: Schema.NonEmptyString, partIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), partKind: RefusedPartKindSchema }),
  Schema.Struct({ kind: Schema.Literal("remove"), toolUseIds: Schema.Array(Schema.NonEmptyString).check(Schema.isNonEmpty()) }),
]);
export type ContentSubstitution = typeof ContentSubstitutionSchema.Type;

/** The canonical tool result part that a provider refusal names. */
export interface RefusedPart { readonly toolUseId: string; readonly partIndex: number; readonly kind: "text" | "image" }

type AssistantMessage = Extract<ConversationMessage, { kind: "assistant" }>;
type ToolResultMessage = Extract<ConversationMessage, { kind: "toolResult" }>;
export type DecisionMessage = Extract<ConversationMessage, { kind: "system" }> & { contentRepair: NonNullable<Extract<ConversationMessage, { kind: "system" }>["contentRepair"]> };
interface Withheld { readonly partIndex: number; readonly partKind: "text" | "image"; readonly note: string }

/** A system entry that records a refusal decision, not an ordinary notice. */
export function isDecision(message: ConversationMessage): message is DecisionMessage {
  return message.kind === "system" && message.contentRepair !== undefined;
}

/** Applies every recorded content-substitution decision in `messages` to a provider-only view. It shapes one
 *  request only and never changes stored history (ARCH-CONTEXT-010). Returns `messages` itself when no decision
 *  applies; otherwise a new array that reuses every message object the decisions do not touch. Pure: linear in
 *  the history.
 *
 *  A withhold replaces the named tool result part, when it still exists with the recorded kind, by the decision's
 *  note; the decision stays a system message, which the converters remove. A remove drops the named tool calls,
 *  an assistant message left with no block, and their results, and puts the decision's note in place of the
 *  decision as a system-origin user message. */
export function applyContentSubstitutions(messages: readonly ConversationMessage[]): readonly ConversationMessage[] {
  const withheld = new Map<string, Withheld[]>();
  const removed = new Set<string>();
  for (const message of messages) {
    if (!isDecision(message)) continue;
    const substitution = message.contentRepair;
    if (substitution.kind === "withhold") {
      const parts = withheld.get(substitution.toolUseId) ?? [];
      parts.push({ partIndex: substitution.partIndex, partKind: substitution.partKind, note: message.content });
      withheld.set(substitution.toolUseId, parts);
    } else for (const id of substitution.toolUseIds) removed.add(id);
  }
  if (withheld.size === 0 && removed.size === 0) return messages;

  const substituted: ConversationMessage[] = [];
  for (const message of messages) {
    if (message.kind === "toolResult") {
      if (removed.has(message.toolUseId)) continue;
      const parts = withheld.get(message.toolUseId);
      substituted.push(parts ? withhold(message, parts) : message);
    } else if (message.kind === "assistant") {
      const kept = removed.size === 0 ? message : withoutCalls(message, removed);
      if (kept) substituted.push(kept);
    } else if (isDecision(message) && message.contentRepair.kind === "remove") {
      substituted.push({ kind: "user", origin: "system", content: message.content });
    } else substituted.push(message);
  }
  return substituted;
}

function withhold(message: ToolResultMessage, parts: readonly Withheld[]): ToolResultMessage {
  let content: ToolResultMessage["content"] | undefined;
  for (const { partIndex, partKind, note } of parts) {
    if (message.content[partIndex]?.type !== partKind) continue;
    content ??= [...message.content];
    content[partIndex] = { type: "text", text: note };
  }
  return content ? { ...message, content } : message;
}

/** Returns the message unchanged when it names no removed call, and undefined when no block remains. */
function withoutCalls(message: AssistantMessage, removed: ReadonlySet<string>): AssistantMessage | undefined {
  if (typeof message.content === "string") return message;
  const isRemoved = (block: ContentBlock) => block.type === "tool_use" && removed.has(block.id);
  if (!message.content.some(isRemoved)) return message;
  const content = message.content.filter((block) => !isRemoved(block));
  return content.length === 0 ? undefined : { ...message, content };
}
