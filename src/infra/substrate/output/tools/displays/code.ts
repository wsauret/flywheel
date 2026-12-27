import { redactSecrets } from "../../../../redact-secrets.js";
import { boundedHeadline } from "../shell-summary.js";
import type { ToolDisplay } from "../types.js";

// Copied from opencode packages/core/src/codemode/input-blocks.ts at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT,
// THIRD-PARTY-NOTICES.md).
/** The line that opens an input block of a script, whose text runs up to the first line equal to the tag, group 3. It is
 *  lenient about spacing and the tag's quotes, as shell heredocs are: a near miss would otherwise run its text as code. */
export const INPUT_BLOCK_OPENER = /^\s*\/\/\s*@input:\s*([A-Za-z_$][\w$]*)\s*<<\s*(['"]?)([A-Za-z_$][\w$]*)\2\s*$/;

/** The options line of a script is a comment too. */
const LEADING_COMMENTS = /^(?:\s|\/\/.*|\/\*[\s\S]*?\*\/)+/;

/** The name in the agent's process list: the first line of code, so neither a comment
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

export const codeDisplay: ToolDisplay = {
  name: "code",
  action: "shell_exec",
  displayName: "Code",
  isOptimistic: false,
  getDetail: () => "",
  preservesResultContent: false,
};
