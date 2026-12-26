import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { shellPathKey, type ShellEnvironment } from "../../../agent-runtime/tools/bash/shell-environment.js"
import { AwsError } from "./aws-error.js"

const CLI_TIMEOUT_MS = 60_000
/** The AWS CLI itself waits about ten minutes for a person in the browser. */
const SIGN_IN_TIMEOUT_MS = 11 * 60_000

export interface AwsCliPorts {
  readonly run: OwnedCommandRunner
  /** The PATH of the person's login shell, read for each call because its probe settles after the service starts. */
  readonly loginShellPath: () => string | undefined
  readonly which?: (program: string, path: string | undefined) => string | null
}

/** The AWS CLI of the project's computer, which owns the person's profiles and sign-ins. Each call rejects with an
 *  `AwsError` of the kind `cli-missing` when the computer has none. */
export interface AwsCli {
  run(args: readonly string[], options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<OwnedCommandResult>
  /** The names of the person's profiles, in the CLI's own order. */
  profiles(): Promise<readonly string[]>
  /** One value of a profile's configuration. */
  setting(name: string, profile: string): Promise<string | undefined>
  /** The profile whose sign-in gives `profile` its credentials, which can be a source profile of it, and the command that
   *  starts that sign-in. */
  signInOf(profile: string): Promise<{ readonly profile: string; readonly command: readonly string[] }>
  /** Opens the browser of this computer and waits for the person. On failure, returns why and the command it ran. */
  signIn(profile: string, signal: AbortSignal): Promise<{ readonly message: string; readonly command: string } | undefined>
}

export function createAwsCli(ports: AwsCliPorts): AwsCli {
  const which = ports.which ?? ((program, path) => Bun.which(program, path === undefined ? {} : { PATH: path }))

  const run: AwsCli["run"] = async (args, { timeoutMs = CLI_TIMEOUT_MS, signal } = {}) => {
    const env: ShellEnvironment = { ...process.env }
    const pathKey = shellPathKey(env, process.platform)
    const path = ports.loginShellPath() ?? env[pathKey]
    env[pathKey] = path
    const program = which("aws", path)
    if (program === null) throw new AwsError({ kind: "cli-missing" })
    return ports.run([program, ...args], { env, timeoutMs, ...(signal === undefined ? {} : { signal }) })
  }

  const setting: AwsCli["setting"] = async (name, profile) => {
    const { exitCode, stdout } = await run(["configure", "get", name, `--profile=${profile}`])
    const value = stdout.trim()
    return exitCode === 0 && value !== "" ? value : undefined
  }

  const signInOf: AwsCli["signInOf"] = async (profile) => {
    let owner = profile
    // A set, because a configuration can name profiles in a circle.
    const passed = new Set([owner])
    for (let source = await setting("source_profile", owner); source !== undefined && !passed.has(source); source = await setting("source_profile", owner)) {
      passed.add(source)
      owner = source
    }
    const login = await setting("login_session", owner) === undefined ? ["sso", "login"] : ["login"]
    return { profile: owner, command: ["aws", ...login, "--profile", owner] }
  }

  return {
    run, setting, signInOf,
    async profiles() {
      const { stdout } = await run(["configure", "list-profiles"])
      return stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "")
    },
    async signIn(profile, signal) {
      const { command } = await signInOf(profile)
      const { exitCode, timedOut } = await run(command.slice(1), { timeoutMs: SIGN_IN_TIMEOUT_MS, signal })
      if (exitCode === 0) return undefined
      // The CLI's own words can hold the address and the code of the sign-in, so they stay out of the answer.
      const message = timedOut ? "The AWS sign-in was not finished in time." : "The AWS CLI did not finish the sign-in."
      return { message, command: command.join(" ") }
    },
  }
}
