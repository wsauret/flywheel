import { createHash } from "node:crypto"
import type { ProviderRequestAuditOmittedTool, ProviderRequestAuditTool } from "../runtime-facts/provider-request-audit-types.js"

// Canonical hashing for the provider-request audit. Computed identically at
// write time and reconstruction time so a folded prompt can be verified
// byte-for-byte against the stored `promptSha256`.

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** The fields of a message that the audit leaves out, by the kind of the message. A user message's queue retirement
 *  keys are neither provider content nor durable conversation data. Its request framing and its runtime-notice label
 *  decide how a route sends it, not what it sends, and the reader labels entries that earlier builds wrote without
 *  them, so an audit that those builds recorded still verifies. The evidence of a notice's file edits is for the
 *  transcript, and the rebuilt history has none. */
const UNSENT_FIELDS: ReadonlyMap<unknown, ReadonlySet<string>> = new Map([
  ["user", new Set(["dispatchIds", "backgroundNotificationIds", "framing", "runtimeNotice"])],
  ["system", new Set(["mutationEvidence"])],
])

function canonicalJson(value: unknown, messageRoot = false): string {
  if (value === null) return "null"
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("unsupported JSON value: non-finite number")
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  if (typeof value !== "object") throw new TypeError(`unsupported JSON value: ${typeof value}`)

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("unsupported JSON value: non-ordinary object")

  const entries = Object.entries(value)
  const unsent = messageRoot && "kind" in value ? UNSENT_FIELDS.get(value.kind) : undefined
  const fields = unsent === undefined ? entries : entries.filter(([key]) => !unsent.has(key))
  return `{${fields
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`
}

function canonicalArray(values: ReadonlyArray<unknown>): string {
  return `[${values.map((value) => canonicalJson(value, true)).join(",")}]`
}

/** Bind the numbering rule to the verified prompt without storing a second history.
 *  Before numbering, the prompt digest itself was the entire audit identity. */
export function numberedPromptHash(digest: string, numbering: "standing" | "ordinary"): string {
  return sha256(`user-messages-v1:${numbering}:${digest}`)
}

export function hashSystemPrompt(systemPrompt: string): string {
  return sha256(systemPrompt)
}

export function hashToolInputFormat(format: unknown): string {
  return sha256(canonicalJson(format))
}

function canonicalTool(tool: ProviderRequestAuditTool): string {
  return `{"name":${canonicalJson(tool.name)},"registrationId":${canonicalJson(tool.registrationId)},"executableId":${canonicalJson(tool.executableId)},"kind":${canonicalJson(tool.kind)},"inputFormatSha256":${canonicalJson(tool.inputFormatSha256)},"description":${canonicalJson(tool.description)},"input_schema":${canonicalJson(tool.input_schema)}}`
}

export function hashToolSurface(
  tools: ReadonlyArray<ProviderRequestAuditTool>,
  omittedTools: ReadonlyArray<ProviderRequestAuditOmittedTool>,
): string {
  const toolsJson = `[${tools.map(canonicalTool).join(",")}]`
  const omittedToolsJson = `[${omittedTools
    .map((tool) => `{"name":${canonicalJson(tool.name)},"reason":${canonicalJson(tool.reason)}}`)
    .join(",")}]`
  return sha256(`{"tools":${toolsJson},"omittedTools":${omittedToolsJson}}`)
}

// The prompt sha binds the three inputs the model actually received: the
// system prompt, the assembled message array, and the tool surface. The
// reconstruction recomputes this from the historical-fold of the tree plus the
// recorded system prompt and tool surface; a mismatch is a hard error.
export function hashAgentPrompt(input: {
  systemPrompt: string
  messages: ReadonlyArray<unknown>
  tools: ReadonlyArray<ProviderRequestAuditTool>
}): string {
  const toolsJson = `[${input.tools.map(canonicalTool).join(",")}]`
  return sha256(
    `{"systemPrompt":${canonicalJson(input.systemPrompt)},"messages":${canonicalArray(input.messages)},"tools":${toolsJson}}`,
  )
}
