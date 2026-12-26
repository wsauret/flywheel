import { Schema } from "effect";
import type { AgentFailureDisplay } from "../events/output-blocks.js";

/** File changes of an agent that could not land in its directory (ARCH-SESSIONS-059). A subagent's completion and a
 *  workflow's failed attempt record it. */
export const UnlandedWorkSchema = Schema.Struct({
  reason: Schema.NonEmptyString,
  /** The files that kept the changes from landing, when single files did. */
  files: Schema.Array(Schema.String),
  /** The name of the copy that stays until the changes land or the session is deleted. Absent when nothing could be kept,
   *  which `reason` then says. */
  kept: Schema.optionalKey(Schema.String),
});

export type UnlandedWork = typeof UnlandedWorkSchema.Type;

const UNLANDED = "The file changes did not reach the project";

/** What every reader of a failed attempt learns: the reason, the files, and the kept copy. */
export function unlandedText(work: UnlandedWork): string {
  const { reason, kept, files } = evidence(work);
  return `${UNLANDED}: ${[reason, ...files, ...kept].join(" ")}`;
}

/** The same facts on the row of a failed subagent, live and replayed. The clients cut each line at the row's width, so the
 *  kept copy has a line of its own before the files. */
export function unlandedFailureDisplay(work: UnlandedWork): AgentFailureDisplay {
  const { reason, kept, files } = evidence(work);
  return { title: "Subagent failed", message: UNLANDED, guidance: "Send a message to retry.", detail: [reason, ...kept, ...files].join("\n") };
}

function evidence({ reason, files, kept }: UnlandedWork) {
  return {
    reason: `${reason.replace(/\.$/, "")}.`,
    files: files.length > 0 ? [`Files: ${files.join(", ")}.`] : [],
    kept: kept === undefined ? [] : [`Flywheel kept the changes as ${kept}.`],
  };
}
