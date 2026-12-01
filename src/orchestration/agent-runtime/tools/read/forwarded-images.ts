import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import type { ChatAttachment } from "../../../../infra/substrate/events/chat-input.js";
import { isImageId, type ImagePart } from "../../llm/image-ids.js";
import { resolveToolPath } from "../files/tool-paths.js";
import { readImage } from "./read.js";
import type { ToolContext } from "../types.js";

/** The `images` field of every tool that sends a message to another agent: subagent, message_session, and
 *  workflow (PI-INTERACTION-193). `recipient` names who receives the images in that tool's words, so that each
 *  tool's field states its own sentence. */
export function forwardedImagesSchema(recipient: string) {
  return {
    type: "array",
    items: { type: "string" },
    description: `Images that ${recipient} receives as images: the id in the label next to an image that you see, such as img-3f2a9c1b7d4e, or the path of an image file that you can read.`,
  } as const;
}

/** The one statement, in the guidelines of every tool with the `images` field, that an agent forwards an image
 *  itself and not a description of it (PI-AGENT-142). The guidelines of a request state it once (ARCH-CONTEXT-035). */
export const FORWARD_IMAGES_GUIDELINE = "When work that you delegate or a message that you send concerns an image that you can see, such as one that the user attached, pass the image itself in `images`, by the id shown next to it, and never only a description of it.";

type ForwardedImages =
  | { readonly ok: true; readonly attachments: readonly ChatAttachment[] }
  | { readonly ok: false; readonly error: string };

/** The base64 bytes of the images of one forwarded message. The message crosses the project-state boundary in one
 *  frame of 8 MiB (`PROJECT_STATE_MAX_BYTES`), together with its text and the facts that publish it, such as a child's
 *  run binding and prompt. This budget leaves 2 MiB of the frame to them, so a call that passes it is not refused
 *  later by the frame. */
const FORWARDED_IMAGES_MAX_BYTES = 6 * 1024 * 1024;

/**
 * Resolves the `images` input of one call into the attachments of the message that it sends. An id resolves only
 * against the images that the request which made the call sent its model (`ToolContext.servedImages`). A path needs
 * the caller's grant of the read tool and loads as the read tool loads an image. The images of one message together
 * stay within `FORWARDED_IMAGES_MAX_BYTES`, so the message fits one frame. Absent `value` resolves to no attachments.
 * Every refusal names the entry or the limit, so the caller can correct the call; nothing is sent then.
 */
export async function resolveForwardedImages(value: unknown, context: Pick<ToolContext, "servedImages" | "availableTools" | "executionCwd">): Promise<ForwardedImages> {
  if (value === undefined) return { ok: true, attachments: [] };
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)) {
    return { ok: false, error: "`images` must be a list of image ids or image file paths, each a non-empty string." };
  }
  const attachments: ChatAttachment[] = [];
  let bytes = 0;
  for (const entry of value.map((raw) => raw.trim())) {
    const image = isImageId(entry) ? resolveId(entry, context) : await loadPath(entry, context);
    if ("error" in image) return { ok: false, error: image.error };
    bytes += image.data.length;
    if (bytes > FORWARDED_IMAGES_MAX_BYTES) {
      return { ok: false, error: `With ${entry}, the images are over the limit of ${FORWARDED_IMAGES_MAX_BYTES / (1024 * 1024)} MB for one message. Send fewer images in each message.` };
    }
    attachments.push({ marker: `[Image #${attachments.length + 1}]`, mediaType: image.mediaType, data: image.data });
  }
  return { ok: true, attachments };
}

function resolveId(id: string, context: Pick<ToolContext, "servedImages">): ImagePart | { error: string } {
  return context.servedImages?.resolve(id)
    ?? { error: `No image with id ${id} is in your current context. Name the id from the label next to an image that you see now, or the path of an image file.` };
}

async function loadPath(path: string, context: Pick<ToolContext, "availableTools" | "executionCwd">): Promise<ImagePart | { error: string }> {
  if (context.availableTools?.has("read") !== true) {
    return { error: `You cannot read files, so you cannot send the image file ${path}. Name the id from the label next to an image that you see instead.` };
  }
  try {
    const result = await readImage(resolveToolPath(context.executionCwd, path));
    const image = Array.isArray(result.content) ? result.content.find((part) => part.type === "image") : undefined;
    return result.outcome === "ok" && image ? image : { error: `Cannot send ${path}: ${typeof result.content === "string" ? result.content : "it is not an image"}` };
  } catch (cause) {
    return { error: `Cannot send ${path}: ${errorMessage(cause)}` };
  }
}
