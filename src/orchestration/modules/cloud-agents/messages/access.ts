import { Option, Redacted, Schema } from "effect"
import { load, JSON_SCHEMA } from "js-yaml"
import { isRecord } from "../../../../infra/guards/record.js"

const scalar = /^[A-Za-z0-9._~+/@-]+=*$/

/** Returns the sole credential literal for both launch admission and output masking.
 *  Reject ambiguous stores on every launch, including after a rotation at the same path. */
export function isolatedCredential(text: string): Redacted.Redacted<string> | undefined {
  const data = text.trim()
  if (scalar.test(data)) return Redacted.make(data)
  if (/^-----BEGIN ((?:RSA |EC |ENCRYPTED )?PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END \1-----$/.test(data)) return Redacted.make(data)
  if (data.includes("#")) return undefined
  // A single optional INI or TOML section. Another section, array or nested table cannot be a field.
  const body = data.replace(/^\[[\w.-]+\][ \t]*\r?\n/, "")
  const fields = new Map<string, string>()
  if (body.startsWith("{")) {
    // Unlike JSON.parse, this reader rejects duplicate keys rather than hiding the earlier value.
    let record: unknown
    try { record = load(body, { schema: JSON_SCHEMA }) }
    catch { return undefined } // Parser errors can quote credentials.
    if (!isRecord(record)) return undefined
    for (const [name, value] of Object.entries(record)) {
      if (typeof value !== "string" || !scalar.test(value)) return undefined
      fields.set(name, value)
    }
  } else {
    for (const line of body.split(/\r?\n/)) {
      if (!line.trim()) continue
      const match = /^\s*([\w-]+)\s*[:=]\s*(["']?)(\S+?)\2\s*$/.exec(line)
      if (!match?.[1] || !match[3] || !scalar.test(match[3]) || fields.has(match[1])) return undefined
      fields.set(match[1], match[3])
    }
  }
  let secret: string | undefined
  for (const [name, value] of fields) {
    if (/^(?:token|access[_-]?token|api[_-]?key|key|secret|password|client[_-]?secret|private[_-]?key)$/i.test(name)) {
      if (secret) return undefined
      secret = value
    } else if (!/^(?:user(?:name)?|account|client[_-]?id|key[_-]?id|host|region)$/i.test(name)) return undefined
  }
  return secret === undefined ? undefined : Redacted.make(secret)
}

/** Only resolved destinations cross to the machine, never the location of a source on the project computer. */
const Access = Schema.Struct({
  environment: Schema.Record(Schema.String, Schema.String),
  files: Schema.Record(Schema.String, Schema.String),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Access), { onExcessProperty: "error" })

type Secrets = { readonly [name: string]: Redacted.Redacted<string> }
export interface MachineAccess {
  readonly environment: Secrets
  readonly files: Secrets
  readonly sections: readonly Redacted.Redacted<string>[]
}

/** The only serialization of project credentials. The request itself contains no value. */
export function toAccessBytes(access: MachineAccess): Uint8Array {
  const plain = (values: Secrets) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Redacted.value(value)]))
  const files = plain(access.files)
  if (access.sections.length) files[".aws/credentials"] = access.sections.map(section => Redacted.value(section)).join("")
  return Buffer.from(JSON.stringify({ environment: plain(access.environment), files }))
}

/** A malformed or interrupted delivery has no credentials. Decoder errors must not quote their input. */
export function fromAccessBytes(bytes: Uint8Array): Redacted.Redacted<typeof Access.Type> | undefined {
  const access = Option.getOrUndefined(decode(Buffer.from(bytes).toString()))
  return access && Redacted.make(access)
}
