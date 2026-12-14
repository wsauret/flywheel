import type { ToolDisplay } from "../types.js";

export const codeDisplay: ToolDisplay = {
  name: "code",
  action: "shell_exec",
  displayName: "Code",
  // The script presents as its child calls, not as source (PI-INTERACTION-149).
  invocationBody: () => undefined,
  isOptimistic: false,
  preservesResultContent: true,
  getDetail: () => null,
};
