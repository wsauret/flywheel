import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { createMemo, type Accessor } from "solid-js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }

/** The output a running call streams. A call whose arguments still stream has none yet. */
export function liveExecutionOutput(tool: ToolRenderEntry, streamingToolText: StreamingToolTextById | undefined): string | undefined {
  if (tool.status === "streaming") return undefined
  return streamingToolText?.[tool.id]?.content
}

/** The output that a row draws as live. It is what the call streams, and after the call settles it is the last text
 *  that the transcript store keeps in `content` beside `contentOmittedLines` until the result is read. So the lines on
 *  screen stay as they are until the result replaces them. A row that never showed the call live draws `content` as a
 *  result, and so does a person's command, whose settled block carries its own tail. */
export function createLiveOutput(tool: Accessor<ToolRenderEntry>, streamingToolText: Accessor<StreamingToolTextById | undefined>): Accessor<string | undefined> {
  let shownFor: string | undefined
  return createMemo<string | undefined>(() => {
    const entry = tool()
    const live = liveExecutionOutput(entry, streamingToolText())
    if (live !== undefined) {
      shownFor = entry.id
      return live
    }
    if (shownFor === entry.id && !entry.personShell && (entry.contentOmittedLines ?? 0) > 0 && entry.content !== undefined) return entry.content
    shownFor = undefined
    return undefined
  })
}
