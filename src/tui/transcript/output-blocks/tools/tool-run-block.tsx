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
import { createMemo, Show } from "solid-js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { useHeaderToggle } from "../use-body-toggle.js"
import { toolRunRow, type ToolRenderEntry } from "../tool-entry-helpers.js"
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

/** A run keeps its frame and keyed calls while its preview rolls forward and
 *  when a single completed call takes the place of its counting heading. */
export function ToolRunBlock(props: ToolRunBlockProps) {
  const { theme } = useTheme()
  const disclosure = useBlockDisclosure()
  const key = () => toolRunDisclosureKey(props.block)
  const group = createMemo(() => toolGroupView(props.block.children))
  const view = createMemo(() => group()({
    closed: props.block.closed,
    tailCanGrow: !props.block.closed && props.tailCanGrow,
    processStatus: props.processControls?.status(),
    choice: disclosure.disclosure(key()),
  }))
  const single = () => view().mode === "single"
  const rows = createMemo(() => view().rows)
  const visibleTools = createMemo(() => rows().map(toolRunRow))
  const headerToggle = useHeaderToggle(() => !single() && props.block.children.length > 0, () => disclosure.setDisclosure(key(), !view().full))
  const tally = createMemo(() => view().tally)
  const scriptInterrupted = () => props.block.status === "paused" && tally().interrupted === 0
  const headerContent = createMemo(() => {
    const { heading, failed, interrupted } = tally()
    if (scriptInterrupted() && (single() || !heading)) return new StyledText([stFg(theme.error)("Interrupted")])
    const chunks: TextChunk[] = [stFg(view().active ? theme.text : theme.textMuted)(heading)]
    if (failed > 0 || interrupted > 0) {
      chunks.push(stFg(theme.text)(" ("))
      if (failed > 0) chunks.push(stFg(theme.error)(`${failed} failed`))
      if (failed > 0 && interrupted > 0) chunks.push(stFg(theme.text)(", "))
      if (interrupted > 0) chunks.push(stFg(theme.text)(`${interrupted} interrupted`))
      chunks.push(stFg(theme.text)(")"))
    }
    if (scriptInterrupted()) chunks.push(stFg(theme.error)(" Interrupted"))
    chunks.push(stFg(theme.textMuted)(` ${view().full ? "▾" : "▸"}`))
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
        <Show when={!single() || scriptInterrupted()}>
          <box selectable={false} {...headerToggle.handlers} backgroundColor={headerToggle.background()}>
            <text ref={bindStyledTextContent(headerContent)} overflow="hidden" wrapMode="none" />
          </box>
        </Show>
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
                  streamingToolText={props.streamingToolText}
                  onHydrateBody={props.onHydrateBody}
                  rowControls={props.processControls}
                  availWidth={measured.width()}
                  interrupted={props.block.status === "paused"}
                  hideStatusIcon
                  padLeft={0}
                  connector={single() ? undefined : isLast() ? "└ " : "├ "}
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
