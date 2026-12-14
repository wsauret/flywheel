import { TOOL_PREVIEW_LINE_LIMIT, watchEventLineCount, type SystemWatch, type ToolEntry } from "../../infra/substrate/events/output-blocks.js"
import type { FrontendOutputBlock } from "../runtime/app-service-types.js"
import { isReviewNoticeId, skillChangePresentation } from "./review-notice.js"

/** How a notice shows as a transcript row on every client: what a watch row
 *  shows, which notices ride inside a stretch of tool work, and the rows that
 *  a client shows for them there. */

/** What every client shows of a watch row (PI-AGENT-159). Every row has a
 *  label line, and an end row says how the watch ended as `ending`, on a line
 *  of its own.
 *
 *  A watch with a summary heads its row with the summary as `label` and
 *  `counts` after it: for an event, its count of new lines, without the
 *  marker of a cut. A client keeps `counts` whole on the label line and
 *  shortens only the summary, so the label stays one line. The lines show
 *  only when the person opens the label, which `labelDiscloses` says.
 *
 *  A watch without one, as every notice committed before summaries existed,
 *  has a label that says whether the row is an event or the end of the
 *  watch and names the command, and shows the command's lines, at most
 *  TOOL_PREVIEW_LINE_LIMIT of them until the person opens the rest, as a
 *  command's output shows.
 *
 *  Both count the events dropped before the row. `hidden` counts the lines
 *  left out behind a "more lines" disclosure, and `expandable` says whether a
 *  disclosure exists. */
export function watchRowView(row: { readonly watch: SystemWatch; readonly message: string }, open: boolean) {
  const { watch } = row
  const all = row.message.split("\n")
  const lines = watch.kind === "end" ? all.slice(1) : all
  const ending = watch.kind === "end" ? all[0] : undefined
  const dropped = watch.dropped ? `${watch.dropped} dropped` : undefined
  if (watch.summary !== undefined) {
    const count = watchEventLineCount(lines)
    const counts = [watch.kind === "event" ? `${count} new ${count === 1 ? "line" : "lines"}` : undefined, dropped].filter((part) => part !== undefined)
    return { label: watch.summary, counts: counts.length > 0 ? counts.join(" · ") : undefined, ending, lines: open ? lines : [], hidden: 0, expandable: lines.length > 0, labelDiscloses: true }
  }
  const shown = open ? lines : lines.slice(0, TOOL_PREVIEW_LINE_LIMIT)
  return {
    label: `${watch.kind === "end" ? "watch ended" : "watch"} · ${watch.description}${dropped === undefined ? "" : ` · ${dropped}`}`,
    counts: undefined,
    ending,
    lines: shown,
    hidden: lines.length - shown.length,
    expandable: lines.length > TOOL_PREVIEW_LINE_LIMIT,
    labelDiscloses: false,
  }
}

/** A notice that rides inside the stretch of tool work it lands in, instead
 *  of ending it: a learning review's notice (PI-INTERACTION-202) or a watch's
 *  event or end (PI-INTERACTION-203). Only a skill change counts as a call. */
export type StretchNotice = Extract<FrontendOutputBlock, { kind: "system" }>

/** Place a matched delivery in the command's bounded output. The cumulative
 * count distinguishes identical deliveries. A cut can leave only the end of
 * the delivery in the tail. Never remove lines that do not actually match. */
export function watchDeliveryWindow(total: number, tail: readonly string[], hit: StretchNotice) {
  const { watch, message } = hit
  if (!watch || watch.lineCount === undefined) return
  const { lines: delivery } = watchRowView({ watch, message }, true)
  if (!delivery.length) return
  const gap = (count: number) => count > 0 ? [`${count} ${count === 1 ? "line" : "lines"} omitted`] : []
  // The last, unfinished line is part of the end notice but not the event count.
  if (watch.kind === "end") {
    const earlier = tail.at(-1) === delivery[0] ? tail.slice(0, -1) : tail
    return { before: [...gap(total - earlier.length), ...earlier], delivery, after: [] }
  }
  const count = watchEventLineCount(delivery)
  const start = watch.lineCount - count
  const tailStart = total - tail.length
  const from = Math.max(0, start - tailStart)
  const to = Math.max(0, watch.lineCount - tailStart)
  // Rate limits and character cuts can make the two windows disagree.
  if (!tail.slice(from, to).every((line, i) => line === delivery[count - (to - from) + i])) {
    return { before: [], delivery, after: [...gap(tailStart - count), ...tail] }
  }
  return {
    before: [...gap(Math.min(start, tailStart)), ...tail.slice(0, from)],
    delivery,
    after: [...gap(tailStart - watch.lineCount), ...tail.slice(to)],
  }
}

export function isStretchNotice(block: FrontendOutputBlock): block is StretchNotice {
  return block.kind === "system" && (isReviewNoticeId(block.id) || startsToolStretch(block))
}

/** Other review reports can join a group but never start one. */
export function startsToolStretch(notice: StretchNotice): boolean {
  return notice.watch !== undefined || skillChangePresentation(notice) !== undefined
}

const REVIEW_NOTICE_ROW = "review_notice"
const SKILL_CHANGE_ROW = "skill_change"
const WATCH_NOTICE_ROW = "watch_notice"

/** Client-only view adapter that shows a stretch notice as a row of a run.
 *  The notice remains a system block in history and on the wire. */
export function stretchNoticeEntry(notice: StretchNotice): ToolEntry {
  return notice.watch === undefined ? reviewNoticeEntry(notice) : watchNoticeEntry(notice, notice.watch)
}

/** A skill change counts as a tool but keeps the review's evidence and identity. */
export function reviewNoticeEntry(notice: StretchNotice): ToolEntry {
  const change = skillChangePresentation(notice)
  return {
    kind: "tool", id: notice.id, name: change ? SKILL_CHANGE_ROW : REVIEW_NOTICE_ROW, action: "ui_meta", status: "completed", timestamp: notice.timestamp,
    presentation: change ?? { name: "Skill review", detail: notice.message.replace(/\.$/, "") },
    ...(notice.mutationEvidence === undefined ? {} : { mutationEvidence: notice.mutationEvidence }),
  }
}

/** A watch notice's row names the watch by its summary or its command, says
 *  when the watch ended, and carries the notice's text as the body that the
 *  row opens to: the event's lines, or how the watch ended followed by its
 *  unfinished line. The row's name already says "Watch", so the detail drops
 *  the "watch" word that a standalone row's label carries. */
function watchNoticeEntry(notice: StretchNotice, watch: SystemWatch): ToolEntry {
  const { counts } = watchRowView({ watch, message: notice.message }, true)
  const dropped = watch.summary === undefined && watch.dropped ? `${watch.dropped} dropped` : undefined
  const detail = [watch.summary ?? watch.description, watch.kind === "end" ? "ended" : undefined, counts, dropped]
    .filter((part) => part !== undefined).join(" · ")
  return {
    kind: "tool", id: notice.id, name: WATCH_NOTICE_ROW, action: "ui_meta", status: "completed", timestamp: notice.timestamp,
    presentation: { name: "Watch", detail },
    content: notice.message,
  }
}

export function isSkillChangeEntry(tool: { readonly name?: string }): boolean {
  return tool.name === SKILL_CHANGE_ROW
}

export function isStretchNoticeEntry(tool: { readonly name: string }): boolean {
  return isReviewNoticeEntry(tool) || tool.name === WATCH_NOTICE_ROW
}

export function isReviewNoticeEntry(tool: { readonly name: string }): boolean {
  return tool.name === REVIEW_NOTICE_ROW || isSkillChangeEntry(tool)
}
