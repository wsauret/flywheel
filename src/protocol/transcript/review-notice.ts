import type { ToolEntry } from "../../infra/substrate/events/output-blocks.js"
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


/** A learning review's notice. It joins the stretch of tool work it lands in
 *  (`foldTranscript`) and shows there as one row of the stretch, which the
 *  heading does not count: the review is not the agent's work. */
export type ReviewNoticeBlock = Extract<FrontendOutputBlock, { kind: "system" }>

export function isReviewNotice(block: FrontendOutputBlock): block is ReviewNoticeBlock {
  return block.kind === "system" && isReviewNoticeId(block.id)
}

const REVIEW_NOTICE_ROW = "review_notice"

/** Client-only view adapter that shows a review notice as a row of a stretch.
 *  The notice remains a system block in history and on the wire. The row
 *  names the review in the tool-name place and says what it changed, without
 *  the notice's "skill:" phrasing and code spans, which the name already
 *  covers. It keeps the notice's evidence, which the row discloses. */
export function reviewNoticeEntry(block: ReviewNoticeBlock): ToolEntry {
  return {
    kind: "tool", id: block.id, name: REVIEW_NOTICE_ROW, action: "ui_meta", status: "completed", timestamp: block.timestamp,
    presentation: { name: "Skill review", detail: block.message.replace(/\b(Created|Updated) skills?: /g, "$1 ").replaceAll("`", "").replace(/\.$/, "") },
    ...(block.mutationEvidence === undefined ? {} : { mutationEvidence: block.mutationEvidence }),
  }
}

export function isReviewNoticeEntry(tool: { readonly name: string }): boolean {
  return tool.name === REVIEW_NOTICE_ROW
}
