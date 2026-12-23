import { parseSchema } from "../../../helpers/schema-assertions.js";
import { describe, expect, it } from "bun:test";
import { WorkflowRowsSchema } from "../../../../src/workflows/view/schemas.js";

// ---------------------------------------------------------------------------
// Step.model cleanup (T5)
// ---------------------------------------------------------------------------
describe("Step.model cleanup", () => {
  it("the rows schema rejects a model field on a persisted attempt", () => {
    const rows = {
      attempts: [{
        id: "step-1",
        definitionId: "implement",
        briefId: "implement",
        workflowDefinitionId: "plan-implement",
        name: "Implement",
        status: "pending",
        writes: [],
        resumeRevertCount: 0,
        model: "gpt-5.4",
      }],
      cursor: 0,
      status: "idle",
      mutationLog: [],
    };
    expect(() => parseSchema(WorkflowRowsSchema, rows)).toThrow(/Expected no excess property/);
  });
});
