import { Option, Redacted, Schema } from "effect"
import type { AwsCli } from "./aws-cli.js"
import { AwsError } from "./aws-error.js"
import { heldCredentials, type AwsCredentials, type AwsCredentialSource } from "./aws-signature.js"

/** The AWS CLI's own words for a sign-in that a person must repeat, for IAM Identity Center and for `aws login`. */
const SIGN_IN_EXPIRED = /\bSSO\b|reauthenticate|login session/i
const PROFILE_UNKNOWN = /\bprofile\b.*(?:could not be found|does not exist)/i

const decodeExported = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  AccessKeyId: Schema.NonEmptyString,
  SecretAccessKey: Schema.NonEmptyString,
  SessionToken: Schema.optionalKey(Schema.String),
  Expiration: Schema.optionalKey(Schema.String),
})))

/** One export from a named profile. Never opens a browser or asks the CLI to run a model-supplied command. */
export async function exportProfile(cli: Pick<AwsCli, "run">, profile: string, signal?: AbortSignal): Promise<AwsCredentials | "unknown" | "expired" | "unavailable"> {
  const result = await cli.run(["configure", "export-credentials", "--format", "process", `--profile=${profile}`], signal ? { signal } : {})
  const exported = result.exitCode === 0 && !result.timedOut && !result.stdoutTruncated ? Option.getOrUndefined(decodeExported(result.stdout)) : undefined
  if (!exported) {
    // A credential helper of the profile writes its own diagnosis here, so the text only selects the failure.
    if (PROFILE_UNKNOWN.test(result.stderr)) return "unknown"
    if (SIGN_IN_EXPIRED.test(result.stderr)) return "expired"
    return "unavailable"
  }
  const expiresAt = exported.Expiration === undefined ? Number.NaN : Date.parse(exported.Expiration)
  return {
    keys: Redacted.make({ accessKeyId: exported.AccessKeyId, secretAccessKey: exported.SecretAccessKey, ...(exported.SessionToken === undefined ? {} : { sessionToken: exported.SessionToken }) }),
    ...(Number.isNaN(expiresAt) ? {} : { expiresAt }),
  }
}

/** The cached credentials used by account setup and removal (ARCH-BOUNDARIES-019). */
export function createAwsCliCredentials(cli: Pick<AwsCli, "run" | "signInOf">, profile: string, now?: () => number): AwsCredentialSource {
  const signInExpired = async (): Promise<AwsError> => new AwsError({ kind: "sign-in-expired", profile, signIn: await cli.signInOf(profile) })

  async function ask(): Promise<AwsCredentials> {
    const result = await exportProfile(cli, profile)
    if (typeof result !== "string") return result
    if (result === "unknown") throw new AwsError({ kind: "profile-unknown", profile })
    if (result === "expired") throw await signInExpired()
    throw new AwsError({ kind: "credentials-unavailable", profile })
  }

  return {
    ...heldCredentials(ask, now),
    rejection: async (rejected) => rejected.expiresAt === undefined ? new AwsError({ kind: "credentials-unavailable", profile }) : await signInExpired(),
  }
}
