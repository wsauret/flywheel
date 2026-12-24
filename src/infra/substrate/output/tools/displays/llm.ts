import { singleLine, strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** One model call of a script. The row names the call, and its result states the model that answered. The prompt and
 *  the answer stay with the script. */
export const llmDisplay: ToolDisplay = {
  name: "llm",
  action: "shell_exec",
  displayName: "Model Call",
  isOptimistic: false,
  preservesResultContent: false,
  getPresentation: (input, _executionCwd, context) => {
    const label = singleLine(strField(input, "label"));
    const model = context?.targetDescription;
    const detail = label && model ? `${label} (${model})` : label || model;
    return detail ? { name: "Model Call", detail } : "input_not_ready";
  },
};
