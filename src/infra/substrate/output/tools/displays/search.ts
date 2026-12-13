import { searchDetail } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

export const searchDisplay: ToolDisplay = {
  name: "search",
  action: "search",
  displayName: "Search",
  isOptimistic: true,
  preservesResultContent: true,
  streamingInput: {
    bodyFields: {},
    presentationFields: ["pattern", "path", "glob", "type", "output_mode"],
  },
  getDetail: (input, executionCwd) => searchDetail(input, executionCwd, "glob", "type"),
};
