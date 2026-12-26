import { Option, Redacted, Schema } from "effect"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { shellPathKey, type ShellEnvironment } from "../../../agent-runtime/tools/bash/shell-environment.js"
import { AwsError } from "./aws-error.js"
import { heldCredentials, type AwsCredentials, type AwsCredentialSource } from "./aws-signature.js"

const CLI_TIMEOUT_MS = 60_000
/** The AWS CLI's own words for a sign-in that a person must repeat, for IAM Identity Center and for `aws login`. */
const SIGN_IN_EXPIRED = /\bSSO\b|reauthenticate|login session/i
const PROFILE_UNKNOWN = /\bprofile\b.*(?:could not be found|does not exist)/i

const decodeExported = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  AccessKeyId: Schema.NonEmptyString,
  SecretAccessKey: Schema.NonEmptyString,
  SessionToken: Schema.optionalKey(Schema.String),
  Expiration: Schema.optionalKey(Schema.String),
})))

export interface AwsCliPorts {
  readonly run: OwnedCommandRunner
  /** The PATH of the person's login shell, read for each call because its probe settles after the service starts. */
  readonly loginShellPath: () => string | undefined
  readonly which?: (program: string, path: string | undefined) => string | null
  readonly now?: () => number
}

/** The credentials of one AWS profile, borrowed from the AWS CLI, which owns the person's sign-in. Only account setup
 *  and removal use them (ARCH-BOUNDARIES-019). */
export function createAwsCliCredentials(ports: AwsCliPorts, profile: string): AwsCredentialSource {
  const which = ports.which ?? ((program, path) => Bun.which(program, path === undefined ? {} : { PATH: path }))

  async function aws(...args: string[]): Promise<OwnedCommandResult> {
    const env: ShellEnvironment = { ...process.env }
    const pathKey = shellPathKey(env, process.platform)
    const path = ports.loginShellPath() ?? env[pathKey]
    env[pathKey] = path
    const program = which("aws", path)
    if (program === null) throw new AwsError({ kind: "cli-missing" })
    return ports.run([program, ...args], { env, timeoutMs: CLI_TIMEOUT_MS })
  }

  async function setting(name: string, of: string): Promise<string | undefined> {
    const { exitCode, stdout } = await aws("configure", "get", name, `--profile=${of}`)
    const value = stdout.trim()
    return exitCode === 0 && value !== "" ? value : undefined
  }

  async function signInExpired(): Promise<AwsError> {
    let owner = profile
    // A set, because a configuration can name profiles in a circle.
    const passed = new Set([owner])
    for (let source = await setting("source_profile", owner); source !== undefined && !passed.has(source); source = await setting("source_profile", owner)) {
      passed.add(source)
      owner = source
    }
    const login = await setting("login_session", owner) === undefined ? ["sso", "login"] : ["login"]
    return new AwsError({ kind: "sign-in-expired", profile, signIn: { profile: owner, command: ["aws", ...login, "--profile", owner] } })
  }

  async function ask(): Promise<AwsCredentials> {
    const { exitCode, stdout, stderr } = await aws("configure", "export-credentials", "--format", "process", `--profile=${profile}`)
    const exported = exitCode === 0 ? Option.getOrUndefined(decodeExported(stdout)) : undefined
    if (exported !== undefined) {
      const expiresAt = exported.Expiration === undefined ? Number.NaN : Date.parse(exported.Expiration)
      return {
        keys: Redacted.make({ accessKeyId: exported.AccessKeyId, secretAccessKey: exported.SecretAccessKey, ...(exported.SessionToken === undefined ? {} : { sessionToken: exported.SessionToken }) }),
        ...(Number.isNaN(expiresAt) ? {} : { expiresAt }),
      }
    }
    // A credential helper of the profile writes its own diagnosis here, so the text only selects the failure.
    if (PROFILE_UNKNOWN.test(stderr)) throw new AwsError({ kind: "profile-unknown", profile })
    if (SIGN_IN_EXPIRED.test(stderr)) throw await signInExpired()
    throw new AwsError({ kind: "credentials-unavailable", profile })
  }

  return {
    ...heldCredentials(ask, ports.now),
    rejection: async (rejected) => rejected.expiresAt === undefined ? new AwsError({ kind: "credentials-unavailable", profile }) : await signInExpired(),
  }
}
