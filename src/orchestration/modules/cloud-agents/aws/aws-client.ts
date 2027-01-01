import { createHash } from "node:crypto"
import { Option, Redacted, Schema } from "effect"
import { Log } from "../../../../infra/diagnostics/log.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { abortableSleep, awaitWithAbortSignal, mergeAbortSignals } from "../../../../infra/timing/abort.js"
import { computeBackoffMs } from "../../../../infra/timing/backoff.js"
import { AwsError } from "./aws-error.js"
import { signAwsRequest, type AwsCredentials, type AwsCredentialSource, type AwsRequest } from "./aws-signature.js"

const log = Log.create({ service: "cloud-agents" })

const MICROVM_API = "2025-09-09"
const REQUEST_TIMEOUT_MS = 30_000
const MAX_ATTEMPTS = 8
const BACKOFF = { baseMs: 200, maxMs: 5_000, factor: 2 }
const UPLOAD_PART_BYTES = 8 * 1024 * 1024
/** The oldest region, which every account has and none can turn off. IAM signs all its calls as this one. */
const FIRST_REGION = "us-east-1"

/** The form of a region's name. */
export const REGION_NAME = /^[a-z]{2}(?:-[a-z]+)+-\d$/
const THROTTLED = /Throttl|TooManyRequests|RequestLimitExceeded|SlowDown/
const QUOTA = /Quota|LimitExceeded|TooManyBuckets/
const DENIED = /AccessDenied|UnauthorizedOperation|AuthorizationError/
/** AWS no longer accepts the credentials, whatever their expiry says. */
const REJECTED_CREDENTIALS = /ExpiredToken|InvalidClientTokenId|UnrecognizedClient|InvalidToken|InvalidAccessKeyId/

const JsonRefusal = Schema.fromJsonString(Schema.Struct({ __type: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String), Message: Schema.optionalKey(Schema.String) }))
const decodeRefusal = Schema.decodeUnknownOption(JsonRefusal)
/** The JSON that a service answers. A body can be empty, such as that of a deletion. */
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

interface Fields { readonly [name: string]: string }
/** The parameters of an action of CloudWatch Logs. */
interface LogsInput { readonly [name: string]: string | number | boolean }
interface JsonInput { readonly query?: Fields; readonly body?: object }
interface Operation extends AwsRequest {
  readonly service: string
  /** The region that the signature names, when it is not the client's. */
  readonly signingRegion?: string
  /** The IAM action that the call needs, which is also its name in failures and records. */
  readonly permission: string
}

/** Calls AWS with one source of credentials in one region. Each call takes the IAM action that it needs. A throttled or failed
 *  request repeats with bounded backoff, so every request must be safe to repeat. Each failure is an `AwsError`. */
export interface AwsClient {
  readonly region: string
  /** The number of the account that the credentials belong to. Fails with `region-off` when the account does not use the
   *  client's region. */
  account(): Promise<string>
  /** Lambda MicroVMs. */
  lambda<S extends Schema.Top & Schema.Decoder<unknown, never>>(permission: string, method: AwsRequest["method"], path: readonly string[], answer: S, input?: JsonInput): Promise<S["Type"]>
  rolesAnywhere<S extends Schema.Top & Schema.Decoder<unknown, never>>(permission: string, method: AwsRequest["method"], path: readonly string[], answer: S, input?: JsonInput): Promise<S["Type"]>
  logs<S extends Schema.Top & Schema.Decoder<unknown, never>>(action: string, input: LogsInput, answer: S): Promise<S["Type"]>
  /** Answers the XML text, which `xmlValues` reads. */
  iam(action: string, input: Fields): Promise<string>
  /** Answers the XML text. An empty path addresses the account's buckets. */
  s3(permission: string, method: AwsRequest["method"], path: readonly string[], input?: { readonly query?: Fields; readonly body?: string }): Promise<string>
  /** Sends a file in parts, so that its content is never whole in memory. */
  upload(bucket: string, key: string, file: Blob): Promise<void>
  /** An address that gives an object to anyone for `seconds`, or until the credentials expire. */
  address(bucket: string, key: string, seconds: number): Promise<string>
}

/** The part of Bun's S3 client that the transfer of a file uses. */
export type OpenBucket = (options: Bun.S3Options) => { file(key: string): { writer(options: Bun.S3Options): Pick<Bun.NetworkSink, "write" | "flush" | "end">; presign(options: Bun.S3FilePresignOptions): string } }

export interface AwsClientOptions {
  readonly credentials: AwsCredentialSource
  readonly region: string
  /** Ends each wait and request of the client. */
  readonly signal: AbortSignal
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly openBucket?: OpenBucket
}

/** Throws for a region name that cannot be a region, because the name becomes part of the host of each request. */
export function createAwsClient(options: AwsClientOptions): AwsClient {
  const { credentials, region, signal } = options
  if (!REGION_NAME.test(region)) throw new Error(`"${region}" is not the name of an AWS region.`)
  const request = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? abortableSleep
  const openBucket = options.openBucket ?? ((bucket) => new Bun.S3Client(bucket))

  /** Runs one attempt of an operation until it succeeds or cannot. An attempt and the source of the credentials state a
   *  failure as an AwsError. */
  async function repeat<T>(permission: string, attempt: (credentials: AwsCredentials) => Promise<T>): Promise<T> {
    let renewed = false
    for (let failures = 0; ;) {
      signal.throwIfAborted()
      let held: AwsCredentials | undefined
      try {
        held = await credentials.current()
        return await attempt(held)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof RejectedCredentials && held !== undefined) {
          credentials.discard(held)
          if (renewed) throw await credentials.rejection(held)
          renewed = true
          continue
        }
        if (!(error instanceof AwsError) || !["throttled", "unreachable", "service-fault"].includes(error.failure.kind)) throw error
        failures += 1
        if (failures >= MAX_ATTEMPTS) {
          log.warn("aws call failed", { permission, region, kind: error.failure.kind, attempts: failures })
          throw error
        }
        await sleep(computeBackoffMs(failures - 1, BACKOFF), signal)
      }
    }
  }

  const send = (operation: Operation): Promise<string> => repeat(operation.permission, async (held) => {
    const { permission, service, signingRegion = region } = operation
    const { url, headers } = signAwsRequest(operation, held, { service, region: signingRegion }, new Date(now()))
    let response: Response
    let text: string
    try {
      response = await request(url, { method: operation.method, headers, ...(operation.body === undefined ? {} : { body: operation.body }), signal: mergeAbortSignals(signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)) })
      text = await response.text()
    } catch {
      throw new AwsError({ kind: "unreachable", permission, host: new URL(url).host })
    }
    if (response.ok) return text
    throw refusal(permission, response.status, refusalOf(response, text))
  })

  const read = async <S extends Schema.Top & Schema.Decoder<unknown, never>>(operation: Operation, answer: S): Promise<S["Type"]> => {
    const text = await send(operation)
    const decoded = Option.flatMap(decodeJson(text === "" ? "{}" : text), Schema.decodeUnknownOption(answer))
    if (Option.isNone(decoded)) throw new AwsError({ kind: "service-fault", permission: operation.permission, detail: "Flywheel cannot read the answer." })
    return decoded.value
  }

  const json = (service: string, permission: string, method: AwsRequest["method"], path: readonly string[], { query, body }: JsonInput = {}): Operation => ({
    service, host: `${service}.${region}.amazonaws.com`, permission: `${service}:${permission}`, method, path,
    ...(query === undefined ? {} : { query }),
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  })

  const form = (service: string, host: string, signingRegion: string, version: string, action: string, input: Fields): Promise<string> => send({
    service, host, signingRegion, permission: `${service}:${action}`, method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: new URLSearchParams({ Action: action, Version: version, ...input }).toString(),
  })

  const objectOf = ({ keys }: AwsCredentials, bucket: string, key: string) => {
    const { accessKeyId, secretAccessKey, sessionToken } = Redacted.value(keys)
    return openBucket({ accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }), region, bucket, endpoint: `https://s3.${region}.amazonaws.com` }).file(key)
  }

  const s3: AwsClient["s3"] = (permission, method, path, { query, body } = {}) => send({
    service: "s3", host: `s3.${region}.amazonaws.com`, permission: `s3:${permission}`, method, path,
    ...(query === undefined ? {} : { query }),
    ...(body === undefined ? {} : { body, headers: { "x-amz-checksum-sha256": createHash("sha256").update(body).digest("base64") } }),
  })

  async function accountAt(place: string): Promise<string> {
    const [account] = xmlValues(await form("sts", `sts.${place}.amazonaws.com`, place, "2011-06-15", "GetCallerIdentity", {}), "Account")
    if (account === undefined) throw new AwsError({ kind: "service-fault", permission: "sts:GetCallerIdentity", detail: "Flywheel cannot read the answer." })
    return account
  }

  return {
    region,
    async account() {
      try {
        return await accountAt(region)
      } catch (error) {
        // A region that the account has not turned on calls good credentials invalid.
        const rejected = error instanceof AwsError && (error.failure.kind === "sign-in-expired" || error.failure.kind === "credentials-unavailable")
        if (rejected && region !== FIRST_REGION && await accountAt(FIRST_REGION).then(() => true, () => false)) throw new AwsError({ kind: "region-off", region })
        throw error
      }
    },
    lambda: (permission, method, path, answer, input) => read(json("lambda", permission, method, [MICROVM_API, ...path], input), answer),
    rolesAnywhere: (permission, method, path, answer, input) => read(json("rolesanywhere", permission, method, path, input), answer),
    logs: (action, input, answer) => read({
      service: "logs", host: `logs.${region}.amazonaws.com`, permission: `logs:${action}`, method: "POST", body: JSON.stringify(input),
      headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `Logs_20140328.${action}` },
    }, answer),
    iam: (action, input) => form("iam", "iam.amazonaws.com", FIRST_REGION, "2010-05-08", action, input),
    s3,
    address: async (bucket, key, seconds) => objectOf(await credentials.current(), bucket, key).presign({ method: "GET", expiresIn: seconds }),
    async upload(bucket, key, file) {
      // Bun's upload in parts hides why S3 refuses it, so an empty object asks first. The upload replaces it.
      await s3("PutObject", "PUT", [bucket, key], { body: "" })
      await repeat("s3:PutObject", async (held) => {
        const writer = objectOf(held, bucket, key).writer({ partSize: UPLOAD_PART_BYTES })
        // Bun's writer takes no signal, so an abort ends only the wait for it.
        const answered = (sent: number | Promise<number>): Promise<number> => awaitWithAbortSignal(Promise.resolve(sent), signal)
        try {
          for await (const chunk of file.stream()) {
            signal.throwIfAborted()
            writer.write(chunk)
            await answered(writer.flush())
          }
          await answered(writer.end())
        } catch (error) {
          signal.throwIfAborted()
          // The writer is left open, because `end` would store the part that was sent as a whole object, also when it
          // receives an error. The bucket's expiry removes the parts.
          const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "Unknown"
          throw refusal("s3:PutObject", 0, { code, message: error instanceof Error ? error.message : "The upload stopped." })
        }
      })
    },
  }
}

/** The text of each `tag` element in an answer of IAM, STS, or S3, whose elements with text hold no other element. */
export function xmlValues(xml: string, tag: string): readonly string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map(([, text = ""]) =>
    text.replace(/&(quot|apos|lt|gt|amp);/g, (_entity, name: "quot" | "apos" | "lt" | "gt" | "amp") => ({ quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" })[name]))
}

/** One attempt's answer that the credentials are no longer valid. `repeat` turns it into new credentials or a failure. */
class RejectedCredentials extends Error {}

/** The names that Bun's S3 client gives a connection that failed. */
const UNREACHED = /^(?:Connection|DNS|FailedToOpenSocket|Timeout)/

interface Refusal { readonly code: string; readonly message: string }

function refusalOf(response: Response, body: string): Refusal {
  const json = Option.getOrUndefined(decodeRefusal(body))
  const code = response.headers.get("x-amzn-errortype")?.split(":")[0] ?? json?.__type?.split("#").at(-1) ?? xmlValues(body, "Code")[0]
  const message = json?.message ?? json?.Message ?? xmlValues(body, "Message")[0]
  return { code: code ?? "Unknown", message: message ?? `HTTP status ${response.status}` }
}

/** The failure that a refusal means. Only a refusal's own message is quoted, never the rest of its body. A status
 *  of 0 is an upload, whose client gives only a code. */
function refusal(permission: string, status: number, { code, message }: Refusal): Error {
  const detail = redactSecrets(message).slice(0, 500)
  if (REJECTED_CREDENTIALS.test(code)) return new RejectedCredentials(code)
  if (status === 429 || THROTTLED.test(code)) return new AwsError({ kind: "throttled", permission })
  if (DENIED.test(code)) return new AwsError({ kind: "permission-missing", permission: /not authorized to perform: ([\w-]+:\w+)/.exec(message)?.[1] ?? permission })
  if (QUOTA.test(code)) return new AwsError({ kind: "quota-exceeded", permission, detail })
  if (status === 0 && UNREACHED.test(code)) return new AwsError({ kind: "unreachable", permission, host: "Amazon S3" })
  const uploadFault = status === 0 && !/^(?:NoSuch|Invalid)/.test(code)
  if (status >= 500 || uploadFault) return new AwsError({ kind: "service-fault", permission, detail })
  return new AwsError({ kind: "refused", permission, status, code, detail })
}
