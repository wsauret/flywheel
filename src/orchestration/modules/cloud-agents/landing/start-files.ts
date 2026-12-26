import type { StartFiles } from "../messages/work-values.js"
import type { Capture } from "./work-landings.js"

/** The checkout that a machine gets, as one reading of a directory states it. */
export type StartCapture = Pick<Capture, "directory" | "commit" | "ignoreRules" | "checkout">

/** The document of a start, with the path of the work tree as the machine or its image has it. */
export function startFilesOf(capture: StartCapture, { workTree, runsSetup, commit = capture.commit }: { readonly workTree: string; readonly runsSetup: boolean; readonly commit?: string }): StartFiles {
  const { checkout: { format, shallow, branch, lineEndings }, ignoreRules } = capture
  return { commit, format: format === "sha256" ? "sha256" : "sha1", shallow, lineEndings, ignoreRules, workTree, runsSetup, ...(branch === undefined ? {} : { branch }) }
}
