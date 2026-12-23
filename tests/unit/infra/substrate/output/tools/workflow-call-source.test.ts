import { describe, expect, it } from "bun:test"
import { type WorkflowCallSource, workflowCallLaunched, workflowCallSource, workflowContentFileName, workflowSourceLabel } from "../../../../../../src/infra/substrate/output/tools/workflow-call-source.js"

describe("the source of a recorded workflow call", () => {
  it("decodes a JSON source and preserves the path or inline content", () => {
    const path = { kind: "path", path: "scratch/workflows/a.workflow.yaml" } satisfies WorkflowCallSource
    const content = { kind: "content", content: "id: survey-routes\n" } satisfies WorkflowCallSource
    expect(workflowCallSource({ source: JSON.stringify(path) })).toEqual(path)
    expect(workflowCallSource({ source: content })).toEqual(content)
  })

  it("reads no source from a call that names none it can launch", () => {
    expect(workflowCallSource(undefined)).toBeUndefined()
    expect(workflowCallSource({ description: "d" })).toBeUndefined()
    expect(workflowCallSource({ source: { kind: "path" } })).toBeUndefined()
    expect(workflowCallSource({ source: { kind: "content", path: "a.workflow.yaml" } })).toBeUndefined()
    for (const source of ["{", "null", "[]", '{"kind":"path"}']) {
      expect(workflowCallSource({ source })).toBeUndefined()
    }
  })

  it("labels a source by its file name", () => {
    expect(workflowSourceLabel({ kind: "path", path: "/s/scratch/workflows/survey-routes.workflow.yaml" })).toBe("Survey Routes")
    // A content source is labeled by the file that its launch saves, so its
    // card reads as the card of a path launch of that file.
    expect(workflowSourceLabel({ kind: "content", content: "id: survey-routes\nname: Survey routes\n" })).toBe("Survey Routes")
  })

  it("names the file of a content source by the workflow id, or workflow when the content names no slug id", () => {
    expect(workflowContentFileName("id: survey-routes\nname: Survey routes\n")).toBe("survey-routes.workflow.yaml")
    for (const content of ["id: Survey Routes\n", "id: ../escape\n", "id: a.b\n", "name: No id\n", "id: [unclosed\n", "- a list\n"]) {
      expect(workflowContentFileName(content)).toBe("workflow.workflow.yaml")
    }
  })

  it("pairs a call with the child it launched by its request", () => {
    // Only the launch read the id that a file declares, so a path call pairs by its request.
    expect(workflowCallLaunched({ source: { kind: "path", path: "a.workflow.yaml" }, description: "Fix it" }, "Fix it")).toBe(true)
    expect(workflowCallLaunched({ source: { kind: "path", path: "a.workflow.yaml" }, description: "Other" }, "Fix it")).toBe(false)
    // A content call launches the file that it saved, so it pairs as a path call does.
    expect(workflowCallLaunched({ source: { kind: "content", content: "id: a\n" }, description: "Fix it" }, "Fix it")).toBe(true)
    expect(workflowCallLaunched({ description: "Fix it" }, "Fix it")).toBe(false)
  })
})
