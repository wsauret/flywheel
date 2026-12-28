import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { earlierChatsText, projectRefusalText, sameFolderQuestion } from "../../../../protocol/client/projects/project-data-copy.js"
import type { AccountProjects } from "../../../../protocol/client/projects/account-projects-reader.js"
import type { AccountProjectAnswer } from "../../../../protocol/runtime/project-acts.js"
import { askAboutProject } from "../../../components/modal/project-question-dialog.js"
import type { ModalContext, ModalHandle } from "../../../components/modal-stack.js"
import { automaticDialogsEnabled } from "./automatic-dialogs.js"

const log = Log.create({ service: "folder-question" })

interface FolderQuestion {
  /** The words for the top of the chat `sessionId`. They show in one new chat. */
  readonly earlierChats: (sessionId: string) => string | undefined
}

/** What the account service says about the project that this view just opened:
 *  whether its new folder is that of an earlier project (PI-INTERACTION-256),
 *  and where earlier chats are that this Flywheel cannot reach
 *  (PI-INTERACTION-258). It asks after the first frame, and nothing waits for
 *  the answer. */
export function useFolderQuestion(deps: {
  readonly project: string
  /** Absent for a terminal on another machine, whose person cannot see the folders there. */
  readonly request: AccountProjects["request"] | undefined
  /** The project is open, and its first frame is drawn. */
  readonly ready: Accessor<boolean>
  /** The folder of the project. */
  readonly root: Accessor<string>
  /** Whether the person started a chat in the project. Undefined until that is known. */
  readonly hasChats: Accessor<boolean | undefined>
  /** Another dialog has the screen, or another project is in front. */
  readonly occupied: Accessor<boolean>
  /** The person typed nothing in the prompt, so no key of theirs answers the question. */
  readonly promptEmpty: Accessor<boolean>
  /** The empty new chat in front, if one is. */
  readonly newChat: Accessor<string | undefined>
  readonly dialog: Pick<ModalContext, "push">
}): FolderQuestion {
  const [about, setAbout] = createSignal<Extract<AccountProjectAnswer, { kind: "about" }>>()
  const [notedIn, setNotedIn] = createSignal<string>()
  let open: ModalHandle | undefined
  let disposed = false
  onCleanup(() => { disposed = true })
  if (deps.request === undefined) return { earlierChats: () => undefined }
  const { request } = deps

  let asked = false
  createEffect(() => {
    if (asked || !deps.ready()) return
    const hasChats = deps.hasChats()
    if (hasChats === undefined) return
    asked = true
    const empty = !hasChats && automaticDialogsEnabled()
    request({ kind: "about", project: deps.project, empty }).then((answer) => {
      if (!disposed && answer.kind === "about") setAbout(answer)
    }, (error: unknown) => { log.debug("the service said nothing about the folder of a project", { projectId: deps.project, error: errorMessage(error) }) })
  })

  let offered = false
  createEffect(() => {
    const earlier = about()?.looksLike
    if (earlier === undefined) return
    if (deps.hasChats()) {
      // A chat that started here before the answer says that this is another project. The Projects view can still connect both.
      offered = true
      untrack(() => { open?.close() })
      return
    }
    if (offered || deps.occupied() || !deps.promptEmpty()) return
    offered = true
    open = untrack(() => askAboutProject(deps.dialog, sameFolderQuestion(earlier, deps.root()), async (yes) => {
      const answer = await request(yes ? { kind: "connect", project: deps.project, into: earlier.project } : { kind: "decline", project: deps.project, other: earlier.project })
      return answer.kind === "refused" ? projectRefusalText(answer.refusal, earlier.label) : undefined
    }))
  })

  createEffect(() => {
    const chat = deps.newChat()
    if (about()?.earlierChats !== undefined && chat !== undefined && untrack(notedIn) === undefined) setNotedIn(chat)
  })
  return {
    earlierChats(sessionId) {
      const place = about()?.earlierChats
      return place !== undefined && notedIn() === sessionId ? earlierChatsText(place) : undefined
    },
  }
}
