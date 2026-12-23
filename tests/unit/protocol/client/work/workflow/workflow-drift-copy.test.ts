import { describe, expect, test } from "bun:test"
import { workflowDriftExplanation } from "../../../../../../src/protocol/client/work/workflow/workflow-drift-copy.js"

describe("workflow drift copy", () => {
  test("says why a workflow whose definition changed cannot continue, names each changed part once, and says that Resume continues it once they are restored", () => {
    expect(workflowDriftExplanation({
      workflowDefinitionId: "implement",
      changes: [
        { component: "persona", id: "reviewer" },
        { component: "graph" },
        { component: "skill", id: "implementation" },
        { component: "agent", id: "review", aspect: "policy" },
        { component: "agent", id: "review", aspect: "output" },
        { component: "agent", id: "implement", aspect: "content" },
        { component: "skill", id: "code-review" },
        { component: "skill", id: "implementation" },
        { component: "skill", id: "verification" },
        { component: "skill", id: "debugging" },
        { component: "skill", id: "planning" },
        { component: "version" },
      ],
    })).toBe("The implement workflow cannot continue because its definition changed after it started. "
      + "These parts changed: the order of its phases; the settings of agent review; the instructions of agent implement; the output of agent review; skills implementation, code-review, verification, and 2 more; persona reviewer; the workflow engine. "
      + "Restore them, then press Resume, or start a new workflow.")
    expect(workflowDriftExplanation({ workflowDefinitionId: "gsd", changes: [{ component: "persona", id: "critic" }, { component: "persona", id: "explorer" }] }))
      .toContain("These parts changed: personas critic and explorer.")
  })
})
