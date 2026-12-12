import { strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

export const computerDisplay: ToolDisplay = {
  name: "computer",
  action: "shell_exec",
  displayName: "Computer use",
  verbs: { progressive: "Using the computer", past: "Used the computer" },
  isOptimistic: false,
  preservesResultContent: true,
  getDetail: (input) => strField(input, "action") ?? null,
};
