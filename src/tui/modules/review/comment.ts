import type { ReviewAnchor } from "../../../protocol/modules/review/anchors.js"

type LineSpan = Pick<ReviewAnchor, "side" | "line" | "endLine">

export const COMMENT_LIMIT = 8_000

/** The lines in words. The new side is the code as it is now, so only the old side is named. */
export function spanWords({ side, line, endLine }: LineSpan): string {
  return `${side === "old" ? "old " : ""}${line === endLine ? `line ${line}` : `lines ${line} to ${endLine}`}`
}

/** The place of a comment as a path with its lines. */
export function placeWords({ path, side, line, endLine }: ReviewAnchor): string {
  return `${path}:${line === endLine ? line : `${line}-${endLine}`}${side === "old" ? " (old version)" : ""}`
}

export const plural = (count: number, word: string): string => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`
