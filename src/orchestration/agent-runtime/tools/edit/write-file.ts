/**
 * The form of the write tool that only scripts call, as `Bun.write()` and `Bun.file().delete()`. The content arrives
 * beside the record (ARCH-TOOLS-085) and publishes by the rules of the write tool. Bytes publish exactly.
 */

import { Schema } from "effect"
import { fileFailure, scriptFileTool } from "../files/script-file-call.js"
import { MAX_CALL_DATA_BYTES } from "../types.js"
import type { ScriptPublication } from "./file-edit-tool-adapter.js"
import { publishWholeFile, publishWholeText } from "./write.js"

const WriteFileInput = Schema.Struct({
  path: Schema.String,
  bytes: Schema.optionalKey(Schema.Number),
  /** Set when the bytes are the UTF-8 text of a string. */
  text: Schema.optionalKey(Schema.Literal(true)),
  delete: Schema.optionalKey(Schema.Literal(true)),
})
const decodeInput = Schema.decodeUnknownSync(WriteFileInput)

export const writeFileDefinition = scriptFileTool({
  target: "new-file",
  name: "write",
  action: "file_write",
  description: "`await Bun.write(path, data)` in a script writes a string, bytes or a `Bun.file(...)` and creates missing directories. A string takes the line endings of the file that it replaces; bytes are written as they are. An existing file must be read whole before it is replaced, or removed with `Bun.file(path).delete()`.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, bytes: { type: "number" }, text: { type: "boolean", enum: [true] }, delete: { type: "boolean", enum: [true] } },
    required: ["path"],
    additionalProperties: false,
  },
  isConcurrencySafe: false,
  execute: async (input, context, target) => {
    const { path, text, delete: remove } = decodeInput(input)
    const script = (published: ScriptPublication["published"]): ScriptPublication => ({ published, failed: (error) => fileFailure(error, target, remove ? "unlink" : "open") })
    if (remove) return { ...await publishWholeFile(context, { path, maxBytes: MAX_CALL_DATA_BYTES, after: () => undefined, script: script(() => `Deleted ${path}`) }), scriptValue: null }
    const data = context.script?.data?.bytes
    if (data === undefined) throw new Error("A script's write came without its content.")
    const write = { path, script: script(({ bytes, sha256 }) => `Wrote ${bytes?.byteLength ?? 0} bytes to ${path}. SHA-256: ${sha256.after ?? ""}`) }
    const written = text
      ? await publishWholeText(context, { ...write, content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(data) })
      : await publishWholeFile(context, { ...write, maxBytes: MAX_CALL_DATA_BYTES, after: () => data })
    return { ...written, scriptValue: data.byteLength }
  },
})
