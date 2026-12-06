import type {
  ModelAssignmentRow,
  ModelOptionRow,
  ModelSelectionEffort,
} from "../../../protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import type { ModalDisclosureItem } from "../../components/modal/modal-disclosure.js"

export type ModelAssignmentContent =
  | { kind: "assignment"; row: ModelAssignmentRow }
  | { kind: "spacer" }
  | { kind: "heading"; title: string }

export type ModelAssignmentItem = ModalDisclosureItem<ModelAssignmentContent>

export type ModelModalView =
  | { kind: "assignments" }
  /** `direct` marks the Model and effort surface of one session, which a
   *  person opens without the Models list: its heading names the session's
   *  agent, and a save closes it. */
  | { kind: "models"; displayLabel?: string; direct?: boolean }

export interface ModelModalState {
  view: ModelModalView
  /** Whose settings the list edits: this tab's session, the profile's
   *  defaults, or one workflow run's agent records. */
  scope: "session" | "defaults" | "workflow"
  profileOwned?: boolean
  savedModel?: string
  subagent?: boolean
  /** What a workflow run's settings say while they have no row. */
  workflowEmpty?: string
  scopeToggleAvailable: boolean
  assignmentItems: readonly ModelAssignmentItem[]
  modelOptions: readonly ModelOptionRow[]
  query: string
  pendingEfforts: ReadonlyMap<string, ModelSelectionEffort>
  cursor: number
  loading: boolean
  confirmReset: boolean
  auth?: RuntimeAuthView
}
