/**
 * The form of the read tool that only scripts call, as `Bun.file()`: the exact bytes of a file or of a part of it, or
 * what the file system knows of a path. The bytes cross beside the record (ARCH-TOOLS-085).
 */

import { stat } from "node:fs/promises"
import { Schema } from "effect"
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js"
import { sha256Of } from "../../../../infra/substrate/runtime-facts/content-evidence.js"
import { scriptFileTool } from "../files/script-file-call.js"
import { MAX_CALL_DATA_BYTES, type DispatchedToolContext, type ToolResult } from "../types.js"

const ReadFileInput = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["bytes", "stat", "exists"]),
  slices: Schema.optionalKey(Schema.Array(Schema.Array(Schema.Number))),
})
const decodeInput = Schema.decodeUnknownSync(ReadFileInput)

/** What a script reads of a path without its content. */
export interface FileStat {
  /** The bytes of the file, or of the part that the slices leave. */
  readonly size: number
  readonly mtimeMs: number
  readonly type: "file" | "directory" | "other"
}

/** The part of a file of `size` bytes that is left after each slice in turn cuts the part before it. A slice takes its
 *  indexes as `Blob.slice` does: a negative one counts from the end. */
function sliceRange(size: number, slices: readonly (readonly number[])[]): { readonly start: number; readonly end: number } {
  return slices.reduce(({ start, end }, [from = 0, to = end - start]) => {
    const at = (index: number): number => index < 0 ? Math.max(end + index, start) : Math.min(start + index, end)
    return { start: at(from), end: Math.max(at(from), at(to)) }
  }, { start: 0, end: size })
}

async function statPath(resolved: string, slices: readonly (readonly number[])[]): Promise<FileStat> {
  const info = await stat(resolved)
  const { start, end } = sliceRange(info.size, slices)
  return { size: end - start, mtimeMs: info.mtimeMs, type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other" }
}

async function readBytes(path: string, resolved: string, slices: readonly (readonly number[])[], context: DispatchedToolContext): Promise<ToolResult> {
  const position = await context.projectionReader?.capturePosition() ?? 0
  const info = await stat(resolved)
  // A pipe or a device can block the read or never end.
  if (!info.isFile() && !info.isDirectory()) return { content: `${path} is not a regular file.`, outcome: "error" }
  const { start, end } = sliceRange(info.size, slices)
  if (end - start > MAX_CALL_DATA_BYTES) {
    return { content: `${path} holds ${end - start} bytes, and one read takes at most ${MAX_CALL_DATA_BYTES}. Read it in parts: Bun.file(path).slice(start, end).`, outcome: "error" }
  }
  const refusal = context.script?.reserveReply?.(end - start)
  if (refusal !== undefined) return { content: refusal, outcome: "error" }
  const whole = start === 0 && end === info.size
  const file = Bun.file(resolved)
  const bytes = await (whole ? file : file.slice(start, end)).bytes()
  const sha256 = await sha256Of(bytes)
  // Only the whole file, in the hands of the script, proves a version that a write can replace (ARCH-TOOLS-016).
  const canonicalPath = whole ? await resolveCanonicalMutationPath(resolved) : undefined
  const whenTaken = canonicalPath === undefined ? undefined : () => context.readLedger?.recordRead(canonicalPath, sha256, "full", position)
  return { content: `Read ${whole ? `${bytes.byteLength} bytes` : `bytes ${start} to ${end} of ${info.size}`}. SHA-256: ${sha256}`, outcome: "ok", data: { bytes }, ...(whenTaken ? { whenTaken } : {}) }
}

export const readFileDefinition = scriptFileTool({
  target: "any",
  name: "read",
  action: "file_read",
  description: "`Bun.file(path)` in a script reads exact file content, with no line numbers and no output limit: `await` its `text()`, `json()`, `bytes()`, `arrayBuffer()`, `exists()` or `stat()`. `slice(start, end)` names a part. A missing file rejects with `error.code` \"ENOENT\".",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      kind: { type: "string", enum: ["bytes", "stat", "exists"] },
      slices: { type: "array", items: { type: "array", items: { type: "number" } } },
    },
    required: ["path", "kind"],
    additionalProperties: false,
  },
  isConcurrencySafe: true,
  execute: async (input, context, resolved) => {
    const { path, kind, slices = [] } = decodeInput(input)
    if (kind === "bytes") return await readBytes(path, resolved, slices, context)
    // To ask whether a file exists is no failure when it does not.
    const found = kind === "exists" ? await statPath(resolved, slices).catch(() => null) : await statPath(resolved, slices)
    if (found === null) return { content: "Nothing exists at this path.", outcome: "ok", scriptValue: null }
    return { content: `A ${found.type === "other" ? "special file" : found.type} of ${found.size} bytes.`, outcome: "ok", scriptValue: found }
  },
})
