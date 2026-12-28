import { otherFlywheelEndedQuestion, projectRefusalText, waitingChatsLabel, waitingChatsReason } from "../../../protocol/client/projects/project-data-copy.js"
import type { AccountProjects } from "../../../protocol/client/projects/account-projects-reader.js"
import type { FeedProjectChats } from "../../../protocol/client/session/account-feed-reader.js"
import type { ModalContext } from "../../components/modal-stack.js"
import type { ToastState } from "../../context/toast.js"
import { askAboutProject } from "../../components/modal/project-question-dialog.js"

/** A project of the list, with the chats in its folder that wait to join it (PI-INTERACTION-258). */
type WaitingProject = Pick<FeedProjectChats, "id" | "label" | "waiting">

/** Whether a person can say that the Flywheel ended whose chats wait. */
export const mayHaveEnded = ({ waiting }: Pick<WaitingProject, "waiting">): boolean => waiting !== undefined && !waiting.running && waiting.ended !== true

/** The words of the pane beside the row: the count, why the chats wait, and what Enter does. */
export function waitingChatsFacts(project: WaitingProject): readonly { readonly text: string; readonly color: "text" | "textMuted"; readonly long?: true }[] {
  const { waiting } = project
  const label = waitingChatsLabel(project)
  if (waiting === undefined || label === undefined) return []
  return [
    { text: `${label}.`, color: "text" },
    ...(mayHaveEnded(project) ? [{ text: "Enter asks whether the other Flywheel has ended.", color: "textMuted" } as const] : []),
    { text: waitingChatsReason(waiting), color: "text", long: true },
  ]
}

/** Asks whether that Flywheel ended, and lets the chats join on a yes. Nobody
 *  is asked while it is known to run, or once a person said that it ended. */
export function askWaitingChats(project: WaitingProject, deps: { readonly dialog: Pick<ModalContext, "push">; readonly request: AccountProjects["request"]; readonly showToast: ToastState["show"] }): void {
  const { id, label, waiting } = project
  if (waiting === undefined) return
  if (!mayHaveEnded(project)) {
    deps.showToast({ message: waitingChatsReason(waiting), variant: "info" })
    return
  }
  const { since } = waiting
  askAboutProject(deps.dialog, otherFlywheelEndedQuestion(label, since), async (yes) => {
    if (!yes) return undefined
    const answer = await deps.request({ kind: "join-waiting", project: id, since })
    return answer.kind === "refused" ? projectRefusalText(answer.refusal, label) : undefined
  })
}
