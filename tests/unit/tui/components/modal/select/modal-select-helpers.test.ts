import { describe, it, expect } from "bun:test"
import {
  filterOptions,
  flattenWithCategories,
  firstSelectableRow,
  matchAction,
} from "../../../../../../src/tui/components/modal/select/modal-select-helpers.js"
import type { Action, ModalSelectOption } from "../../../../../../src/tui/components/modal/select/modal-select-types.js"

function option(id: string, title: string, category?: string, disabled = false): ModalSelectOption {
  return { id, title, value: id, category, disabled, description: `Desc for ${title}` }
}

describe("modal option filtering and layout", () => {
  it("ranks title matches above category matches and omits disabled commands", () => {
    const options = [
      option("debug", "Debug", "Plan"),
      option("plan", "Plan", "Workflow"),
      option("disabled", "Plan", "Workflow", true),
    ]
    expect(filterOptions(options, "").map((row) => row.id)).toEqual(["debug", "plan"])
    expect(filterOptions(options, "plan").map((row) => row.id)).toEqual(["plan", "debug"])
  })

  it("counts every match before capping the visible options", () => {
    const options = Array.from({ length: 201 }, (_, i) => option(`opt-${i}`, `Option ${i}`, "App"))
    const result = flattenWithCategories(filterOptions(options, "opt"), false)
    expect(result.capped).toBe(true)
    expect(result.totalMatches).toBe(201)
    expect(result.rows).toHaveLength(200)
    expect(result.rows.every((row) => row.kind === "option")).toBe(true)
  })

  it("inserts a single header before each group when categories are visible", () => {
    const options = [
      option("new", "New session", "App"),
      option("sessions", "Sessions", "App"),
      option("debug", "Debug", "Workflow"),
    ]
    const { rows } = flattenWithCategories(options, true)
    expect(rows.map((row) => row.kind === "category" ? row.categoryLabel : row.id)).toEqual(["App", "new", "sessions", "Workflow", "debug"])
  })
})

describe("firstSelectableRow", () => {
  it("returns 0 for empty rows", () => {
    expect(firstSelectableRow([])).toBe(0)
  })
})

describe("matchAction", () => {
  const actions: Action<string>[] = [
    { key: "a", label: "Archive", onTrigger: () => {} },
    { key: "A", label: "Apply", onTrigger: () => {} },
  ]

  it("matches action keys case-sensitively and leaves other keys unhandled", () => {
    expect(matchAction("a", actions)).toBe(actions[0])
    expect(matchAction("A", actions)).toBe(actions[1])
    expect(matchAction("x", actions)).toBeUndefined()
  })
})
