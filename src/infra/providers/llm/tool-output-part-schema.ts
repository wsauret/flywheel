import { Schema } from "effect";
import { assertNever } from "../../guards/assert-never.js";

// ~28M base64 chars ≈ 20MB binary, mirroring the readImage pre-base64 cap so
// external producers (subagents, replayed history) can't push oversized
// image payloads through runtime events / SQLite.
const MAX_IMAGE_BASE64_CHARS = 28_000_000;

export const LlmToolOutputPartSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("image"),
    mediaType: Schema.String,
    data: Schema.String.check(Schema.isMaxLength(MAX_IMAGE_BASE64_CHARS)),
    /** What the image shows, such as a cwd-relative file path, when the producing tool knows it. The image label
     *  names it (ARCH-CONTEXT-048). Absent for a tool that does not know, and in every result before 2026-12-18. */
    source: Schema.optionalKey(Schema.String),
  }),
]);

export type LlmToolOutputPart = typeof LlmToolOutputPartSchema.Type;

export type ImagePart = Extract<LlmToolOutputPart, { type: "image" }>;

export function toTextParts(text: string): LlmToolOutputPart[] {
  return [{ type: "text", text }];
}

/** The line that stands for an image where only text can show. It names the file when the producing tool knows it. */
export function imageLine(part: Pick<ImagePart, "mediaType" | "source">): string {
  return `[image: ${part.source ?? part.mediaType}]`;
}

/** The line that stands for one image in the recorded text of a call inside a script.
 *  Stored results hold it, so its form never changes. */
export function nestedImageLine(mediaType: string): string {
  return `[image ${mediaType}]`;
}

/** The images of a result, in result order. */
export function resultImages(content: readonly LlmToolOutputPart[] | undefined): ImagePart[] {
  return (content ?? []).filter((part) => part.type === "image");
}

export function imageOmittedPlaceholder(mediaType: string): string {
  return `[image: ${mediaType}, omitted (model does not support images)]`;
}

export function splitToolOutputParts(
  parts: ReadonlyArray<LlmToolOutputPart>,
  supportsImages: boolean,
) {
  const textChunks: string[] = [];
  const images: ImagePart[] = [];
  const omittedImagePlaceholders: string[] = [];
  for (const part of parts) {
    switch (part.type) {
      case "text":
        textChunks.push(part.text);
        break;
      case "image":
        if (supportsImages) images.push(part);
        else omittedImagePlaceholders.push(imageOmittedPlaceholder(part.mediaType));
        break;
      default:
        return assertNever(part);
    }
  }
  return { text: textChunks.join("\n"), images, omittedImagePlaceholders };
}
