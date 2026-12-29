import type { Accessor } from "solid-js"

import type { AccountProjectRow } from "../../../protocol/rpc/account-projects.js"
import type { SessionListKey } from "../../terminal/keymap/session-list-keys.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"

/** A question about one project. It stands in the place of the project's facts. */
export interface ProjectsQuestion {
  readonly kind: "question"
  readonly title: string
  readonly detail: string
  /** The words of its yes. */
  readonly action: string
  /** It takes no yes yet, because what it has to name is still being read. */
  readonly waits?: true
  readonly choice: "cancel" | "confirm"
}

/** The field for the path of another folder of the project `label`. */
export interface ProjectsFolderField {
  readonly kind: "folder"
  readonly label: string
  /** Why the path that the person sent was not taken. */
  readonly problem: string | undefined
  /** The path was sent, and its answer is not here yet. */
  readonly sending: boolean
}

/** What the Projects view shows, and what a press of the mouse does in it. */
export interface ProjectsView {
  readonly canAdd?: boolean
  /** Whether the service named every project of this machine. */
  readonly ready: Accessor<boolean>
  /** The projects that match the search, newest use first. */
  readonly rows: Accessor<readonly AccountProjectRow[]>
  readonly cursor: Accessor<number>
  /** Changes with each move of the cursor by the person. */
  readonly navigationRevision: Accessor<number>
  /** The end of a project's path that tells it from another of its name. */
  readonly pathOf: (id: string) => string | undefined
  /** A path with `~` for the home folder. */
  readonly shownPath: (path: string) => string
  /** The projects whose deletion was sent. */
  readonly deleting: Accessor<ReadonlySet<string>>
  /** The keys that act on the selected project, by what it can do. */
  readonly actions: Accessor<readonly SessionListKey[]>
  /** What stands in the place of the selected project's facts, if anything. */
  readonly pane: Accessor<ProjectsQuestion | ProjectsFolderField | undefined>
  /** The clock of the last-used times, in whole minutes. */
  readonly now: Accessor<number>
  readonly filterPresentation: Accessor<TextEditorPresentation>
  readonly folderPresentation: Accessor<TextEditorPresentation>
  readonly selectRow: (index: number) => void
  /** Answers the open question. */
  readonly answer: (confirmed: boolean) => void
  readonly closeProjectsModal: () => void
}