import { imageLine, nestedImageLine, type ImagePart } from "../../../providers/llm/tool-output-part-schema.js";
import { asRecord } from "../../../guards/record.js";
import type { ToolEntry } from "../../events/output-blocks.js";

/** What a row reads of an image: enough to count and name it, without its bytes. */
export type RowImage = Pick<ImagePart, "mediaType" | "source">;

/** The fields of a row whose result holds `images`. */
export function imageRowFields(images: readonly RowImage[]): Pick<ToolEntry, "imageCount" | "imageText"> {
  return images.length === 0 ? {} : { imageCount: images.length, imageText: images.map(imageLine).join("\n") };
}

/** The id of the nested call that made each image of a script's result, in image order. Absent for every other result,
 *  and in the results that builds before 2026-12-22 stored, which name no producer. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the recorded tool_result details, whose keys this narrows
export function resultImageCalls(details: unknown): readonly string[] | undefined {
  const calls = asRecord(details)?.imageCalls;
  return Array.isArray(calls) && calls.every((call) => typeof call === "string") ? calls : undefined;
}

/** The images of a script's result that its nested call `toolUseId` made. */
export function nestedCallImages<Image>(toolUseId: string, imageCalls: readonly string[] | undefined, images: readonly Image[]): Image[] {
  return images.filter((_, index) => imageCalls?.[index] === toolUseId);
}

/** The row of a nested call with the `images` that the call made. The call's recorded text holds one line for each
 *  of them, which leaves the body for the picture. Any other line of that form is the call's own text. */
export function withNestedImages(row: ToolEntry, images: readonly RowImage[]): ToolEntry {
  if (images.length === 0 || row.imageCount !== undefined) return row;
  const { content, ...shell } = row;
  const lines = content?.split("\n") ?? [];
  for (const { mediaType } of images) {
    const line = lines.lastIndexOf(nestedImageLine(mediaType));
    if (line >= 0) lines.splice(line, 1);
  }
  const text = lines.join("\n");
  return { ...shell, ...(text.trim() ? { content: text } : {}), ...imageRowFields(images) };
}
