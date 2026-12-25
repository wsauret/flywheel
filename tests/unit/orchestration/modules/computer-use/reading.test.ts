import { describe, expect, test } from "bun:test"
import { difference, readingLines, type ControlNode } from "../../../../../src/orchestration/modules/computer-use/reading.js"

const ref = "@s123:e1"
const inWindow = (...children: ControlNode[]) => readingLines({ role: "window", name: "Doc", children }).slice(1).map(({ text }) => text.slice(2))

describe("text of a reading", () => {
  test("gives each control one line that says each thing once", () => {
    const cases: readonly (readonly [string, ControlNode, readonly string[]])[] = [
      ["every part in its order", {
        role: "textfield", name: "Name", ref_id: ref, value: "Ada", description: "Your name", placeholder: "First", states: ["focused", "required"], children_count: 12,
      }, ['textfield "Name" @s123:e1 = "Ada" description "Your name" placeholder "First" (focused, required) [12 inside, not read]']],
      ["text with line breaks stays one line", { role: "textfield", ref_id: ref, value: 'a\n"b"' }, ['textfield @s123:e1 = "a\\n\\"b\\""']],
      ["a cleared field shows its empty value", { role: "textfield", name: "Name", value: "" }, ['textfield "Name" = ""']],
      ["a value equal to the name", { role: "link", name: "Home", value: "Home" }, ['link "Home"']],
      ["texts that repeat the name, the role or each other", {
        role: "button", name: "Save", description: "Save", role_description: "button", placeholder: "", hint: "Keeps it", subrole: "Keeps it",
      }, ['button "Save" hint "Keeps it"']],
      ["the state that nearly every web control carries", { role: "button", name: "Menu", states: ["collapsed"] }, ['button "Menu"']],
      ["the state of an open control", { role: "button", name: "Menu", states: ["expanded"] }, ['button "Menu" (expanded)']],
      ["offscreen without a ref", { role: "image", name: "Logo", states: ["offscreen"] }, ['image "Logo"']],
      ["offscreen with a ref", { role: "button", name: "More", ref_id: ref, states: ["offscreen"] }, ['button "More" @s123:e1 (offscreen)']],
      ["a grid address", { role: "cell", name: "Total", native_id: { kind: "grid_cell", value: "B7" } }, ['cell B7 "Total"']],
      ["another native ID", { role: "cell", name: "Total", native_id: { kind: "ax_identifier", value: "x1" } }, ['cell "Total"']],
      ["the size of a grid", { role: "table", name: "Sheet", states: ["focused"], row_count: 12, column_count: 3 }, ['table "Sheet" (focused, 12 rows, 3 columns)']],
      ["a cut control without a count", { role: "group", subtree_truncated: true }, ["group [more inside, not read]"]],
      ["unnamed containers", { role: "group", states: ["collapsed"], children: [{ role: "unknown", value: "-", children: [{ role: "button", name: "Go" }] }] }, ['button "Go"']],
      ["the text inside a control of the same name", {
        role: "button", name: "Save", children: [{ role: "group", children: [{ role: "statictext", name: "Save", value: "Save" }, { role: "statictext", name: "Ctrl+S" }] }],
      }, ['button "Save"', '  statictext "Ctrl+S"']],
    ]
    for (const [label, node, expected] of cases) expect(inWindow(node), label).toEqual([...expected])
  })
})

describe("difference between two readings", () => {
  const list = (...names: string[]) => readingLines({ role: "list", children: names.map(name => ({ role: "option", name, ref_id: ref })) })

  test("separates distant changes and ignores new refs", () => {
    const names = Array.from({ length: 12 }, (_, index) => `Row ${index}`)
    const after = names.with(1, "First").with(9, "Last")
    expect(difference(list(...names), list(...after))).toBe([
      '    option "Row 0" @s123:e1', '-   option "Row 1"', '+   option "First" @s123:e1', '    option "Row 2" @s123:e1', "...",
      '    option "Row 8" @s123:e1', '-   option "Row 9"', '+   option "Last" @s123:e1', '    option "Row 10" @s123:e1',
    ].join("\n"))
  })

  test("gives no difference that is as long as the text or too costly to find", () => {
    expect(difference(list("A"), list("B"))).toBeUndefined()
    const many = (prefix: string) => Array.from({ length: 2_000 }, (_, index) => `${prefix} ${index}`)
    expect(difference(list(...many("Old")), list(...many("New")))).toBeUndefined()
  })
})
