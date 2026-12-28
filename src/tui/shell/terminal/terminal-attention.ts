import { compareNeedingChats, type NeedingChat } from "../../../protocol/client/session/needing-chats.js"
import type { ReportedNeeds } from "../../terminal/terminal-reports.js"
import type { ProjectNeeds } from "./terminal-chats.js"

/** How many chats of all projects need the person, without the one in front (PI-INTERACTION-184). */
export function countNeedsYou(projects: readonly ProjectNeeds[], front: { readonly project: string; readonly sessionId: string | undefined }): number {
  return projects.reduce((count, { id, needing }) => {
    const holdsFront = id === front.project && front.sessionId !== undefined && needing.has(front.sessionId)
    return count + needing.count - (holdsFront ? 1 : 0)
  }, 0)
}

/** What the program status says of the chats of these projects that need the person. */
export function reportedNeeds(projects: readonly ProjectNeeds[], acceptsKind?: (representative: NeedingChat) => boolean): ReportedNeeds {
  let count = 0
  let first: NeedingChat | undefined
  for (const { needing } of projects) {
    for (const group of acceptsKind ? needing.groups : [needing]) {
      const chat = group.first
      if (!chat || (acceptsKind && !acceptsKind(chat))) continue
      count += group.count
      if (first === undefined || compareNeedingChats(chat, first) < 0) first = chat
    }
  }
  return { count, first }
}
