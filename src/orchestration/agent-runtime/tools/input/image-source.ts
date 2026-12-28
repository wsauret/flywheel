import { startsAgents, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js";

/** How a model names an image that it passes on, in the words of every field that takes one. */
export const IMAGE_SOURCE_WORDS = "the `img-` id shown next to an image that you see or saw earlier, or an image file path.";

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
