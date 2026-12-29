/** @jsxImportSource @opentui/solid */
import type { Accessor } from "solid-js"

import type { AccountProjects } from "../../../protocol/client/projects/account-projects-reader.js"
import type { ModalContext } from "../../components/modal-stack.js"
import type { ToastState } from "../../context/toast.js"
import { createLazyController, type LazyController } from "../../hooks/overlays/lazy-controller.js"
import type { ProjectsModalHook } from "../../hooks/overlays/modals/projects/use-projects-modal-types.js"
import { kernelModalControllers, LazyProjectsModal } from "../../modals/lazy-modal-registry.js"
import type { TerminalNavigation } from "./terminal-navigation.js"

/** The terminal's one Projects view (ARCH-PROTOCOL-082). Its code loads on the
 *  first open, from whichever project the person opens it. */
export function createTerminalProjectsView(deps: {
  readonly modal: ModalContext
  readonly projects: AccountProjects
  readonly accountHome: string
  readonly navigation: Pick<TerminalNavigation, "newChat">
  readonly addProject: () => void
  readonly now: Accessor<number>
  readonly toast: ToastState
}): LazyController<ProjectsModalHook> {
  return createLazyController(kernelModalControllers.projects, ({ useProjectsModal }) => {
    const view: ProjectsModalHook = useProjectsModal({
      modal: deps.modal,
      renderModal: () => <LazyProjectsModal view={view} />,
      now: deps.now,
      projects: deps.projects,
      accountHome: deps.accountHome,
      newChat: deps.navigation.newChat,
      ...(deps.projects.offers ? { addProject: deps.addProject } : {}),
      showToast: deps.toast.show,
    })
    return view
  })
}