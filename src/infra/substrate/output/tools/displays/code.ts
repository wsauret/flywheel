import { redactSecrets } from "../../../../redact-secrets.js";
import type { ToolInput } from "../detail-helpers.js";
import { stringField } from "../json-field.js";
import { boundedHeadline } from "../shell-summary.js";
import type { ToolDisplay } from "../types.js";

// Copied from opencode packages/core/src/codemode/input-blocks.ts at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT,
// THIRD-PARTY-NOTICES.md).
/** The line that opens an input block of a script, whose text runs up to the first line equal to the tag, group 3. It is
 *  lenient about spacing and the tag's quotes, as shell heredocs are: a near miss would otherwise run its text as code. */
export const INPUT_BLOCK_OPENER = /^\s*\/\/\s*@input:\s*([A-Za-z_$][\w$]*)\s*<<\s*(['"]?)([A-Za-z_$][\w$]*)\2\s*$/;

/** What heads the error of a script that failed after it wrote output. */
export const SCRIPT_ERROR_HEADING = "Script error:\n";

/** The options line of a script is a comment too. */
const LEADING_COMMENTS = /^(?:\s|\/\/.*|\/\*[\s\S]*?\*\/)+/;

/** The name of a script, as every surface shows it: its first line of code (PI-INTERACTION-149), so neither a comment
 *  nor an input block names it. The whole source is masked first, because one line can hold part of a credential that
 *  spans several. */
export function scriptTitle(source: string): string {
  const lines = redactSecrets(source).split(/\r?\n/);
  const code: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? "";
    const tag = INPUT_BLOCK_OPENER.exec(line)?.[3];
    const close = tag === undefined ? -1 : lines.indexOf(tag, at + 1);
    if (close === -1) code.push(line);
    else at = close;
  }
  const [first = ""] = code.join("\n").replace(LEADING_COMMENTS, "").split("\n", 1);
  return boundedHeadline(first) ?? "";
}

/** The script of a call: its `input`, or the `source` of an older recorded call. */
function scriptOf(input: ToolInput): string | undefined {
  return stringField(input, "input") ?? stringField(input, "source");
}

export const codeDisplay: ToolDisplay = {
  name: "code",
  action: "shell_exec",
  displayName: "Code",
  isOptimistic: false,
  // The result of a script that continues in the background states the title that its process records hold.
  getPresentation: (input, _executionCwd, context) => ({ name: "Code", detail: context?.targetDescription ?? scriptTitle(scriptOf(input) ?? "") }),
  invocationBody: (input) => {
    const content = scriptOf(input);
    return content ? { content, filetype: "javascript", presentation: "disclosure" } : undefined;
  },
  resultContentFromExecutionOutput: true,
};
