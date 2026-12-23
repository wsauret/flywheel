import { parseStringEdits } from "../../../../infra/substrate/file-mutations/file-edit/edit-input.js";
import { planStringEdits } from "../../../../infra/substrate/file-mutations/file-edit/string-edit.js";
import { canonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js";
import { publishToolFileEdits } from "./file-edit-tool-adapter.js";
import { lineRangeOfByteSpans } from "../files/file-read-ledger.js";
import { RetainedFileEditAuthority } from "../file-edits/retained-file-edit-host.js";
import { resolveToolPath, sessionPathInput } from "../files/tool-paths.js";
import { textCodeModeOutput, type RuntimeTool, type RuntimeToolInput, type ToolContext, type ToolResult } from "../types.js";

const EDIT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: "Absolute or cwd-relative path" },
    edits: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          old_string: { type: "string", description: "Exact text to replace, copied from file content shown earlier" },
          new_string: { type: "string" },
          replace_all: { type: "boolean" },
        },
        required: ["old_string", "new_string"],
      },
    },
  },
  required: ["path", "edits"],
} as const;

export const editDefinition: RuntimeTool = {
  name: "edit",
  action: "file_edit",
  description: "Replace exact text in one existing file. Each edits[] entry's old_string must identify one match in the file as it was before this call, unless its replace_all is true; entries must not overlap. All entries apply together or none do.",
  inputSchema: EDIT_INPUT_SCHEMA,
  codeMode: "shared",
  codeModeOutput: textCodeModeOutput,
  isConcurrencySafe: false,
  prepareAdmission: async (input, context) => sessionPathInput(input, context, "file"),
  reservedPaths: (input, executionCwd) => typeof input.path === "string" ? [canonicalMutationPath(resolveToolPath(executionCwd, input.path))] : [],
  async execute(input: RuntimeToolInput, context: ToolContext): Promise<ToolResult> {
    const path = input.path;
    const edits = parseStringEdits(input.edits);
    if (typeof path !== "string" || edits === undefined) {
      return { content: "Invalid input: edit expects { path, edits: [{ old_string, new_string, replace_all? }, ...] } with at least one entry, string text fields, and an optional boolean.", outcome: "error" };
    }
    const unchanged = edits.every((edit) => edit.oldString === edit.newString);
    const result = await publishToolFileEdits(context, {
      label: "Edit",
      paths: [path],
      admit: RetainedFileEditAuthority.admit,
      plan: ([admitted]) => {
        if (!admitted) throw new Error(`${path} was not admitted`);
        const before = admitted.authority.text;
        if (before === undefined) throw new Error(`${path} is not valid UTF-8`);
        const plan = planStringEdits(before, edits);
        if (unchanged) return [];
        const changedLines = lineRangeOfByteSpans(admitted.authority.encode(before), plan.spans);
        return [changedLines ? { admitted, after: plan.content, changedLines } : { admitted, after: plan.content }];
      },
    });
    return unchanged && result.outcome === "ok"
      ? { ...result, content: `Note: every old_string equals its new_string; ${path} is unchanged.` }
      : result;
  },
};
