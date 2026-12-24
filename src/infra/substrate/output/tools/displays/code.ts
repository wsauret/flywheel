import { redactSecrets } from "../../../../redact-secrets.js";
import { boundedHeadline } from "../shell-summary.js";
import type { ToolDisplay } from "../types.js";

/** The name of a script that continues in the background: its first line of code, as every surface shows it
 *  (PI-INTERACTION-149). The whole source is masked first, because one line can hold part of a credential that spans
 *  several. `code` holds no options line. */
export function scriptTitle(code: string): string {
  for (const line of redactSecrets(code).split("\n")) {
    const title = boundedHeadline(line);
    if (title !== undefined) return title;
  }
  return "";
}

export const codeDisplay: ToolDisplay = {
  name: "code",
  action: "shell_exec",
  displayName: "Code",
  isOptimistic: false,
  // Only a script that continues in the background has a row, and the result of its call states its title.
  getPresentation: (_input, _executionCwd, context) => ({ name: "Code", detail: context?.targetDescription ?? "" }),
  resultContentFromExecutionOutput: true,
};
