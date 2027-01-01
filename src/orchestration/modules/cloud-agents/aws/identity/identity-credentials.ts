import { Option, Redacted, Schema } from "effect"
import { mergeAbortSignals } from "../../../../../infra/timing/abort.js"
import { AwsError } from "../aws-error.js"
import { heldCredentials, signWithCertificate, type AwsCredentials, type AwsCredentialSource } from "../aws-signature.js"
import type { CloudIdentity, CloudPlace } from "./identity-store.js"

export const SESSION_SECONDS = 3_600
const REQUEST_TIMEOUT_MS = 30_000
const PERMISSION = "rolesanywhere:CreateSession"

const decodeSession = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  credentialSet: Schema.Tuple([Schema.Struct({ credentials: Schema.Struct({
    accessKeyId: Schema.NonEmptyString,
    secretAccessKey: Schema.NonEmptyString,
    sessionToken: Schema.NonEmptyString,
    expiration: Schema.String.check(Schema.makeFilter((text) => !Number.isNaN(Date.parse(text)))),
  }) })]),
})))
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Schema.String })))

export interface CloudIdentityOptions {
  readonly place: CloudPlace
  /** Read for each session, so that a repaired setup applies to a running client. */
  readonly identity: () => CloudIdentity | undefined
  readonly signal: AbortSignal
  readonly fetch?: typeof fetch
  readonly now?: () => number
}

/** The credentials for all daily work, which IAM Roles Anywhere gives for one hour in return for a proof of the private
 *  key. No person takes part, so an expired sign-in stops nothing (PI-CLOUD-017). */
export function createCloudIdentityCredentials({ place, identity, signal, ...options }: CloudIdentityOptions): AwsCredentialSource {
  const request = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const fault = (detail: string): AwsError => new AwsError({ kind: "service-fault", permission: PERMISSION, detail })

  async function createSession(): Promise<AwsCredentials> {
    const own = identity()
    if (own === undefined) throw new AwsError({ kind: "identity-missing", ...place })
    const host = `rolesanywhere.${place.region}.amazonaws.com`
    const body = JSON.stringify({ durationSeconds: SESSION_SECONDS, trustAnchorArn: own.trustAnchorArn, profileArn: own.profileArn, roleArn: own.roleArn })
    const { url, headers } = signWithCertificate({ method: "POST", host, path: ["sessions"], headers: { "content-type": "application/json" }, body }, own.key, { service: "rolesanywhere", region: place.region }, new Date(now()))
    let response: Response
    let text: string
    try {
      response = await request(url, { method: "POST", headers, body, signal: mergeAbortSignals(signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)) })
      text = await response.text()
    } catch {
      signal.throwIfAborted()
      throw new AwsError({ kind: "unreachable", permission: PERMISSION, host })
    }
    if (response.status === 429) throw new AwsError({ kind: "throttled", permission: PERMISSION })
    if (response.status >= 500) throw fault(`HTTP status ${response.status}`)
    // AWS states the reason and repeats no part of the request.
    if (!response.ok) throw new AwsError({ kind: "identity-refused", ...place, detail: Option.getOrUndefined(decodeRefusal(text))?.message ?? `HTTP status ${response.status}` })
    const session = Option.getOrUndefined(decodeSession(text))
    if (session === undefined) throw fault("Flywheel cannot read the answer.")
    const { expiration, ...keys } = session.credentialSet[0].credentials
    return { keys: Redacted.make(keys), expiresAt: Date.parse(expiration) }
  }

  return {
    ...heldCredentials(createSession, now),
    rejection: async () => new AwsError({ kind: "identity-refused", ...place, detail: "AWS does not accept the credentials that it gave a moment ago." }),
  }
}
