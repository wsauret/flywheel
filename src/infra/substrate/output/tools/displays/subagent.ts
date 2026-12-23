import { agentDetail, type ToolInput } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** Whether the input has begun to say what the agent is for. */
function namesDispatch(input: ToolInput): boolean {
  return typeof input.description === "string" || typeof input.persona === "string";
}

export const subagentDisplay: ToolDisplay = {
  name: "subagent",
  action: "task_subagent",
  displayName: "Subagent",
  isOptimistic: false,
  streamingInput: {
    bodyFields: {},
    presentationFields: ["description", "persona"],
  },
  rendersAsAgentBlock: namesDispatch,
  getPresentation: (input) => namesDispatch(input) ? { name: "Subagent", detail: agentDetail(input, "") ?? "" } : "input_not_ready",
};
