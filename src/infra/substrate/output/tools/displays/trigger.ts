import { singleLine, strField } from "../detail-helpers.js"
import type { ToolDisplay } from "../types.js"

export const triggerDisplay: ToolDisplay = {
  name: "trigger",
  action: "ui_meta",
  displayName: "Watch",
  isOptimistic: false,
  getDetail: (input) => singleLine(strField(input, "repo") ?? strField(input, "at") ?? strField(input, "action")),
}
