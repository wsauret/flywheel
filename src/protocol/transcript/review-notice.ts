import type { FrontendOutputBlock } from "../runtime/app-service-types.js"

/** Stable transcript identity of the notice that a learning review posts. The
 *  review commits its notice under this id, so the conversation entry, the
 *  live row, and the row a durable read rebuilds all carry it, and every
 *  client can tell the notice apart from every other system row. A notice
 *  committed before this identity existed has an allocated id and stays an
 *  ordinary notice (PI-INTERACTION-202). */
export function reviewNoticeId(reviewRunId: string): string {
  return `review-notice:${reviewRunId}`
}

export function isReviewNoticeId(id: string): boolean {
  return id.startsWith("review-notice:")
}

export function isReviewNotice(block: FrontendOutputBlock): block is Extract<FrontendOutputBlock, { kind: "system" }> {
  return block.kind === "system" && isReviewNoticeId(block.id)
}
