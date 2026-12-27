import type { ToolResult } from "../../../agent-runtime/tools/types.js"
import { asCrossed, headerRows, type WireResult } from "../messages/values.js"

/** A tool result as it crosses, with its data beside it. */
export interface CrossingResult {
  readonly result: WireResult
  readonly bytes?: Uint8Array
}

/** Keep the display, the full text, and the output a script receives under the same credential mask. */
export function maskResult(result: ToolResult, mask: (text: string) => string): ToolResult {
  const { content, fullContent, executionOutputTail, commandOutput } = result
  return {
    ...result,
    content: typeof content === "string" ? mask(content) : content.map(part => part.type === "text" ? { ...part, text: mask(part.text) } : part),
    ...(fullContent === undefined ? {} : { fullContent: mask(fullContent) }),
    ...(executionOutputTail === undefined ? {} : { executionOutputTail: mask(executionOutputTail) }),
    ...(commandOutput === undefined ? {} : { commandOutput: { ...commandOutput, output: mask(commandOutput.output) } }),
  }
}

export function toWireResult(result: ToolResult): CrossingResult {
  const { content, outcome, fullContent, retainedFullContent, executionOutputTail, commandOutput, scriptValue, errorFields, details, data, whenTaken } = result
  return {
    result: {
      content, outcome,
      ...(fullContent === undefined ? {} : { fullContent }),
      ...(retainedFullContent === undefined ? {} : { retainedFullContent }),
      ...(executionOutputTail === undefined ? {} : { executionOutputTail }),
      ...(commandOutput === undefined ? {} : { commandOutput }),
      ...(scriptValue === undefined ? {} : { scriptValue: asCrossed(scriptValue) }),
      ...(errorFields === undefined ? {} : { errorFields }),
      ...(details === undefined ? {} : { details: asCrossed(details) }),
      ...(data === undefined ? {} : { data: data.headers ? { headers: headerRows(data.headers) } : {} }),
      ...(whenTaken === undefined ? {} : { recordsWhenTaken: true as const }),
    },
    ...(data === undefined ? {} : { bytes: data.bytes }),
  }
}
