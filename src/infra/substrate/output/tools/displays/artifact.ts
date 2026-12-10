import { strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** An artifact action runs the Claude engine against claude.ai, so its row is a command whose result it keeps. */
export const artifactDisplay: ToolDisplay = {
  name: "artifact",
  action: "shell_exec",
  displayName: "Artifact",
  verbs: { progressive: "Working on artifact", past: "Worked on artifact" },
  isOptimistic: false,
  preservesResultContent: true,
  getDetail: (input) => [strField(input, "action"), strField(input, "path") ?? strField(input, "url")].filter(Boolean).join(" ") || null,
};
