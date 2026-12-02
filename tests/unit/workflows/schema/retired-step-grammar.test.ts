import { describe, expect, it } from "bun:test"
import { decodeWorkflowFile } from "../../../../src/workflows/vm/admission/workflow-file.js"
import { RETIRED_FLOW_CASES, stepFile } from "../../../helpers/retired-step-cases.js"

describe("a saved file of the retired step grammar, by flow entry kind", () => {
  it.each(RETIRED_FLOW_CASES)("converts a $kind", ({ steps, flow, phases }) => {
    const decoded = decodeWorkflowFile({ file: "converted.workflow.yaml", content: stepFile(steps, flow) })
    if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics))
    expect(decoded.definition.phases).toMatchObject(phases)
    expect(decoded.definition.phases).toHaveLength(phases.length)
  })

  // A phase runs no brief by its own name, so the phase of a step that ran a
  // brief file names it, also when the brief has the step's name.
  it("names the brief that a step without instructions ran", () => {
    const steps = { a: { name: "a", file: "bundled:steps/a.md" }, b: { name: "b", file: "bundled:steps/other.md" }, c: { name: "c", file: "steps/c.md" } }
    const decoded = decodeWorkflowFile({ file: "converted.workflow.yaml", content: stepFile(steps, [{ step: "a" }, { step: "b" }, { step: "c" }]) })
    if (!decoded.ok) throw new Error(JSON.stringify(decoded.diagnostics))
    expect(decoded.definition.phases).toMatchObject([{ phase: "a", runs: "a" }, { phase: "b", runs: "other" }, { phase: "c", runs: "c" }])
  })
})
