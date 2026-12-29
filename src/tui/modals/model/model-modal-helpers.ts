import { workflowModelPhaseHeading, workflowModelRowLabel, type WorkflowModelSettings } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
import type { ModelAssignmentRow, ModelOptionRow } from "../../../protocol/auth/model-assignment-protocol-types.js"
import { DEFAULT_ROLES, parentRoleId, ROLE_GROUP_ORDER } from "../../../orchestration/config/roles.js"
import type { ModelAssignmentContent, ModelAssignmentItem, ModelModalState } from "./model-modal-types.js"
import { offersRetry } from "../../components/modal/reading-retry.js"
import { flattenModalDisclosureTree, type ModalDisclosureNode } from "./modal-disclosure.js"

export function buildModelModalItems(
  assignments: readonly ModelAssignmentRow[],
  expandedGroups: ReadonlySet<string>,
): readonly ModelAssignmentItem[] {
  const partitioned = partitionAssignments(assignments)
  // Chat leads unheaded: it is the assignment most users came to change.
  // Other roles follow the one group order every model surface shares.
  const titles = { agents: "Agents", background: "Background" }
  const assignmentItems: ModelAssignmentItem[] = []
  for (const group of ROLE_GROUP_ORDER) {
    const items = flattenModalDisclosureTree(hierarchyNodes(partitioned[group]), expandedGroups)
    if (group === "core") assignmentItems.push(...items)
    else appendHeadedItems(assignmentItems, titles[group], items)
  }

  return assignmentItems
}

/** Whether Ctrl+R means Reset: not while it reads a failed list again. A workflow can reset only the choices made for
 *  this run. */
export function canResetAssignments(state: ModelModalState): boolean {
  return state.view.kind === "assignments" && !offersRetry(state.reading) && (state.scope !== "workflow"
    || state.assignmentItems.some(item => item.kind === "assignment" && item.row.modelSource === "explicit"))
}

/** A phase with several records needs a heading unless its section already names it. */
export function buildWorkflowModelItems(
  phases: WorkflowModelSettings["phases"],
  assignments: readonly ModelAssignmentRow[],
): readonly ModelAssignmentItem[] {
  const current = new Map(assignments.map((row) => [row.slot.roleId, row]))
  const items: ModelAssignmentItem[] = []
  for (const [index, phase] of phases.entries()) {
    const previous = phases[index - 1]
    const depth = phase.section ? 1 : 0
    const multiple = phase.rows.length > 1
    if (previous && (previous.section !== phase.section || multiple || previous.rows.length > 1)) {
      items.push({ kind: "spacer", depth: 0 })
    }
    if (phase.sectionStart && phase.section) items.push({ kind: "heading", title: phase.section, section: true, depth: 0 })
    const headed = workflowModelPhaseHeading(phase)
    if (headed) items.push({ kind: "heading", title: phase.phaseId, depth })
    for (const row of phase.rows) {
      items.push({
        kind: "assignment", depth: headed && phase.section ? 2 : depth,
        row: { ...(current.get(row.slot.roleId) ?? row), label: workflowModelRowLabel(phase, row) },
      })
    }
  }
  return items
}

function visibleLeaves(items: readonly ModelAssignmentContent[]): ModelAssignmentItem[] {
  return flattenModalDisclosureTree(items.map((item) => ({ item })), new Set())
}

function appendHeadedItems(out: ModelAssignmentItem[], title: string, items: readonly ModelAssignmentItem[]): void {
  if (items.length === 0) return
  if (out.length > 0) out.push(...visibleLeaves([{ kind: "spacer" }]))
  out.push(...visibleLeaves([{ kind: "heading", title }]), ...items)
}

interface PartitionResult {
  core: ModelAssignmentRow[]
  agents: ModelAssignmentRow[]
  background: ModelAssignmentRow[]
}

function partitionAssignments(assignments: readonly ModelAssignmentRow[]): PartitionResult {
  const result: PartitionResult = {
    core: [],
    agents: [],
    background: [],
  }

  for (const row of assignments) {
    const group = DEFAULT_ROLES[row.slot.roleId]?.group ?? "agents"
    result[group].push(row)
  }
  return result
}

function hierarchyNodes(rows: readonly ModelAssignmentRow[]): ModalDisclosureNode<ModelAssignmentContent>[] {
  const rowIds = new Set(rows.map((row) => row.slot.roleId))
  const childrenByParent = new Map<string, ModelAssignmentRow[]>()
  for (const row of rows) {
    const parent = parentRoleId(row.slot.roleId)
    if (!parent || !rowIds.has(parent)) continue
    const children = childrenByParent.get(parent) ?? []
    children.push(row)
    childrenByParent.set(parent, children)
  }

  function nodeFor(row: ModelAssignmentRow): ModalDisclosureNode<ModelAssignmentContent> {
    const item: ModelAssignmentContent = { kind: "assignment", row }
    const children = (childrenByParent.get(row.slot.roleId) ?? []).toSorted((left, right) => roleOrder(left) - roleOrder(right)).map(nodeFor)
    return children.length === 0
      ? { item }
      : { item, disclosure: { id: row.slot.roleId, interaction: "primary-and-disclosure", children } }
  }

  return rows.filter((row) => {
    const parent = parentRoleId(row.slot.roleId)
    return !parent || !rowIds.has(parent)
  }).toSorted((left, right) => roleOrder(left) - roleOrder(right)).map(nodeFor)
}

function roleOrder(row: ModelAssignmentRow): number {
  return DEFAULT_ROLES[row.slot.roleId]?.order ?? Number.POSITIVE_INFINITY
}

export function isSelectableItem(
  item: ModelAssignmentItem | undefined,
): item is Extract<ModelAssignmentItem, { kind: "assignment" | "available" }> {
  return item?.kind === "assignment" || item?.kind === "available"
}

/** What identifies one model of the picker while its list changes. */
export function modelOptionKey(option: ModelOptionRow): string {
  return `model:${option.model ?? "inherit"}`
}
