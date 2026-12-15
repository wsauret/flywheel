import { TOOL_PREVIEW_LINE_LIMIT, type UserMessageImage } from "@infra/substrate/events/output-blocks"
import type { FrontendToolEntry } from "../../../protocol/runtime/app-service-types.js"

export type ToolRenderEntry = FrontendToolEntry & {
  /** Native identity when a session message uses a tool disclosure. */
  disclosureId?: string
  /** The images of that session message, once hydrated (`messageDisclosureEntry` counts them in `imageCount`). */
  images?: readonly UserMessageImage[]
  imageCount?: number
}

type ToolContentPreview = {
  content: string
  truncated: boolean
  omitted: number
  totalLines: number
}

// Expanded execution output renders in full up to this bound; beyond it the
// tail wins silently (the head of a multi-thousand-line dump carries no
// signal worth a truncation affordance).
const EXECUTION_OUTPUT_TAIL_LIMIT = 1000
// While output is still streaming, every update slides the tail window and
// re-renders every visible line, so the live render is bounded to roughly a
// viewport instead: only the last screenful is observable mid-stream, and the
// full settled tail renders once on completion.
export const LIVE_EXECUTION_OUTPUT_TAIL_LIMIT = 100

export function tailExecutionOutputLines(content: string | undefined, limit = EXECUTION_OUTPUT_TAIL_LIMIT): string[] {
  // Command output usually ends with a newline. It ends the last line, so it
  // draws no empty line of its own under the output.
  const text = content?.endsWith("\n") ? content.slice(0, -1) : content
  if (!text) return []
  const lines = text.split("\n")
  return lines.length > limit ? lines.slice(-limit) : lines
}


export function getToolContentPreview(
  content: string | undefined,
  lineLimit: number = TOOL_PREVIEW_LINE_LIMIT,
 ): ToolContentPreview {
  if (!content) {
    return { content: "", truncated: false, omitted: 0, totalLines: 0 }
  }

  if (lineLimit < 1) {
    const totalLines = countLines(content)
    return { content: "", truncated: totalLines > 0, omitted: totalLines, totalLines }
  }

  let totalLines = 1
  let previewEnd = content.length
  let truncated = false

  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) !== 10) continue
    if (!truncated && totalLines === lineLimit) {
      previewEnd = i
      truncated = true
    }
    totalLines += 1
  }

  return {
    content: truncated ? content.slice(0, previewEnd) : content,
    truncated,
    omitted: truncated ? totalLines - lineLimit : 0,
    totalLines,
  }
}

function countLines(content: string): number {
  let totalLines = 1
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) totalLines += 1
  }
  return totalLines
}
