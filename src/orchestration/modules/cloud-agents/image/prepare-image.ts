import { normalize } from "node:path"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { createProcessTemporaryDirectory, removeProcessTemporaryDirectory } from "../../../../infra/process/process-temporary-directory.js"
import type { ToolHostBundle } from "../connection/tool-host-bundle.js"
import type { PrepareImage } from "../control/ports.js"
import { cleanEnvironment, firstLine, GIT_TIMEOUT_MS } from "../landing/git-directory.js"
import { createWorkLandings } from "../landing/work-landings.js"
import { isPrivateFile } from "../landing/project-files.js"
import { createImageArchive, imageInputsOf } from "./image-archive.js"
import type { ImageInputs } from "./refresh-rule.js"

/** Reads a project for its machine image. Each reading has a private Git directory of its own in the temporary folder,
 *  which lives until the reading is disposed of, and after a crash until the next reading. So it never meets the one that
 *  the project's executor lands into, which has one owner, and nothing of a project stays on the disk between two builds.
 *  It borrows the project's objects, so it holds only the files that the project has not committed, and an index. */
export function createPrepareImage({ run, bundle, userDataRoot }: { readonly run: OwnedCommandRunner; readonly bundle: () => Promise<ToolHostBundle>; readonly userDataRoot: string }): PrepareImage {
  return async (projectRoot, allowedEnvironmentFiles, signal) => {
    const runs: OwnedCommandRunner = async (command, options) => {
      const result = await run(command, { ...options, signal })
      // A stopped command still answers, and its empty answer would read as one about the project.
      signal.throwIfAborted()
      return result
    }
    const reason = await unsupported(projectRoot, runs)
    if (reason !== undefined) return { kind: "refused", reason }
    const stateRoot = await createProcessTemporaryDirectory("fw-machine-image")
    const dispose = (): Promise<void> => removeProcessTemporaryDirectory(stateRoot)
    try {
      // The capture asks about each untracked environment file, and about no other file.
      const environmentFiles = new Set<string>()
      const landings = createWorkLandings({ stateRoot, run: runs, allowsEnvironmentFile: (path) => {
        environmentFiles.add(path)
        return allowedEnvironmentFiles.includes(path)
      } })
      const capture = await landings.capture(projectRoot, [])
      if (capture.submodules.length > 0) {
        await dispose()
        return { kind: "refused", reason: submoduleRefusal(capture.submodules) }
      }
      const inputs = async (): Promise<ImageInputs> => ({ ...imageInputsOf(capture, await bundle()), privateFiles: await landings.fileIds(projectRoot, capture.commit, isPrivateFile) })
      return {
        kind: "prepared", ...await landings.measure(projectRoot, capture.commit), setupScript: capture.setup.setupScript !== "", environmentFiles: [...environmentFiles].toSorted(),
        inputs,
        async archive() {
          const made = await inputs()
          return { ...await createImageArchive({ landings, capture, bundle: await bundle(), userDataRoot }), inputs: made }
        },
        [Symbol.asyncDispose]: dispose,
      }
    } catch (error) {
      await dispose()
      throw error
    }
  }
}

const submoduleRefusal = (paths: readonly string[]) => `This project has Git submodules (${paths.join(", ")}). A cloud machine has no login with which it could get their content, so cloud agents do not support them.`

/** Check eligibility before a model can change the script, without capturing the project for a build. */
export async function assessmentRefusal(projectRoot: string, run: OwnedCommandRunner, signal: AbortSignal): Promise<string | undefined> {
  const reason = await unsupported(projectRoot, (command, options) => run(command, { ...options, signal }))
  signal.throwIfAborted()
  if (reason) return reason
  const { exitCode, stdout, stderr, stdoutTruncated } = await run(["git", "--no-optional-locks", "-C", projectRoot, "ls-files", "--stage", "-z"], {
    env: cleanEnvironment(true), timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 64 * 1024 * 1024, signal,
  })
  signal.throwIfAborted()
  if (exitCode !== 0) return `Git could not list the project's files: ${firstLine(stderr)}`
  if (stdoutTruncated) return "This project's Git index is too large to check for submodules."
  const submodules = stdout.split("\0").filter(row => row.startsWith("160000 ")).map(row => row.slice(row.indexOf("\t") + 1))
  return submodules.length ? submoduleRefusal(submodules) : undefined
}

/** Why the folder cannot become a machine image, as a sentence for the person, or undefined. */
async function unsupported(projectRoot: string, run: OwnedCommandRunner): Promise<string | undefined> {
  const git = (...args: readonly string[]) => run(["git", "--no-optional-locks", "-C", projectRoot, "rev-parse", ...args], { env: { ...cleanEnvironment(true), LC_ALL: "C" }, timeoutMs: GIT_TIMEOUT_MS })
  const { exitCode, stdout, stderr } = await git("--is-inside-work-tree", "--show-cdup", "--show-toplevel")
  const [inWorkTree, toTop, top] = stdout.split("\n")
  if (stderr.includes("not a git repository")) return "This project is not a Git repository. Cloud agents get its files through Git, so make it one with `git init` and commit its files."
  if (inWorkTree === "false") return "This folder is a Git repository without a work tree. Open a work tree of it as the project."
  if (exitCode !== 0) return `Git could not read this project: ${firstLine(stderr)}`
  if (toTop !== "") return `This project is a folder inside the Git repository ${normalize(top ?? "")}. Open that folder as the project to use cloud agents.`
  if ((await git("--verify", "--quiet", "HEAD^{commit}")).exitCode !== 0) return "This project has no Git commit yet. Commit its files, then set up cloud agents again."
  return undefined
}
