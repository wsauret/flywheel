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

/** The credentials of one AWS profile, borrowed from the AWS CLI, which owns the person's sign-in. Only account setup
 *  and removal use them (ARCH-BOUNDARIES-019). */
export function createAwsCliCredentials(cli: Pick<AwsCli, "run" | "signInOf">, profile: string, now?: () => number): AwsCredentialSource {
  const signInExpired = async (): Promise<AwsError> => new AwsError({ kind: "sign-in-expired", profile, signIn: await cli.signInOf(profile) })

  async function ask(): Promise<AwsCredentials> {
    const { exitCode, stdout, stderr } = await cli.run(["configure", "export-credentials", "--format", "process", `--profile=${profile}`])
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
    ...heldCredentials(ask, now),
    rejection: async (rejected) => rejected.expiresAt === undefined ? new AwsError({ kind: "credentials-unavailable", profile }) : await signInExpired(),
  }
}
