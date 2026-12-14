import { isQualifiedSkillId } from "../../infra/definitions/learning/skill-id.js"
import type { FrontendOutputBlock } from "../runtime/app-service-types.js"

type SystemNotice = Extract<FrontendOutputBlock, { kind: "system" }>

/** Stable transcript identity of the notice that a learning review posts. The
 *  review commits its notice under this id, so the conversation entry, the
 *  live row, and the row a durable read rebuilds all carry it, and every
 *  client can tell the notice apart from every other system row. */
export function reviewNoticeId(reviewRunId: string): string {
  return `review-notice:${reviewRunId}`
}

export function isReviewNoticeId(id: string): boolean {
  return id.startsWith("review-notice:")
}

export function isReviewNotice(block: FrontendOutputBlock): block is SystemNotice {
  return block.kind === "system" && (isReviewNoticeId(block.id) || skillChangePresentation(block) !== undefined)
}

/** A manual report can include both actions and end with memory or recommendation
 *  counts. Keep the whole report under one disclosure (PI-INTERACTION-202).
 *  Before review ids, only a matching skill file corroborates the report. */
export function skillChangePresentation(notice: SystemNotice) {
  if (notice.watch || notice.level === "error" || (!notice.mutationEvidence && !isReviewNoticeId(notice.id))) return
  const report = notice.message.replace(/^The learning review finished\. /, "").replaceAll("`", "")
  const match = /^(Created|Updated) skills?: (.+?)\.(?: (.*))?$/.exec(report)
  if (!match) return
  const [, verb, packages = "", rest] = match
  const names = packages.split(", ")
  if (!names.every(isQualifiedSkillId)) return
  if (!isReviewNoticeId(notice.id) && !notice.mutationEvidence?.samples.some(sample => {
    const path = `/${sample.path.replaceAll("\\", "/")}`
    return names.some(name => path.includes(`/skills/${name}/`) || path.endsWith(`/${name}/SKILL.md`))
  })) return
  const name = verb === "Created" ? "Create Skill" : "Update Skill"
  const suffix = rest?.replace(/^Updated skills?: /, "Update Skill ").replace(/^Created skills?: /, "Create Skill ")
  return { name, detail: suffix ? `${packages}. ${suffix}` : packages }
}
