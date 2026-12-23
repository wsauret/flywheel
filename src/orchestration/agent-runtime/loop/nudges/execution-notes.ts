import type { AfterToolCallHook } from "../tool-calls/agent-loop-tools.js";
import { parseBashResultDetails } from "../../tools/bash/bash.js";

const SIGNATURE_MAX_CHARS = 160;
const ERROR_LINE_RE = /^(error\b|.*\berror:|traceback|panic:|fatal:|assertion)/i;

function errorSignature(content: string, exitCode: number): string {
  const lines = content.split("\n").map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) => ERROR_LINE_RE.test(line));
  if (errorLine) return errorLine.slice(0, SIGNATURE_MAX_CHARS);
  // No recognizable error line: fingerprint the leading output so only
  // identical-looking failures count as the same error. Distinct failures
  // that happen to share an exit code (e.g. successive different compile
  // errors, both exit 2) must not trip the repeated-error note.
  return `exit:${exitCode}:${lines.slice(0, 3).join("|")}`.slice(0, SIGNATURE_MAX_CHARS);
}

/**
 * Appends a corrective note to a bash result when the same error family
 * surfaces on consecutive commands. Complements the repetition guard, which
 * watches for repeated identical tool *inputs*; this hook watches repeated
 * failure *outcomes* across differing commands.
 *
 * State is scoped to one agent loop run. The note fires at most once per
 * failure streak (a success re-arms it), so the model is nudged exactly when
 * the pattern appears and never nagged afterward.
 */
export function createExecutionNotesHook(): AfterToolCallHook {
  let lastSignature: string | null = null;
  let repeats = 0;
  let noted = false;

  return (call, result, context) => {
    if ((context.toolNames?.logical(call.name) ?? call.name) !== "bash" || typeof result.content !== "string") return result;
    const { exitCode, noMatch } = parseBashResultDetails(result.details ?? {});
    // Background launches, blocked commands, and policy rejections carry no
    // exit code, and a search that found nothing did not fail; they are not
    // execution evidence either way.
    if (exitCode === undefined || noMatch) return result;

    if (exitCode === 0) {
      lastSignature = null;
      repeats = 0;
      // A success ends the failure streak. Re-arm the note so a genuinely
      // new streak later in a long-lived run (chat runners span a whole
      // session) can nudge again; each streak still fires at most once.
      noted = false;
      return result;
    }
    const signature = errorSignature(result.content, exitCode);
    repeats = signature === lastSignature ? repeats + 1 : 1;
    lastSignature = signature;
    if (repeats < 2 || noted) return result;
    noted = true;
    return { ...result, content: `${result.content}\n\nExecution note: the same error has now occurred twice in a row. Stop retrying this command pattern; re-read the error, check your assumptions, and switch to a different approach.` };
  };
}
