import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import type { StyledText, TextChunk, TextRenderable } from "@opentui/core"
import { bindSelectableStyledTextContent } from "../../../context/find/reactive-text.js"
import { useScrollPreserve } from "../../../context/transcript/scroll-preserve.js"
import { createEffect, createMemo, onCleanup, untrack, type Accessor } from "solid-js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"

interface OutputLines {
  readonly source: readonly string[]
  /** One chunk list per source line, including the hard breaks inserted for hanging indents. */
  readonly wrapped?: readonly TextChunk[][]
}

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
  function bind(content: Accessor<StyledText>, lines: Accessor<OutputLines>): (element: TextRenderable) => void {
    const attach = bindSelectableStyledTextContent(content)
    return (element) => {
      text = element
      onCleanup(() => { text = undefined })
      attach(element)
      // Keep references to the lines already drawn. Only a visible replacement needs the line map.
      createEffect<OutputLines | undefined>((previous) => {
        const streaming = live() !== undefined
        const next = streaming ? lines() : undefined
        if (previous) {
          const at = untrack(() => scroll.readingLine(element))
          if (at !== undefined) {
            const index = replacementRow(previous, at, next ?? lines())
            if (index !== undefined) scroll.moveReadingLine(element, index)
          }
        }
        return next
      })
    }
  }
  return { live, bind }
}

/** Match output, never the command, rail or indent: all three can change when a run settles. */
function replacementRow(before: OutputLines, at: number, after: OutputLines): number | undefined {
  const height = (lines: OutputLines, index: number) => lines.wrapped?.[index]?.reduce((n, chunk) => n + Number(chunk.text === "\n"), 1) ?? 1
  let row = at
  let line = 0
  while (line < before.source.length) {
    const rows = height(before, line)
    if (row < rows) break
    row -= rows
    line++
  }
  const target = before.source === after.source ? line : replacementLine(before.source, line, after.source)
  if (target === undefined) return undefined
  let start = 0
  for (let i = 0; i < target; i++) start += height(after, i)
  return start + Math.min(row, height(after, target) - 1)
}

/** Repeated lines, including blank ones, take their identity from their neighbours. Never guess across a cut. */
function replacementLine(before: readonly string[], at: number, after: readonly string[]): number | undefined {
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
 *  screen stay as they are until the result replaces them. A row that was closed when the call settled had no lines on
 *  screen, so it draws `content` as a result, and so does a person's command, whose settled block carries its own tail. */
export function createLiveOutput(tool: Accessor<ToolRenderEntry>, streamingToolText: Accessor<StreamingToolTextById | undefined>, open: Accessor<boolean>): Accessor<string | undefined> {
  let shownFor: string | undefined
  return createMemo<string | undefined>(() => {
    const entry = tool()
    const live = liveExecutionOutput(entry, streamingToolText())
    if (live !== undefined) {
      shownFor = open() ? entry.id : undefined
      return live
    }
    if (shownFor === entry.id && open() && !entry.personShell && (entry.contentOmittedLines ?? 0) > 0 && entry.content !== undefined) return entry.content
    shownFor = undefined
    return undefined
  })
}
