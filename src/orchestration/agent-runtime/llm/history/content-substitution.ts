import type { AccessProviderId } from "../../../../infra/providers/llm/access/access-provider.js";
import { isDecision, type DecisionMessage, type RefusedPart } from "../../../../infra/providers/llm/content-substitution.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import type { ContentBlock, ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";

interface Refusal { readonly reason: string; readonly part?: RefusedPart; readonly reportBlocker?: string }

const log = Log.create({ service: "content-substitution" });

/** The decision for one provider content refusal against the loop history, or undefined when the run must end
 *  with the provider's error. Writes one INFO record per refusal with the decision's kind and the refusal's
 *  shape, never its content; otherwise linear in the history.
 *
 *  A located part that is not yet withheld is withheld, even after a removal. An unlocated refusal can
 *  remove the latest tool exchange once. The decision's `content` is the private note the model receives. */
export function planRefusalSubstitution(history: readonly ConversationMessage[], refusal: Refusal, accessProvider: AccessProviderId): DecisionMessage | undefined {
  const { part } = refusal;
  const decision = planContentSubstitution(history, refusal);
  const substitution = decision?.contentRepair;
  log.info("content refusal substitution", {
    decision: substitution?.kind ?? "none", accessProvider, located: part !== undefined,
    ...(part ? { partKind: part.kind } : {}), ...(substitution?.kind === "remove" ? { removedCalls: substitution.toolUseIds.length } : {}),
  });
  return decision;
}

function planContentSubstitution(history: readonly ConversationMessage[], refusal: Refusal): DecisionMessage | undefined {
  const { part, reportBlocker = "If you cannot continue, report what you cannot complete." } = refusal;
  const guidance = `Do not repeat the declined action. Use a different permitted approach. ${reportBlocker}`;
  if (part) {
    if (history.some((message) => isDecision(message) && message.contentRepair.kind === "withhold"
      && message.contentRepair.toolUseId === part.toolUseId && message.contentRepair.partIndex === part.partIndex)) return undefined;
    // SAFETY: the refused request was built from this history, which pairs every tool result with its call.
    const call = history.flatMap(toolCalls).find((block) => block.id === part.toolUseId)!;
    return {
      kind: "system",
      content: `The provider declined a part (${part.kind}) from the ${call.name} result. ${guidance}`,
      contentRepair: { kind: "withhold", toolUseId: part.toolUseId, partIndex: part.partIndex, partKind: part.kind },
    };
  }

  const latest = history.findLast((message) =>
    (isDecision(message) && message.contentRepair.kind === "remove") || toolCalls(message).length > 0);
  if (latest?.kind !== "assistant") return undefined;
  const removed = toolCalls(latest);
  const names = [...new Set(removed.map((call) => call.name))].join(", ");
  return {
    kind: "system",
    content: `The provider declined the request containing the latest tool exchange (${names}). Its calls and results are withheld. ${guidance}`,
    contentRepair: { kind: "remove", toolUseIds: removed.map((block) => block.id) },
  };
}

type ToolUseBlock = Extract<ContentBlock, { type: "tool_use" }>;

function toolCalls(message: ConversationMessage): ToolUseBlock[] {
  if (message.kind !== "assistant" || typeof message.content === "string") return [];
  return message.content.filter((block): block is ToolUseBlock => block.type === "tool_use");
}
