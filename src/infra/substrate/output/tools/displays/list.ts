import { listDetail } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

export const listDisplay: ToolDisplay = {
  name: "list",
  action: "list",
  displayName: "List",
  isOptimistic: true,
  preservesResultContent: true,
  getDetail: listDetail,
};
