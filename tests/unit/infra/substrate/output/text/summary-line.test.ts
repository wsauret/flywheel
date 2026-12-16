import { expect, it } from "bun:test"
import { summaryLine } from "../../../../../../src/infra/substrate/output/text/summary-line.js"

it.each([
  ["Read paths, e.g. src/app.ts. Fixed the bug.", "Read paths, e.g. src/app.ts"],
  ["Done.", "Done"],
  ["## Result", "Result"],
  ["", ""],
  ["Fixed it!\nMore detail.", "Fixed it!"],
  ["## Result\n\n**Summary:** Implemented the shared\nworkflow card. Added tests.", "Summary: Implemented the shared workflow card"],
  ["Clean: no findings\n\nEvidence:\n- src/a.ts:1 ok.", "Clean: no findings"],
  ["## Result\nAll 3 checks passed\n- lint: ok\n- test: ok.", "All 3 checks passed"],
  ["Findings:\n- P1 broken. Fix it.", "P1 broken"],
])("selects the opening result sentence from %s", (input, expected) => {
  expect(summaryLine(input)).toBe(expected)
})
