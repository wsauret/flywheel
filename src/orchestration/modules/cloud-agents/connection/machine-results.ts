/** A tool result of a cloud machine as this computer reads it. The machine is not trusted: a result can only hold what the
 *  schema of the messages allows, and an image passes the decoder here before a model gets it (ARCH-BOUNDARIES-018). */

import { Redacted } from "effect"
import { resolve } from "node:path"
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js"
import { readImage } from "../../../agent-runtime/tools/read/read.js"
import type { ToolResult } from "../../../agent-runtime/tools/types.js"
import type { WireResult } from "../messages/values.js"
import type { EvidencePaths } from "./evidence-paths.js"
import type { Answered } from "./machine-calls.js"
import type { MachinePaths } from "./machine-paths.js"

export interface MachineResults {
  /** `fileText`: the text is the content of a file, which holds the paths that its author wrote. */
  read(result: WireResult, bytes?: Uint8Array<ArrayBuffer>, fileText?: boolean): ToolResult
  /** The result of the read tool, with each image fitted as a read on this computer fits it. The machine has no decoder. */
  withImages(result: ToolResult, executionCwd: string): Promise<ToolResult>
}

export function createMachineResults({ paths: { toHome, textToHome }, evidence }: { readonly paths: Pick<MachinePaths, "toHome" | "textToHome">; readonly evidence: EvidencePaths }): MachineResults {
  return {
    read({ content, outcome, fullContent, retainedFullContent, executionOutputTail, commandOutput, scriptValue, errorFields, details, data }, bytes, fileText = false) {
      const text = fileText && outcome === "ok" ? (value: string) => value : textToHome
      return {
        outcome,
        content: typeof content === "string" ? text(content) : content.map((part): LlmToolOutputPart => part.type === "text" ? { ...part, text: text(part.text) } : { ...part }),
        ...(fullContent === undefined ? {} : { fullContent: text(fullContent) }),
        ...(retainedFullContent === undefined ? {} : { retainedFullContent: { ...retainedFullContent, path: toHome(retainedFullContent.path) } }),
        ...(executionOutputTail === undefined ? {} : { executionOutputTail: textToHome(executionOutputTail) }),
        ...(commandOutput === undefined ? {} : { commandOutput: { output: textToHome(commandOutput.output), ...(commandOutput.landingReport === undefined ? {} : { landingReport: textToHome(commandOutput.landingReport) }) } }),
        ...(scriptValue === undefined ? {} : { scriptValue }),
        ...(errorFields === undefined ? {} : { errorFields: { ...errorFields, ...(typeof errorFields["path"] === "string" ? { path: toHome(errorFields["path"]) } : {}) } }),
        ...(details === undefined ? {} : { details: evidence.value(details) }),
        ...(data === undefined ? {} : { data: { bytes: bytes ?? new Uint8Array(0), ...(data.headers === undefined ? {} : { headers: Redacted.make(data.headers) }) } }),
      }
    },
    async withImages(result, executionCwd) {
      if (typeof result.content === "string") return result
      const parts = await Promise.all(result.content.map(async (part): Promise<ToolResult> => {
        if (part.type !== "image") return { content: [part], outcome: "ok" }
        const bytes = Buffer.from(part.data, "base64")
        return await readImage(resolve(executionCwd, part.source ?? "image"), executionCwd, async () => ({ size: bytes.byteLength, arrayBuffer: async () => Uint8Array.from(bytes).buffer }))
      }))
      const [only] = parts
      if (only && parts.length === 1) return { ...result, content: only.content, outcome: only.outcome === "ok" ? result.outcome : only.outcome }
      return {
        ...result,
        content: parts.flatMap(({ content }) => typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
        outcome: parts.every(({ outcome }) => outcome === "ok") ? result.outcome : "error",
      }
    },
  }
}

/** The bytes of an answer that a script would hold. */
export const replyBytes = ({ value, bytes }: Answered<WireResult>): number => value.data ? bytes.byteLength : value.scriptValue === undefined ? 0 : Buffer.byteLength(JSON.stringify(value.scriptValue))
