import { singleLine, strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** A move of the chat to another directory: the row names the directory as the call gave it. */
export const changeDirectoryDisplay: ToolDisplay = {
  name: "change_directory",
  action: "ui_meta",
  displayName: "Change Directory",
  verbs: { progressive: "Changing directory", past: "Changed directory" },
  isOptimistic: false,
  getDetail: (input) => singleLine(strField(input, "path")),
};
