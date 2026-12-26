import { createHash } from "node:crypto"
import { join } from "node:path"
import { ContainedPathError } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { publishFileEdits } from "../../../agent-runtime/tools/file-edits/file-edit-operation.js"
import { observeFileState, type ExpectedFileState } from "../../../agent-runtime/tools/file-edits/file-state.js"
import { describeStop, publishProjectChanges } from "../../../agent-runtime/tools/file-edits/project-changes.js"
import { RetainedFileEditAuthority } from "../../../agent-runtime/tools/file-edits/retained-file-edit-host.js"
import { cleanEnvironment, GIT_TIMEOUT_MS } from "../landing/git-directory.js"
import { blobId } from "../landing/private-repository.js"
import { SETUP_SCRIPT } from "../landing/project-files.js"
import type { ScriptAnswer } from "./script-request.js"

/** The script as it was when a model began to work on it. */
export interface ScriptBaseline {
  readonly kind: "script"
  /** Undefined while the project has none. */
  readonly text: string | undefined
  readonly expected: ExpectedFileState
  /** Whether it is the script that `setupScript` of an image's inputs names, also when only its mode changed. */
  readonly isIn: (setupScript: string) => boolean
}

const blocked = (reason: string) => ({ kind: "blocked", reason } as const)

/** Reads the project's script, or says why Flywheel cannot write one. It follows no link, so no file outside the project
 *  is read or changed. */
export async function readScript(projectRoot: string, run: OwnedCommandRunner, signal: AbortSignal): Promise<ScriptBaseline | Extract<ScriptAnswer, { readonly kind: "blocked" }>> {
  const path = join(projectRoot, SETUP_SCRIPT)
  // The state is observed before the bytes are read, so a save between the two leaves a state that no longer holds.
  const observed = observeFileState(path)
  if (observed.kind === "link" || observed.kind === "other") return blocked(`${SETUP_SCRIPT} is not an ordinary file, so Flywheel does not change it. Make it one, then try again.`)
  let bytes: Buffer | undefined
  try {
    bytes = RetainedFileEditAuthority.readDetachedBytes(path, projectRoot)
  } catch (error) {
    if (error instanceof ContainedPathError) return blocked(`The folder of ${SETUP_SCRIPT} is a link or not a folder, so Flywheel does not change it. Make it an ordinary folder, then try again.`)
    throw error
  }
  const { exitCode } = await run(["git", "--no-optional-locks", "-C", projectRoot, "check-ignore", "--quiet", SETUP_SCRIPT], { env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS, signal })
  signal.throwIfAborted()
  // Git answers 0 only for an ignored file that it does not track. An ignored script never reaches a machine.
  if (exitCode === 0) return blocked(`Git ignores ${SETUP_SCRIPT}, so it cannot go to AWS. Take it out of the ignore rules, then try again.`)
  if (observed.kind === "absent" || bytes === undefined) return { kind: "script", text: undefined, expected: { kind: "absent" }, isIn: () => false }
  const content = bytes
  return {
    kind: "script", text: content.toString("utf8"), expected: { ...observed, sha256: createHash("sha256").update(content).digest("hex") },
    // The inputs hold the mode and the id that Git gives to these bytes, in the hash of the project's repository.
    isIn(setupScript) {
      const id = setupScript.slice(setupScript.indexOf(" ") + 1)
      return id === blobId(content, id)
    },
  }
}

/** Puts the script into the project as an uncommitted change, unless somebody saved another one since `baseline`. */
export async function publishScript(projectRoot: string, script: string, baseline: ScriptBaseline, signal: AbortSignal): Promise<ScriptAnswer> {
  const { conflicts, end } = await publishProjectChanges({
    root: projectRoot, signal,
    changes: [{ path: SETUP_SCRIPT, after: Buffer.from(script), expected: baseline.expected, mode: 0o755 }],
    publish: (operation) => publishFileEdits({ executionCwd: projectRoot, signal }, operation),
  })
  if (conflicts.length > 0) return { kind: "kept" }
  switch (end.kind) {
    case "completed": return { kind: "written" }
    case "failed": throw end.error
    case "stopped": throw new Error(describeStop(end.at))
    case "interrupted":
      signal.throwIfAborted()
      throw new Error(`${SETUP_SCRIPT} was not written.`)
  }
}
