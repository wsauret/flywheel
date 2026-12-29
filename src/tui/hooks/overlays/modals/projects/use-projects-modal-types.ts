import type { Accessor, JSX } from "solid-js"

import type { AccountProjects } from "../../../../../protocol/client/projects/account-projects-reader.js"
import type { ModalContext } from "../../../../components/modal-stack.js"
import type { ProjectsView } from "../../../../modals/projects/projects-modal-types.js"
import type { ShellServices } from "../../../state/shell-state.js"

export interface ProjectsModalDeps {
  readonly modal: ModalContext
  readonly renderModal: () => JSX.Element
  readonly now: Accessor<number>
  readonly projects: AccountProjects
  /** The home folder that `~` names in a path. */
  readonly accountHome: string
  /** Starts a chat in a project, by its id. */
  readonly newChat: (project: string) => Promise<void>
  /** Opens the page of Add project in the Sessions list. */
  readonly addProject?: () => void
  readonly showToast: ShellServices["showToast"]
}

export interface ProjectsModalHook extends ProjectsView {
  readonly openProjectsModal: () => void
  readonly isOpen: Accessor<boolean>
}