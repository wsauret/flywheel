import { IMAGE_SOURCE_WORDS } from "../input/image-source.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import type { ChatAttachment } from "../../../../infra/substrate/events/chat-input.js";
import { isImageId, type ImagePart } from "../../llm/image-ids.js";
import { executionEnvironmentOf } from "./local-environment.js";
import type { ToolContext } from "../types.js";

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
