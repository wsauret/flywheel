/**
 * The form of the shell tool that only scripts call, as `fetch()`: one HTTP request. The call answers the script when the
 * headers arrive and lasts until the response body ends (ARCH-TOOLS-087). The request body, every header value and the
 * response bytes cross beside the record (ARCH-TOOLS-085).
 */

import { Redacted, Schema } from "effect"
import { errnoCode } from "../../../infra/platform/files/system-error.js"
import { formatBytes } from "../../../protocol/client/chat/attachments.js"
import type { RuntimeTool, ToolResult } from "../../agent-runtime/tools/types.js"

const FetchInput = Schema.Struct({
  url: Schema.String,
  method: Schema.String,
  /** The names of the headers. */
  headers: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The size of the body, absent for a request without one. */
  body_bytes: Schema.optionalKey(Schema.Number),
  redirect: Schema.optionalKey(Schema.Literals(["follow", "manual", "error"])),
  /** Set when a signal of the script decides how long the request lasts. */
  signal: Schema.optionalKey(Schema.Literal(true)),
})
const decodeInput = Schema.decodeUnknownSync(FetchInput)

/** How long a request without a signal of the script lasts, its body included. */
const TIMEOUT_MS = 30_000
const TIMED_OUT = `The request did not end within ${TIMEOUT_MS / 1000} s. Pass a signal, such as AbortSignal.timeout(ms), to give it more time.`

/** The most bytes of one part. The network can give megabytes at once, which a script that reads in chunks could then not
 *  take beside its other data. */
const MAX_PART_BYTES = 256 * 1024

/** The address that answered, without the user, the password and the fragment that a redirect can put in it. */
function finalUrl(address: string): string {
  const url = new URL(address)
  url.username = ""
  url.password = ""
  url.hash = ""
  return url.href
}

/** Why a request ended before the script had the whole response, as its record says it. */
function cutBy(signal: AbortSignal): Pick<ToolResult, "outcome" | "errorFields"> & { readonly why: string } {
  switch (signal.reason) {
    case "unread": return { outcome: "ok", why: "the script did not read the rest" }
    case "aborted": return { outcome: "interrupted", why: "the script aborted the request" }
    case "too-large": return { outcome: "error", why: "the script held too much data" }
  }
  return signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? { outcome: "error", why: TIMED_OUT, errorFields: { name: "TimeoutError" } }
    : { outcome: "interrupted", why: "the request ended with its script" }
}

const UNKNOWN_CAUSE = "network error"

/** A failure of the network, as the script and the record get it. The platform's own message can quote the address of a
 *  redirect with what `finalUrl` leaves out, so only its code is given. */
const networkFailure = (work: string, code: string | undefined): ToolResult =>
  ({ content: `${work} failed: ${code ?? UNKNOWN_CAUSE}.`, outcome: "error", errorFields: { name: "TypeError", ...(code === undefined ? {} : { code }) } })

export const fetchDefinition: RuntimeTool = {
  name: "fetch",
  action: "shell_exec",
  description: "`fetch(url, { method, headers, body, redirect, signal })` in a script makes an HTTP request: `await` the response, then its `text()`, `json()` or `bytes()`, or read `response.body` in chunks. Without a `signal` it ends after 30 seconds. Use a shell command for a large download.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string" },
      method: { type: "string" },
      headers: { type: "array", items: { type: "string" } },
      body_bytes: { type: "number" },
      redirect: { type: "string", enum: ["follow", "manual", "error"] },
      signal: { type: "boolean", enum: [true] },
    },
    required: ["url", "method"],
    additionalProperties: false,
  },
  isConcurrencySafe: true,
  // The signal of the script, or the default time, ends the request, and so does the end of the script.
  unboundedDuration: true,
  execute: async (input, context) => {
    const { url, method, body_bytes: bodyBytes, redirect, signal: ownSignal } = decodeInput(input)
    const { script, signal: stopped } = context
    const { data, stream } = script ?? {}
    if (!script || !data || !stream) throw new Error("A script's request came without its data.")
    const signal = AbortSignal.any([stream.canceled, ...(stopped ? [stopped] : []), ...(ownSignal ? [] : [AbortSignal.timeout(TIMEOUT_MS)])])
    // The script let go of the request itself, so its end cuts nothing that it still waits for.
    stream.canceled.addEventListener("abort", () => script.outlives([]), { once: true })

    let response: Response
    try {
      response = await fetch(url, {
        method, signal,
        headers: (data.headers ? Redacted.value(data.headers) : []).map(([name, value]): [string, string] => [name, value]),
        ...(bodyBytes === undefined ? {} : { body: data.bytes }),
        ...(redirect ? { redirect } : {}),
        // Bun would end a quiet connection by a limit of its own.
        timeout: false,
      })
    } catch (error) {
      if (!signal.aborted) return networkFailure(`The request to ${url}`, errnoCode(error))
      const { why, ...cut } = cutBy(signal)
      return { ...cut, content: why === TIMED_OUT ? why : `No response arrived: ${why}. The request may have reached the server.` }
    }

    const { status, statusText, redirected } = response
    const address = finalUrl(response.url)
    const reader = response.body?.getReader()
    const head = {
      scriptValue: { status, statusText, url: address, redirected, body: reader !== undefined },
      data: { bytes: new Uint8Array(0), headers: Redacted.make([...response.headers]) },
    }
    const hasher = new Bun.CryptoHasher("sha256")
    let bytes = 0
    /** The record of the call, with what the script read. */
    const recordOf = ({ outcome, why }: { readonly outcome: ToolResult["outcome"]; readonly why?: string }): ToolResult => ({
      outcome,
      content: `Status ${status} from ${address}. Read ${bytes} bytes${why === undefined ? "" : `, not to the end: ${why}`}. SHA-256: ${hasher.digest("hex")}`,
      details: { targetName: `${status}, ${formatBytes(bytes)}${why === undefined ? "" : " read"}` },
    })
    // Without a body the head is the whole answer, so the call ends with it as any other call.
    if (!reader) return { ...recordOf({ outcome: "ok" }), ...head }

    const ended = Promise.withResolvers<ToolResult>()
    const end = (how: Parameters<typeof recordOf>[0]): void => {
      signal.removeEventListener("abort", onCut)
      ended.resolve(recordOf(how))
    }
    const onCut = (): void => end(cutBy(signal))
    /** What the network gave and the script did not read yet. */
    let rest = new Uint8Array(0)
    const next = async (): Promise<ToolResult> => {
      try {
        signal.throwIfAborted()
        while (rest.byteLength === 0) {
          const step = await reader.read()
          if (step.done) {
            end({ outcome: "ok" })
            return { content: "", outcome: "ok" }
          }
          rest = step.value
        }
        const part = rest.subarray(0, MAX_PART_BYTES)
        rest = rest.subarray(part.byteLength)
        hasher.update(part)
        bytes += part.byteLength
        return { content: "", outcome: "ok", data: { bytes: part } }
      } catch (error) {
        if (signal.aborted) {
          const { why, ...cut } = cutBy(signal)
          return { ...cut, content: why }
        }
        const code = errnoCode(error)
        end({ outcome: "error", why: code ?? UNKNOWN_CAUSE })
        return networkFailure(`Reading the response from ${address}`, code)
      }
    }
    stream.open({ content: "", outcome: "ok", ...head }, next)
    if (signal.aborted) onCut()
    else signal.addEventListener("abort", onCut, { once: true })
    return await ended.promise
  },
}
