import { createHash, createHmac, createSign } from "node:crypto"
import { Redacted } from "effect"
import type { AwsError } from "./aws-error.js"

/** One set of short-lived keys. The keys stay redacted until a request is signed. */
export interface AwsCredentials {
  readonly keys: Redacted.Redacted<{ readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken?: string }>
  /** Unix milliseconds, absent for keys that do not expire. */
  readonly expiresAt?: number
}

/** Where a client gets its credentials. The client knows nothing else about their origin. */
export interface AwsCredentialSource {
  /** Credentials that stay valid for some minutes. It rejects with an `AwsError` when there are none, and never waits
   *  for a person. The client repeats it after a throttled call and a service fault. */
  current(): Promise<AwsCredentials>
  /** Drops `rejected`, which AWS no longer accepts, so that the next `current` gets new ones. */
  discard(rejected: AwsCredentials): void
  /** Why AWS also rejects the new credentials, as the failure that a person can act on. */
  rejection(rejected: AwsCredentials): Promise<AwsError>
}

/** A source that asks again some minutes before the held credentials expire. Callers that ask at the same time share
 *  one question. */
export function heldCredentials(ask: () => Promise<AwsCredentials>, now: () => number = Date.now): Pick<AwsCredentialSource, "current" | "discard"> {
  let held: AwsCredentials | undefined
  let asking: Promise<AwsCredentials> | undefined
  return {
    async current() {
      if (held !== undefined && (held.expiresAt === undefined || held.expiresAt - now() > RENEWAL_MARGIN_MS)) return held
      asking ??= ask().finally(() => { asking = undefined })
      held = await asking
      return held
    },
    discard(rejected) { if (held === rejected) held = undefined },
  }
}
const RENEWAL_MARGIN_MS = 5 * 60_000

interface TextFields { readonly [name: string]: string }

export interface AwsRequest {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"
  readonly host: string
  /** The path as its segments, not encoded. */
  readonly path?: readonly string[]
  readonly query?: TextFields
  /** Header names in lower case. */
  readonly headers?: TextFields
  readonly body?: string
}

interface SigningScope { readonly service: string; readonly region: string }
interface SignedRequest { readonly url: string; readonly headers: TextFields }

/** What proves the sender of a request. */
interface Signer {
  readonly algorithm: string
  /** The public name of the key. */
  readonly keyId: string
  readonly headers: TextFields
  /** Signs `text`, in hex. `scope` is the day, the region, the service, and the closing word. */
  readonly sign: (text: string, scope: readonly string[]) => string
}

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex")
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest()
/** RFC 3986 encoding, which also encodes the characters that encodeURIComponent leaves. */
const encode = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)

/** Signs `request` with AWS Signature Version 4 and returns what to send. */
export function signAwsRequest(request: AwsRequest, credentials: AwsCredentials, scope: SigningScope, now: Date): SignedRequest {
  const { accessKeyId, secretAccessKey, sessionToken } = Redacted.value(credentials.keys)
  return signed(request, {
    algorithm: "AWS4-HMAC-SHA256",
    keyId: accessKeyId,
    headers: sessionToken === undefined ? {} : { "x-amz-security-token": sessionToken },
    sign: (text, parts) => hmac(parts.reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`), text).toString("hex"),
  }, scope, now)
}

/** The certificate and private key with which Flywheel proves who it is to IAM Roles Anywhere. */
export interface CertificateKey {
  /** The certificate, DER in base64. */
  readonly certificate: string
  /** The certificate's serial number, in decimal. */
  readonly serial: string
  /** The private key, PKCS #8 in PEM. */
  readonly privateKey: Redacted.Redacted<string>
}

/** Signs `request` with a certificate, as IAM Roles Anywhere expects it, and returns what to send. */
export function signWithCertificate(request: AwsRequest, key: CertificateKey, scope: SigningScope, now: Date): SignedRequest {
  return signed(request, {
    algorithm: "AWS4-X509-ECDSA-SHA256",
    keyId: key.serial,
    headers: { "x-amz-x509": key.certificate },
    sign: (text) => createSign("SHA256").update(text).sign(Redacted.value(key.privateKey), "hex"),
  }, scope, now)
}

function signed(request: AwsRequest, signer: Signer, { service, region }: SigningScope, now: Date): SignedRequest {
  const { method, host, path = [], query = {}, body = "" } = request
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, "")
  const scope = [time.slice(0, 8), region, service, "aws4_request"]
  const sentPath = `/${path.map(encode).join("/")}`
  // Every service but S3 signs the path encoded a second time.
  const signedPath = service === "s3" ? sentPath : `/${path.map((segment) => encode(encode(segment))).join("/")}`
  const search = Object.entries(query).map(([name, value]) => `${encode(name)}=${encode(value)}`).toSorted().join("&")
  const headers = Object.entries({
    ...request.headers,
    ...signer.headers,
    host,
    "x-amz-date": time,
    ...(service === "s3" ? { "x-amz-content-sha256": sha256(body) } : {}),
  }).toSorted(([left], [right]) => left < right ? -1 : 1)
  const names = headers.map(([name]) => name).join(";")
  const canonical = [method, signedPath, search, ...headers.map(([name, value]) => `${name}:${value.trim()}`), "", names, sha256(body)].join("\n")
  const signature = signer.sign([signer.algorithm, time, scope.join("/"), sha256(canonical)].join("\n"), scope)
  return {
    url: `https://${host}${sentPath}${search === "" ? "" : `?${search}`}`,
    headers: { ...Object.fromEntries(headers), authorization: `${signer.algorithm} Credential=${signer.keyId}/${scope.join("/")}, SignedHeaders=${names}, Signature=${signature}` },
  }
}
