import { createPresentationTextSanitizer, sanitizePresentationBody, sanitizePresentationText } from "../../control-characters.js";
import { shellDetail, ShellDetailStream, type ShellDetailStep, type ToolInput } from "../detail-helpers.js";
import { normalizeShellSummary, streamingShellSummary, summarySentence } from "../shell-summary.js";
import type { StreamingRowDerivation, ToolDisplay } from "../types.js";
import type { ToolPresentation } from "../../../events/output-blocks.js";

const SCRIPT_RUNNER = "bash ";

// Recorded tool inputs used `edits` before the mutation contract. Remove this conversion after 2027-04-15.
const declaresMutation = (input: ToolInput): boolean => (input.mutates ?? input.edits) === true;

/** The sentence of a call without a summary: the command it ran, as its row
 *  shows it (PI-INTERACTION-198). A command declared to change project files
 *  is an edit, whatever runs it; once the changes land, workflow activity
 *  names the files they changed instead. */
function commandSentence(detail: string, mutates: boolean): ToolPresentation {
  if (!mutates) return { name: "Ran", detail };
  return { name: "Edited", detail: detail === "" ? "files" : `files with ${detail}` };
}

/** The row of a streaming command. Only the text that a delta adds is
 *  shortened, scanned, and sanitized, so the visible command grows by each
 *  delta. A script gains its `bash ` once the command that runs it is read:
 *  the row then sanitizes again from the start of the top-level command,
 *  where it holds the sanitizer's state, so an escape sequence open across
 *  the script's start reads as it does in the settled command. Without a
 *  summary the sentence is the growing command. The summary, which the schema
 *  puts first (ARCH-TOOLS-063), is the closed row's headline, so the command
 *  text never streams into a closed row (PI-INTERACTION-198). The row
 *  withholds the summary until the call's shape is known: its `mutates` field
 *  has a value or its command has begun. Until then the row is as empty as a
 *  call with no input, which a client does not show, so a mutating call never
 *  shows first as a plain command and then turns into an edit. Under a
 *  summary the command keeps its line breaks and indentation, since an opened
 *  row shows it as a body. After the last delta the row equals
 *  `resolveToolRowPresentation` of the whole input. */
function streamingShellRow(executionCwd: string): StreamingRowDerivation {
  const summary = streamingShellSummary();
  const stream = new ShellDetailStream(executionCwd);
  let sanitizer = createPresentationTextSanitizer();
  /** The sanitizer's state and the detail's length at the scanner's floor. */
  let floor = { offset: 0, state: sanitizer.state(), length: 0 };
  /** Where the scripts at or after the floor start, in order. */
  let scripts: number[] = [];
  let detail = "";
  let begun = false;
  /** Whether the detail keeps its layout, which a summary decides. */
  let form = false;
  let ended = false;

  /** Sanitizes the shortened command between two offsets, with the runner
   *  before each script that starts there, as the settled detail has it. */
  const feed = (from: number, to: number): void => {
    let copied = from;
    for (const start of scripts) {
      if (start < from || start >= to) continue;
      detail += sanitizer.push(stream.slice(copied, start) + SCRIPT_RUNNER);
      copied = start;
    }
    detail += sanitizer.push(stream.slice(copied, to));
  };

  const apply = (step: ShellDetailStep): void => {
    const end = stream.end;
    let from = end - step.text.length;
    if (step.scripts.length > 0) {
      scripts = [...scripts, ...step.scripts].sort((left, right) => left - right);
      sanitizer = createPresentationTextSanitizer(floor.state);
      detail = detail.slice(0, floor.length);
      from = floor.offset;
    }
    if (step.floor > floor.offset) {
      feed(from, step.floor);
      floor = { offset: step.floor, state: sanitizer.state(), length: detail.length };
      scripts = scripts.filter((start) => start >= step.floor);
      from = step.floor;
    }
    feed(from, end);
  };

  return {
    advance: (additions, fields) => {
      if (additions.summary !== undefined) summary.push(additions.summary);
      if (fields.summary !== undefined) summary.settle(fields.summary);
      const stated = summary.current();
      const layout = stated !== undefined;
      const text = additions.command;
      if (!begun && (text !== undefined || fields.command !== undefined)) {
        begun = true;
        form = layout;
        sanitizer = createPresentationTextSanitizer({ layout });
        floor = { ...floor, state: sanitizer.state() };
      }
      if (text !== undefined) apply(stream.advance(text));
      // The closing quote ends the command, which completes its last line.
      if (!ended && fields.command !== undefined) {
        ended = true;
        apply(stream.finish());
      }
      // A summary that follows its command arrives only once the command
      // ended, so the command's detail is derived once more in the summary's form.
      if (ended && layout !== form) {
        form = layout;
        const whole = shellDetail(fields, executionCwd) ?? "";
        detail = layout ? sanitizePresentationBody(whole) : sanitizePresentationText(whole);
      }
      // Without a summary the detail is already one sanitized line, as the sentence reads it.
      return stated === undefined || !(begun || fields.mutates !== undefined)
        ? { presentation: { name: bashDisplay.displayName, detail }, sentence: commandSentence(detail, declaresMutation(fields)) }
        : { presentation: { name: bashDisplay.displayName, detail, summary: stated }, sentence: summarySentence(stated) };
    },
  };
}

export const bashDisplay: ToolDisplay = {
  name: "bash",
  action: "shell_exec",
  displayName: "Bash",
  verbs: { progressive: "Run", past: "Ran" },
  isOptimistic: false,
  preservesResultContent: true,
  resultContentFromExecutionOutput: true,
  streamingInput: {
    bodyFields: {},
    presentationFields: ["summary", "mutates", "command"],
    row: streamingShellRow,
  },
  declaresMutation,
  /** Names a call by its command, and by the summary its agent wrote beside
   *  it (PI-INTERACTION-198). A call with a summary and no command yet
   *  presents already, so its closed row shows the summary first. */
  getPresentation: (input, cwd) => {
    const detail = shellDetail(input, cwd);
    const summary = normalizeShellSummary(input.summary);
    if (detail === null && summary === undefined) return "input_not_ready";
    return { name: bashDisplay.displayName, detail: detail ?? "", ...(summary === undefined ? {} : { summary }) };
  },
  /** Presents a shell command by the summary its agent wrote, or else by the
   *  command its row shows (PI-INTERACTION-198). */
  getSentence: (input, _executionCwd, presentation) =>
    presentation.summary === undefined ? commandSentence(presentation.detail, declaresMutation(input)) : summarySentence(presentation.summary),
};
