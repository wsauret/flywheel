import { describe, expect, test } from "bun:test"
import { buildModelModalItems } from "../../../../../src/tui/modals/model/model-modal-helpers.js"
import type { ModelAssignmentRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { fakeRow } from "./_model-modal-fixtures"

const NONE: ReadonlySet<string> = new Set()

describe("model modal grouping", () => {
  test("orders Chat, Agents and Background and expands Reviewer in metadata order", () => {
    const rows: ModelAssignmentRow[] = [
      fakeRow("chat", "Chat"),
      fakeRow("learning-review", "Learning Review"),
      fakeRow("title-generation", "Title Generation"),
      fakeRow("explorer", "Explorer"),
      { ...fakeRow("reviewer", "Reviewer"), matchesInheritedPair: true },
      fakeRow("workflow-agent", "Workflow"),
      fakeRow("reviewer-security", "Security"),
      fakeRow("reviewer-design", "Design"),
      fakeRow("reviewer-quality", "Quality"),
      fakeRow("reviewer-uat", "UAT"),
      fakeRow("reviewer-elegance", "Elegance"),
      fakeRow("reviewer-performance", "Performance"),
      fakeRow("reviewer-data-integrity", "Data Integrity"),
      fakeRow("reviewer-mechanism", "Mechanism"),
    ]
    const collapsed = buildModelModalItems(rows, NONE)
    const itemLabels = collapsed.map((item) => item.kind === "assignment" ? item.row.slot.roleId : item.kind === "heading" ? item.title : item.kind)
    expect(itemLabels).toEqual(["chat", "spacer", "Agents", "workflow-agent", "reviewer", "explorer", "spacer", "Background", "learning-review", "title-generation"])
    expect(collapsed.find((item) => item.kind === "assignment" && item.row.slot.roleId === "reviewer")).toMatchObject({ row: { matchesInheritedPair: true }, disclosure: { id: "reviewer", expanded: false, interaction: "primary-and-disclosure" } })
    const expanded = buildModelModalItems(rows, new Set(["reviewer"]))
    const items = expanded.map((item) => item.kind === "assignment"
      ? { roleId: item.row.slot.roleId, depth: item.depth }
      : item.kind === "heading" ? item.title : item.kind)
    expect(items).toEqual([
      { roleId: "chat", depth: 0 },
      "spacer",
      "Agents",
      { roleId: "workflow-agent", depth: 0 },
      { roleId: "reviewer", depth: 0 },
      { roleId: "reviewer-quality", depth: 1 },
      { roleId: "reviewer-elegance", depth: 1 },
      { roleId: "reviewer-design", depth: 1 },
      { roleId: "reviewer-data-integrity", depth: 1 },
      { roleId: "reviewer-performance", depth: 1 },
      { roleId: "reviewer-security", depth: 1 },
      { roleId: "reviewer-mechanism", depth: 1 },
      { roleId: "reviewer-uat", depth: 1 },
      { roleId: "explorer", depth: 0 },
      "spacer",
      "Background",
      { roleId: "learning-review", depth: 0 },
      { roleId: "title-generation", depth: 0 },
    ])
  })
})
