import type {
  ModelAssignmentRow,
  ModelOptionRow,
  ModelSelectionEffort,
  ModelSelectionSlot,
  RuntimeModelAssignmentWriteScope,
  RuntimeSaveModelEffortMutation,
} from "../../../protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import type { Held } from "../../../protocol/runtime/reading.js"
import type { ModalDisclosureItem } from "./modal-disclosure.js"

export type ModelAssignmentContent =
  | { kind: "available" }
  | { kind: "assignment"; row: ModelAssignmentRow }
  | { kind: "spacer" }
  | { kind: "heading"; title: string; section?: true }

export type ModelAssignmentItem = ModalDisclosureItem<ModelAssignmentContent>

export type ModelModalView =
  | { kind: "assignments" }
  /** `direct` marks the Effort surface of one session, which a
   *  person opens without the Models list: its heading names the session's
   *  agent, and a save closes it. */
  | { kind: "models"; displayLabel?: string; direct?: boolean }

export interface ModelModalState {
  view: ModelModalView
  /** The scope that the person chose. */
  scope: RuntimeModelAssignmentWriteScope["kind"]
  /** The scope that the rows on screen belong to, which names them. It follows `scope` when the rows of that arrive. */
  contentScope: RuntimeModelAssignmentWriteScope["kind"]
  scopeRestriction?: string
  scopeChoices?: readonly { label: string; selected: boolean; waiting: boolean; select: () => void }[]
  profileOwned?: boolean
  savedModel?: string
  subagent?: boolean
  /** What a workflow run's settings say while they have no row. */
  workflowEmpty?: string
  scopeToggleAvailable: boolean
  assignmentItems: readonly ModelAssignmentItem[]
  modelOptions: readonly ModelOptionRow[]
  /** The highest input price shown for any option, also of those that the query
   *  hides, so a search never moves a model on the price bar. Zero when no
   *  option has a price. */
  highestInputPrice: number
  query: string
  pendingEfforts: ReadonlyMap<string, ModelSelectionEffort>
  /** The Fast switch as the person left it, before a confirm saves it. One value for the role, unlike an effort,
   *  because the speed stays when the model changes (PI-MODEL-106). Absent while the switch shows the saved speed. */
  pendingSpeed?: RuntimeSaveModelEffortMutation["speed"]
  /** The highlighted row, or -1 while no row can take the highlight. */
  cursor: number
  /** Changes on each navigation by the person, which brings the highlight into view. */
  navigationRevision: number
  /** What the open view shows, with what its frame says beside it. */
  reading: Held<unknown>
  /** The write that runs. */
  busy?: "Saving..." | "Resetting..."
  confirmReset: boolean
  auth?: RuntimeAuthView
}

/** What the person set in the modal. Every row comes from a reading (`createModelReadings`), never from here. */
export interface ModelModalStore extends Pick<ModelModalState, "scope" | "view" | "query" | "pendingEfforts" | "pendingSpeed" | "confirmReset"> {
  /** Whether the modal opened over an agent or a run, which has no other scope. */
  nested: boolean
  /** Whether the list was on screen since the modal opened. */
  listed: boolean
  /** The seat whose picker is open. */
  slot: ModelSelectionSlot | undefined
  /** Only the current write can navigate or show feedback. */
  operation: { readonly kind: "saving" | "resetting" } | undefined
  expandedGroups: readonly string[]
}
