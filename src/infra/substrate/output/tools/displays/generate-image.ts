import { formatDisplayPath, singleLine, strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

export const generateImageDisplay: ToolDisplay = {
  name: "generate_image",
  action: "file_write",
  displayName: "Generate image",
  isOptimistic: false,
  getDetail: (input, executionCwd) => singleLine(formatDisplayPath(strField(input, "path"), executionCwd)),
};
