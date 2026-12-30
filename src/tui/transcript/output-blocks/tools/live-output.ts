import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import type { StyledText, TextRenderable } from "@opentui/core"
import { bindSelectableStyledTextContent } from "../../../context/find/reactive-text.js"
import { useScrollPreserve } from "../../../context/transcript/scroll-preserve.js"
import { createEffect, createMemo, onCleanup, untrack, type Accessor } from "solid-js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"

/** A sliding tail must not slip under a detached reader. Keep its displayed slice until the result arrives or
 *  the reader follows again. The settled result can start on either side of the tail, so locate the line by
 *  its text rather than by an omitted-line count. */
export function createOutputReading(source: Accessor<string | undefined>) {
  const scroll = useScrollPreserve()
  let text: TextRenderable | undefined
  const live = createMemo<string | undefined>((before) => {
    const next = source()
    return next !== undefined && before !== undefined && text && scroll.readingLine(text) !== undefined ? before : next
  })
  function bind(content: Accessor<StyledText>, result?: Accessor<string>): (element: TextRenderable) => void {
    const attach = bindSelectableStyledTextContent(content)
    return (element) => {
      text = element
      onCleanup(() => { text = undefined })
      attach(element)
      // Keep a reference, not a second copy of every streamed update. Only settlement needs the line map.
      createEffect<StyledText | undefined>((previous) => {
        if (live() !== undefined) return content()
        if (!previous) return undefined
        const at = untrack(() => scroll.readingLine(element))
        if (at === undefined) return undefined
        const before = plain(previous).split("\n")
        const after = (result?.() ?? plain(content())).split("\n")
        const index = replacementLine(before, at, after)
        if (index !== undefined) scroll.moveReadingLine(element, index)
        return undefined
      })
    }
  }
  return { live, bind }
}

const plain = (text: StyledText) => text.chunks.map(chunk => chunk.text).join("")

/** Repeated lines, including blank ones, take their identity from their neighbours. Never guess across a cut. */
function replacementLine(before: string[], at: number, after: string[]): number | undefined {
  let positions = after.flatMap((line, index) => line === before[at] ? [index] : [])
  for (let distance = 1; positions.length > 1 && distance < before.length; distance++) {
    for (const delta of [distance, -distance]) {
      const line = before[at + delta]
      if (line === undefined) continue
      const same = positions.filter(index => after[index + delta] === line)
      if (same.length === 1) return same[0]
      if (same.length > 0) positions = same
    }
  }
  return positions.length === 1 ? positions[0] : undefined
}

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
