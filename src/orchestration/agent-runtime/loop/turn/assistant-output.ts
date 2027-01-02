import { isAnthropicNarration } from "../../../../infra/providers/llm/anthropic-narration.js";
import type { ContentBlock } from "../../../../infra/providers/llm/conversation/conversation-message.js";

/** Whether an assistant message said something that its person reads as a reply. */
export function hasVisibleReply(content: string | readonly ContentBlock[]): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  return content.some((block) => block.type === "text" ? block.text.trim().length > 0 : block.type === "thinking" && isAnthropicNarration(block));
}

export function hasAssistantOutput(content: readonly ContentBlock[]): boolean {
  return content.some((block) => {
    switch (block.type) {
      case "text": return block.text.length > 0;
      case "image":
      case "thinking":
      case "reasoning":
      case "tool_use": return true;
    }
    return false;
  });
}
