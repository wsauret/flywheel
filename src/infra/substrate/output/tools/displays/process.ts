import type { AnyBlock } from "../../../events/output-blocks.js";
import { isSessionId } from "../../../session-id.js";
import { singleLine, strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

const RESUME = "Resume";

/** Only the Resume presentation of a process row can become a card. */
export function resumeTarget(block: AnyBlock): string | undefined {
  return block.kind === "tool" && block.name === "process" && block.presentation.name === RESUME && block.status !== "error" ? block.targetSessionId : undefined;
}

/** The row name of a control of a child session, or nothing for any other
 *  call. Interrupt and resume act on children only. A stop acts on a child
 *  when its process id is a session id, and its row reads Cancel, as a
 *  person's control of a child does (PI-INTERACTION-140); a stop of a
 *  command, as history from before children were processes holds, stays
 *  model plumbing. */
function controlName(input: Parameters<typeof strField>[0]): string | undefined {
  switch (strField(input, "action")) {
    case "interrupt": return "Interrupt";
    case "resume": return RESUME;
    case "stop": return isSessionId(strField(input, "process_id") ?? "") ? "Cancel" : undefined;
    default: return undefined;
  }
}

/** The work an agent started. Its reads, waits, and command stops are model
 *  plumbing; its interrupt, resume, and cancel of its own child show a row, so
 *  a person sees what the agent did to its child. The row names the action
 *  and its target by name or goal, as a message row does. */
export const processDisplay: ToolDisplay = {
  name: "process",
  action: "ui_meta",
  displayName: "Process",
  isOptimistic: false,
  hiddenFromTranscript: (input) => controlName(input) === undefined,
  targetSession: (input) => controlName(input) ? strField(input, "process_id") || undefined : undefined,
  getPresentation: (input, _executionCwd, context) => {
    const name = controlName(input);
    if (!name) return { name: "Process", detail: strField(input, "action") ?? "" };
    const id = strField(input, "process_id");
    if (!id) return "input_not_ready";
    return { name, detail: singleLine(context?.targetDescription ?? id) ?? id };
  },
};
