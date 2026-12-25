/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { toolGroupView } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { foldCallRows, type CallLine } from "../../../../protocol/client/chat/transcript/tool-run-category.js"
import { StyledText, fg as stFg, type TextChunk } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { Key } from "@solid-primitives/keyed"
import { batch, createMemo, Show } from "solid-js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { BlankVerticalBarBorder, TreeRailBorder } from "../border.js"
import { useHeaderToggle } from "../use-body-toggle.js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"
import { ToolRow } from "./tool-row.js"
import { callLineKey, toolRowBody } from "./tool-row-body.js"
import type { RowProcessControls } from "../stop-affordance.js"
import { toolRunDisclosureKey, type ToolRun } from "../visible-output-blocks.js"
import { FindBlockScope } from "@tui/context/find/find-highlight.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }

interface ToolRunBlockProps {
  block: ToolRun
  tailCanGrow: boolean
  streamingToolText?: StreamingToolTextById
  /** Forwarded to exec rows for lazy historical output hydration. */
  onHydrateBody?: (blockId: string) => void
  processControls?: RowProcessControls
}

type CallRow = ToolRenderEntry | CallLine

function rowIdentity(row: CallRow): string {
  return row.kind === "callLine" ? row.id : row.disclosureId ?? blockIdentity(row)
}

/** The heading stays mounted as the group grows and settles. */
export function ToolRunBlock(props: ToolRunBlockProps) {
  const { theme } = useTheme()
  const disclosure = useBlockDisclosure()
  const key = () => toolRunDisclosureKey(props.block)
  const group = createMemo(() => toolGroupView(props.block.children, props.block.status === "active"))
  const view = createMemo(() => group()({
    closed: props.block.closed,
    tailCanGrow: props.tailCanGrow,
    processStatus: props.processControls?.status(),
    choice: disclosure.disclosure(key()),
  }))
  const visibleMembers = createMemo(() => view().rows)
  const visibleRows = createMemo(() => foldCallRows(visibleMembers()))
  const open = () => view().open
  const keepOpen = () => disclosure.setDisclosure(key(), true)
  const headerToggle = useHeaderToggle(() => props.block.children.length > 0, () => batch(() => {
    const closing = open()
    disclosure.setDisclosure(key(), !closing)
    if (closing) closeCalls(props.block.children)
  }))
  function closeCalls(calls: readonly ToolRenderEntry[]) {
    for (const call of calls) for (const choice of [callLineKey(call), toolRowBody(call, {}).key]) {
      if (disclosure.disclosure(choice)) disclosure.setDisclosure(choice, false)
    }
  }
  const tally = createMemo(() => view().tally)
  const scriptInterrupted = () => props.block.status === "paused" && tally().interrupted === 0
  const headerContent = createMemo(() => {
    const { heading, outcome } = tally()
    if (scriptInterrupted() && !heading) return new StyledText([stFg(theme.error)("Interrupted")])
    const chunks: TextChunk[] = [stFg(view().active ? theme.text : theme.textMuted)(heading)]
    if (outcome) chunks.push(stFg(theme.textMuted)(` ${outcome}`))
    if (scriptInterrupted()) chunks.push(stFg(theme.error)(" Interrupted"))
    chunks.push(stFg(theme.textMuted)(` ${open() ? "▾" : "▸"}`))
    return new StyledText(chunks)
  })

  // Seeded from the shared row width minus the BlockFrame gutter, so rows
  // wrap into their final shape on the mount frame; the element measurement
  // remains the drift-healing authority.
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)

  /** A call opened on its own, by Find, or before a page of older calls joined
   *  its line keeps the line open, whichever member it is. */
  const lineOpen = (line: CallLine) => line.members.some(member =>
    disclosure.disclosure(callLineKey(member)) || disclosure.disclosure(toolRowBody(member, {}).key))

  /** Each call holds the choice, so both parts stay open when a call in the middle fails. */
  const keepLineOpen = (line: CallLine) => {
    for (const member of line.members) disclosure.setDisclosure(callLineKey(member), true)
  }

  /** Rows on one tree rail. The calls of an open line are rows of their own on
   *  an inner rail. */
  function CallRows(list: { rows: readonly CallRow[]; width: number; onToggleOutput: (open: boolean) => void }) {
    return <Key each={list.rows} by={rowIdentity}>
      {(row, index) => {
        const isLast = () => index() === list.rows.length - 1
        const line = () => {
          const current = row()
          return current.kind === "callLine" ? current : undefined
        }
        const tool = (): ToolRenderEntry => {
          const current = row()
          // SAFETY: foldCallRows creates a line only for two or more members.
          return current.kind === "callLine" ? current.members[0]! : current
        }
        const expanded = createMemo(() => {
          const current = line()
          return current !== undefined && lineOpen(current)
        })
        const toggle = (current: CallLine) => batch(() => {
          if (expanded()) closeCalls(current.members)
          else {
            keepOpen()
            if (current.reads) disclosure.setDisclosure(toolRowBody(tool(), {}).key, true)
            else keepLineOpen(current)
          }
        })
        const heading = () => {
          const shared = line()
          return shared && { shared, open: expanded(), toggle: () => toggle(shared) }
        }
        const previousShowsBody = () => {
          const previous = list.rows[index() - 1]
          if (previous === undefined) return false
          if (previous.kind === "callLine") return lineOpen(previous)
          const body = toolRowBody(previous, { streamingToolText: props.streamingToolText })
          return body.inline || (body.expandable && disclosure.disclosure(body.key) === true)
        }
        return (
          <>
            <Show when={previousShowsBody()}>
              <text fg={theme.textMuted} overflow="hidden" wrapMode="none">│</text>
            </Show>
            {/* Find counts the matches of a call in its own row, never in the heading of its line. */}
            <FindBlockScope value={() => line() ? callLineKey(tool()) : rowIdentity(row())}>
              <ToolRow tool={tool()} line={heading()} onToggleOutput={list.onToggleOutput}
                streamingToolText={props.streamingToolText} onHydrateBody={props.onHydrateBody}
                rowControls={props.processControls} availWidth={list.width} awaitsCall={isLast() && props.block.status === "active"}
                interrupted={props.block.status === "paused"} hideStatusIcon padLeft={0}
                connector={isLast() ? "└ " : "├ "} continuationConnector={isLast() ? undefined : "│"} />
            </FindBlockScope>
            <Show when={expanded() ? line() : undefined}>
              {current => <Show when={current().reads} fallback={
                <box border={["left"]} borderColor={theme.textMuted} customBorderChars={isLast() ? BlankVerticalBarBorder : TreeRailBorder} paddingLeft={1}>
                  <CallRows rows={current().members} width={list.width - 2} onToggleOutput={opened => {
                    // Closing the call that held the line open must not close the line around it.
                    keepLineOpen(current())
                    list.onToggleOutput(opened)
                  }} />
                </box>
              }>
                <Key each={current().members} by={rowIdentity}>
                  {member => <FindBlockScope value={() => rowIdentity(member())}>
                    <ToolRow tool={member()} readSection hideStatusIcon padLeft={0}
                      streamingToolText={props.streamingToolText} onHydrateBody={props.onHydrateBody}
                      availWidth={list.width} interrupted={props.block.status === "paused"}
                      connector={isLast() ? "  " : "│ "} continuationConnector={isLast() ? undefined : "│"} />
                  </FindBlockScope>}
                </Key>
              </Show>}
            </Show>
          </>
        )
      }}
    </Key>
  }

  return (
    <BlockFrame active={() => view().active}>
      <box flexDirection="column" ref={measured.ref}>
        <box selectable={false} {...headerToggle.handlers} backgroundColor={headerToggle.background()}>
          <text ref={bindStyledTextContent(headerContent)} overflow="hidden" wrapMode="none" />
        </box>
        <CallRows rows={visibleRows()} width={measured.width()} onToggleOutput={opened => { if (opened) keepOpen() }} />
      </box>
    </BlockFrame>
  )
}
