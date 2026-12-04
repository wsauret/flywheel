import { messageSenderOf, type AnyBlock } from "../../../../infra/substrate/events/output-blocks.js";
import { sessionMessageRecoveryNotice } from "../../../../infra/substrate/events/chat-input.js";
import type { MessageEntry } from "../conversation-entry-types.js";

type PersistedContent = Extract<MessageEntry["message"], { kind: "user" }>["content"];

/** The row of a user message the person sees: its words, its images, and
 *  the sender of a message from another session. */
export function userMessageRow(id: string, message: Extract<MessageEntry["message"], { kind: "user" }>, timestamp: number): AnyBlock {
  const gap = sessionMessageRecoveryNotice(message.producer);
  if (gap) return { kind: "system", id, message: `${gap}\n${contentText(message.content)}`, timestamp };
  const images = typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image" ? [{ mediaType: part.mediaType, data: part.data }] : []);
  const from = messageSenderOf(message.producer);
  return { kind: "userMessage", id, content: contentText(message.content), timestamp, pending: false, injected: false, ...(message.submissionIds?.length ? { submissionIds: message.submissionIds } : {}), ...(images.length ? { images } : {}), ...(from ? { from } : {}) };
}

/** A user message's transcript text: its words. The attachment blocks after
 *  them, an image or a text file, are already named in the words by the
 *  markers the composer wrote, so the transcript shows each attachment once.
 *  Any other shape is flattened with one placeholder per part. */
export function contentText(content: PersistedContent): string {
  if (typeof content === "string") return content;
  const [words, ...rest] = content;
  if (words?.type === "text" && rest.every((part) => part.type === "image" || part.type === "text")) return words.text;
  return content
    .flatMap((part) => {
      if (part.type === "text") return [part.text];
      if (part.type === "image") return [`[image: ${part.mediaType}]`];
      if (part.type === "tool_use") return [`[tool_use: ${part.name}]`];
      // thinking/reasoning persist for provider replay only; they carry no
      // user-facing transcript text.
      if (part.type === "thinking" || part.type === "reasoning") return [];
      throw malformedContentPart(part);
    })
    .join("\n");
}

export function malformedContentPart(part: { readonly type: never }): Error {
  return new Error(`Malformed persisted content part type: ${String(part.type)}`);
}
