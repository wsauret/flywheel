import { strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

export const computerDisplay: ToolDisplay = {
  name: "computer",
  action: "shell_exec",
  displayName: "Computer use",
  // App contents and typed values stay out of the transcript.
  invocationBody: () => undefined,
  isOptimistic: false,
  preservesResultContent: true,
  getDetail: (input) => strField(input, "action") ?? null,
};
