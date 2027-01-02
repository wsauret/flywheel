import { stat } from "node:fs/promises"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../infra/owned-command.js"

/** Why Git gave no answer. `detail` holds Git's own words for the person. They can hold a path, so they never go in a
 *  log. */
export type GitRefusal =
  | { readonly kind: "not-a-repository" }
  | { readonly kind: "revision-gone"; readonly revision: string }
  | { readonly kind: "failed"; readonly detail: string }

/** Carries a refusal from the command that met it to the read that answers it. */
export class GitRefused extends Error {
  constructor(readonly refusal: GitRefusal) {
    super(refusal.kind)
    this.name = "GitRefused"
  }
}

interface GitOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly bytes: Uint8Array
  /** The output passed the limit, and `stdout` is its first part. */
  readonly cut: boolean
}

const GIT_TIMEOUT_MS = 15_000
export const LIST_MAX_BYTES = 8 * 1024 * 1024
const CONFIG_MAX_BYTES = 64 * 1024

/** No lock that the agent's own Git would wait for, no question to a person, and no program that the configuration of
 *  the repository names. A Git that is too old for GIT_NO_LAZY_FETCH still starts the fetch of a missing object, and the
 *  protocol list, which names no real one, then stops it before it reaches the remote's program. */
const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  LC_ALL: "C",
}

const HARDENED = [
  "--no-optional-locks",
  "--literal-pathspecs",
  "-c", "core.fsmonitor=false",
  // A diff writes the index, with its lock and its hook, also when optional locks are off.
  "-c", "diff.autoRefreshIndex=false",
  "-c", "core.quotepath=off",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicprefix=false",
  "-c", "color.ui=false",
]

/** The Git commands of one read in the folder `cwd`, whose configuration is untrusted: opening a review runs no program
 *  that the repository chooses. An abort of `signal` ends the running commands and rejects with its reason. */
export class Git {
  #overrides: Promise<{ checkout: string[]; filters: string[] }> | undefined

  constructor(
    readonly cwd: string,
    private readonly command: OwnedCommandRunner,
    readonly signal: AbortSignal,
    private readonly isolated?: { readonly [name: string]: string },
  ) {}

  /** Runs Git and keeps at most `maxBytes` of its output. `answers` are the exit codes that hold an answer. Every other
   *  end is a `GitRefused`. */
  async run(args: readonly string[], maxBytes: number, answers: readonly number[] = [0], stdin?: string | Uint8Array): Promise<GitOutput> {
    this.signal.throwIfAborted()
    if (this.isolated) return this.#capture(args, maxBytes, answers, this.isolated, stdin)
    this.#overrides ??= this.#configurationOverrides()
    const { checkout, filters } = await this.#overrides
    return this.#capture([...checkout, ...filters, ...args], maxBytes, answers, { GIT_CONFIG_NOSYSTEM: "1" }, stdin)
  }

  /** Only the checkout's built-in conversion and mode rules may cross to the private index. */
  async checkoutRules(): Promise<readonly string[]> {
    this.#overrides ??= this.#configurationOverrides()
    return (await this.#overrides).checkout
  }

  /** Turns off every filter that the configuration names, because status and diff run a clean filter on a changed file.
   *  Keep the checkout rules: Git for Windows installs `core.autocrlf` in its system configuration, and
   *  without it each line of an edited file with Windows line endings reads as changed. */
  async #configurationOverrides() {
    const { stdout, cut } = await this.#capture(["config", "-z", "--get-regexp", "^(filter\\.|core\\.(autocrlf|filemode|symlinks)$)"], CONFIG_MAX_BYTES, [0, 1])
    // A filter that this read did not see would run.
    if (cut) throw failed("the repository configures too many filters")
    const drivers = new Set<string>()
    const rules = new Map<string, string>()
    for (const entry of stdout.split("\0")) {
      const [key = "", value = "true"] = entry.split("\n")
      // A filter can have any name, also an empty one. A key with a single dot names no filter.
      const [start, end] = [key.indexOf("."), key.lastIndexOf(".")]
      if (key.startsWith("core.")) rules.set(key, value)
      else if (start < end) drivers.add(key.slice(start + 1, end))
    }
    return {
      checkout: [...rules].flatMap(([key, value]) => ["-c", `${key}=${value}`]),
      filters: [...drivers].flatMap((driver) => {
        // `-c` ends the name at its first equals sign, and a name that is not UTF-8 cannot be written back, so neither
        // of these filters can be turned off.
        if (driver.includes("=") || driver.includes("�")) throw failed(`the repository configures a filter with an unsupported name: ${driver}`)
        return ["-c", `filter.${driver}.clean=`, "-c", `filter.${driver}.smudge=`, "-c", `filter.${driver}.process=`, "-c", `filter.${driver}.required=false`]
      }),
    }
  }

  async #capture(args: readonly string[], maxOutputBytes: number, answers: readonly number[], env: { readonly [name: string]: string } = {}, stdin?: string | Uint8Array): Promise<GitOutput> {
    const result = await this.#launch(["git", ...HARDENED, ...args], maxOutputBytes, env, stdin)
    this.signal.throwIfAborted()
    // The kept part is an answer, whatever ended the command after it.
    if (result.stdoutTruncated) return { exitCode: 0, stdout: result.stdout, bytes: result.stdoutBytes, cut: true }
    if (result.timedOut) throw failed("it took too long")
    if (result.exitCode === null || !answers.includes(result.exitCode)) {
      const lines = result.stderr.trim().split("\n")
      // Git can print warnings before the reason.
      const words = lines.find((line) => line.startsWith("fatal: ")) ?? lines[0] ?? ""
      if (words.startsWith("fatal: not a git repository")) throw new GitRefused({ kind: "not-a-repository" })
      throw failed(words === "" ? `exit code ${result.exitCode ?? "none"}` : words)
    }
    return { exitCode: result.exitCode, stdout: result.stdout, bytes: result.stdoutBytes, cut: false }
  }

  async #launch(command: readonly string[], maxOutputBytes: number, env: { readonly [name: string]: string }, stdin?: string | Uint8Array): Promise<OwnedCommandResult> {
    try {
      return await this.command(command, {
        cwd: this.cwd, signal: this.signal, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes,
        ...(typeof stdin === "string" ? { stdin } : { stdinBytes: stdin }),
        env: { ...inheritedEnvironment(this.isolated !== undefined), ...GIT_ENV, ...env },
      })
    } catch (error) {
      this.signal.throwIfAborted()
      // A worktree that was removed after it was found.
      if (!await isDirectory(this.cwd)) throw new GitRefused({ kind: "not-a-repository" })
      throw failed(errorMessage(error))
    }
  }
}

/** The whole output of a plumbing command. Never assemble a tree or a checkpoint from a partial answer. */
export async function output(git: Git, args: readonly string[], stdin?: string | Uint8Array, maxBytes = LIST_MAX_BYTES): Promise<string> {
  const result = await git.run(args, maxBytes, [0], stdin)
  if (result.cut || result.stdout.includes("�")) throw new Error("Cannot read all Git paths.")
  return result.stdout
}

function failed(detail: string): GitRefused {
  return new GitRefused({ kind: "failed", detail })
}

/** Variables such as GIT_DIR name another repository. Those that hold configuration stay, because the filters that they
 *  add are found with the others. */
function inheritedEnvironment(isolated: boolean): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name) || (!isolated && /^GIT_CONFIG_/i.test(name))))
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((found) => found.isDirectory(), () => false)
}
