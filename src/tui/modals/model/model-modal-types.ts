import type {
  ModelAssignmentRow,
  ModelOptionRow,
  ModelSelectionEffort,
  ModelSelectionSlot,
  RuntimeModelAssignmentScope,
  RuntimeModelAssignmentWriteScope,
  RuntimeSaveModelEffortMutation,
} from "../../../protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import type { WorkflowModelSettings } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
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
  scope: RuntimeModelAssignmentWriteScope["kind"]
  scopeRestriction?: string
  scopeChoices?: readonly { label: string; selected: boolean; select: () => void }[]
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
  cursor: number
  loading: boolean
  confirmReset: boolean
  auth?: RuntimeAuthView
}

/** The controller owns one store. ModelModalState adds the derived display rows and actions. */
export interface ModelModalStore extends Pick<ModelModalState, "scope" | "view" | "cursor" | "modelOptions" | "query" | "pendingEfforts" | "pendingSpeed" | "confirmReset"> {
  nested: boolean
  sessionId: string | undefined
  workflow: ({ readonly workflowId: string } & Pick<WorkflowModelSettings, "phases" | "declares">) | undefined
  assignments: readonly ModelAssignmentRow[]
  /** The scope that `assignments` were read from. After a scope change it differs from the open scope until the new rows arrive. */
  assignmentsScope: RuntimeModelAssignmentScope["kind"]
  activeSlot: ModelSelectionSlot | undefined
  /** Only the current operation can install its result, navigate or show feedback. */
  operation: { kind: "idle" } | {
    kind: "loading_assignments" | "loading_models" | "saving" | "resetting"
    operationId: number
  }
  expandedGroups: readonly string[]
}
