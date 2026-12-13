import type { ToolDisplay } from "../types.js";

export const codeDisplay: ToolDisplay = {
  name: "code",
  action: "shell_exec",
  displayName: "Code",
  isOptimistic: false,
  preservesResultContent: true,
  getDetail: () => null,
};
