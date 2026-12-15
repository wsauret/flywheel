/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { toolGroupView } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { StyledText, fg as stFg, type TextChunk } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { Key } from "@solid-primitives/keyed"
import { batch, createMemo, Show } from "solid-js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { useHeaderToggle } from "../use-body-toggle.js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"
import { ToolRow } from "./tool-row.js"
import { toolRowBody } from "./tool-row-body.js"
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

function rowIdentity(row: ToolRenderEntry): string {
  return row.disclosureId ?? blockIdentity(row)
}

/** The heading stays mounted as the group grows and settles. */
export function ToolRunBlock(props: ToolRunBlockProps) {
  const { theme } = useTheme()
  const disclosure = useBlockDisclosure()
  const key = () => toolRunDisclosureKey(props.block)
  const group = createMemo(() => toolGroupView(props.block.children))
  const view = createMemo(() => group()({
    closed: props.block.closed,
    tailCanGrow: props.tailCanGrow,
    processStatus: props.processControls?.status(),
    choice: disclosure.disclosure(key()),
  }))
  const visibleTools = createMemo(() => view().rows)
  const open = () => view().open
  const headerToggle = useHeaderToggle(() => props.block.children.length > 0, () => batch(() => {
    const closing = open()
    disclosure.setDisclosure(key(), !closing)
    if (!closing) return
    for (const child of props.block.children) {
      const body = toolRowBody(child, {})
      if (disclosure.disclosure(body.key)) disclosure.setDisclosure(body.key, false)
    }
  }))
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

  return (
    <BlockFrame active={() => view().active}>
      <box flexDirection="column" ref={measured.ref}>
        <box selectable={false} {...headerToggle.handlers} backgroundColor={headerToggle.background()}>
          <text ref={bindStyledTextContent(headerContent)} overflow="hidden" wrapMode="none" />
        </box>
        <Key each={visibleTools()} by={rowIdentity}>
          {(child, index) => {
            const isLast = () => index() === visibleTools().length - 1
            const previousShowsBody = () => {
              const previous = visibleTools()[index() - 1]
              if (previous === undefined) return false
              const body = toolRowBody(previous, { streamingToolText: props.streamingToolText })
              return body.inline || (body.expandable && disclosure.disclosure(body.key) === true)
            }
            return (
              <FindBlockScope value={() => rowIdentity(child())}>
                <Show when={previousShowsBody()}>
                  <text fg={theme.textMuted} overflow="hidden" wrapMode="none">│</text>
                </Show>
                <ToolRow
                  tool={child()}
                  onOpenOutput={() => disclosure.setDisclosure(key(), true)}
                  streamingToolText={props.streamingToolText}
                  onHydrateBody={props.onHydrateBody}
                  rowControls={props.processControls}
                  availWidth={measured.width()}
                  interrupted={props.block.status === "paused"}
                  hideStatusIcon
                  padLeft={0}
                  connector={isLast() ? "└ " : "├ "}
                  continuationConnector={isLast() ? undefined : "│"}
                />
              </FindBlockScope>
            )
          }}
        </Key>
      </box>
    </BlockFrame>
  )
}
