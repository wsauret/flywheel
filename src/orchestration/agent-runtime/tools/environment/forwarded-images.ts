import { startsAgents, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import type { ChatAttachment } from "../../../../infra/substrate/events/chat-input.js";
import { isImageId, type ImagePart } from "../../llm/image-ids.js";
import { executionEnvironmentOf } from "./local-environment.js";
import type { ToolContext } from "../types.js";

/** How a model names an image that it passes on, in the words of every field that takes one. */
const IMAGE_SOURCE_WORDS = "the `img-` id shown next to an image that you see or saw earlier, or an image file path.";

/** The `images` field of every tool that sends a message to another agent: subagent, message_session, and
 *  workflow (PI-INTERACTION-193). `recipient` names who receives the images in that tool's words, so that each
 *  tool's field states its own sentence. */
export function forwardedImagesSchema(recipient: string) {
  return {
    type: "array",
    items: { type: "string" },
    description: `Images that ${recipient} receives as images: ${IMAGE_SOURCE_WORDS}`,
  } as const;
}

/** A field that takes one image that the user sees with `subject`, such as an ask_user question (PI-INTERACTION-195). */
export function shownImageSchema(subject: string) {
  return { type: "string", description: `One image that the user sees with ${subject}: ${IMAGE_SOURCE_WORDS}` } as const;
}

/** The one statement, in the guidelines of every tool with the `images` field, that an agent forwards an image
 *  itself and not a description of it (PI-AGENT-142). The guidelines of a request state it once (ARCH-CONTEXT-035), so
 *  each of those tools renders it from the one tree check `has`. */
export const forwardImagesGuideline = (has: CapabilityCheck): string => `When ${startsAgents(has) ? "work that you delegate or a message that you send" : "a message that you send"} concerns an image that you can see, such as one that the user attached, pass the image itself in \`images\`, by the id shown next to it, and never only a description of it.`;

type ForwardedImages =
  | { readonly ok: true; readonly attachments: readonly ChatAttachment[] }
  | { readonly ok: false; readonly error: string };

/**
 * Resolves the `images` input of one call into the attachments of the message that it sends. An id resolves
 * against this request and its conversation (`ToolContext.servedImages`). A path needs
 * the caller's grant of the read tool and loads as the read tool loads an image, so each image is bounded as a read
 * result image is. A message holds no total image budget: its images cross the project-state boundary as references to
 * the session content tree, never inline in one frame. Absent `value` resolves to no attachments. Every refusal names
 * the entry, so the caller can correct the call; nothing is sent then. `field` is the input's name in the calling tool.
 */
export async function resolveForwardedImages(value: unknown, context: Pick<ToolContext, "servedImages" | "availableTools" | "executionCwd" | "readToolPath" | "executionEnvironment">, field = "images"): Promise<ForwardedImages> {
  if (value === undefined) return { ok: true, attachments: [] };
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)) {
    return { ok: false, error: `\`${field}\` must be a list of image ids or image file paths, each a non-empty string.` };
  }
  const attachments: ChatAttachment[] = [];
  for (const entry of value.map((raw) => raw.trim())) {
    const image = await (isImageId(entry) ? resolveId(entry, context) : loadPath(entry, context));
    if ("error" in image) return { ok: false, error: image.error };
    attachments.push({ marker: `[Image #${attachments.length + 1}]`, mediaType: image.mediaType, data: image.data });
  }
  return { ok: true, attachments };
}

async function resolveId(id: string, context: Pick<ToolContext, "servedImages">): Promise<ImagePart | { error: string }> {
  return await context.servedImages?.resolve(id)
    ?? { error: `No image with id ${id} is in your conversation. Name ${IMAGE_SOURCE_WORDS}` };
}

async function loadPath(path: string, context: Pick<ToolContext, "availableTools" | "executionCwd" | "readToolPath" | "executionEnvironment">): Promise<ImagePart | { error: string }> {
  if (context.availableTools?.has("read") !== true) {
    return { error: `You cannot read files, so you cannot send the image file ${path}. Name the id from the label next to an image that you see instead.` };
  }
  try {
    const result = await executionEnvironmentOf(context).loadImage(path, context);
    const image = Array.isArray(result.content) ? result.content.find((part) => part.type === "image") : undefined;
    return result.outcome === "ok" && image ? image : { error: `Cannot send ${path}: ${typeof result.content === "string" ? result.content : "it is not an image"}` };
  } catch (cause) {
    return { error: `Cannot send ${path}: ${errorMessage(cause)}` };
  }
}
