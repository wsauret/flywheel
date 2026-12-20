/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { toolGroupView } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { foldReadRuns, type ReadRun } from "../../../../protocol/client/chat/transcript/tool-run-category.js"
import { StyledText, bold as stBold, fg as stFg, type TextChunk } from "@opentui/core"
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
import { truncateChunks } from "./tool-row-wrap.js"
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

function rowIdentity(row: ToolRenderEntry | ReadRun): string {
  return row.kind === "readRun" ? row.id : row.disclosureId ?? blockIdentity(row)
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
  const visibleMembers = createMemo(() => view().rows)
  const visibleTools = createMemo(() => foldReadRuns(visibleMembers()))
  const open = () => view().open
  const keepOpen = () => disclosure.setDisclosure(key(), true)
  // The first member opens the run on a click. Find or a prepend can leave
  // another member open, and its original disclosure must still reveal it.
  const readsOpen = (run: ReadRun) => run.members.some(member => disclosure.disclosure(toolRowBody(member, {}).key))
  function closeCalls(calls: readonly ToolRenderEntry[]) {
    for (const child of calls) {
      const body = toolRowBody(child, {})
      if (disclosure.disclosure(body.key)) disclosure.setDisclosure(body.key, false)
    }
  }
  const headerToggle = useHeaderToggle(() => props.block.children.length > 0, () => batch(() => {
    const closing = open()
    disclosure.setDisclosure(key(), !closing)
    if (closing) closeCalls(props.block.children)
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
        {/* A single call and its read group share an identity, but must not share a Show lifetime. */}
        <Key each={visibleTools()} by={row => `${row.kind}:${rowIdentity(row)}`}>
          {(child, index) => {
            const isLast = () => index() === visibleTools().length - 1
            const single = () => {
              const row = child()
              return row.kind === "tool" ? row : undefined
            }
            const reads = () => {
              const row = child()
              return row.kind === "readRun" ? row : undefined
            }
            const previousShowsBody = () => {
              const previous = visibleTools()[index() - 1]
              if (previous === undefined) return false
              if (previous.kind === "readRun") return readsOpen(previous)
              const body = toolRowBody(previous, { streamingToolText: props.streamingToolText })
              return body.inline || (body.expandable && disclosure.disclosure(body.key) === true)
            }
            return (
              <>
                <Show when={previousShowsBody()}>
                  <text fg={theme.textMuted} overflow="hidden" wrapMode="none">│</text>
                </Show>
                <Show when={single()}>{tool =>
                  <FindBlockScope value={() => rowIdentity(tool())}>
                    <ToolRow tool={tool()} onOpenOutput={keepOpen}
                      streamingToolText={props.streamingToolText} onHydrateBody={props.onHydrateBody}
                      rowControls={props.processControls} availWidth={measured.width()}
                      interrupted={props.block.status === "paused"} hideStatusIcon padLeft={0}
                      connector={isLast() ? "└ " : "├ "} continuationConnector={isLast() ? undefined : "│"} />
                  </FindBlockScope>}
                </Show>
                <Show when={reads()}>{run => {
                  const expanded = createMemo(() => readsOpen(run()))
                  const toggle = useHeaderToggle(() => true, () => batch(() => {
                    if (expanded()) closeCalls(run().members)
                    else {
                      keepOpen()
                      // SAFETY: foldReadRuns creates a run only for two or more members.
                      disclosure.setDisclosure(toolRowBody(run().members[0]!, {}).key, true)
                    }
                  }))
                  const line = createMemo(() => {
                    const live = run().status === "active"
                    const lit = toggle.hovered()
                    const branch = live || lit
                      ? stBold(stFg(live ? theme.success : theme.primary)(isLast() && !(lit && expanded()) ? "┗ " : "┣ "))
                      : stFg(theme.textMuted)(isLast() ? "└ " : "├ ")
                    const { name, detail } = run().presentation
                    const chevron = expanded() ? "▾" : "▸"
                    const label = [branch, stFg(theme.chatCodeType)(`${name} `), stFg(lit ? theme.textBright : theme.text)(detail)]
                    return new StyledText([
                      ...truncateChunks(label, measured.width() - 2, stFg(theme.textMuted)("…")),
                      stFg(theme.text)(" "), lit ? stBold(stFg(theme.primaryBright)(chevron)) : stFg(theme.primary)(chevron),
                    ])
                  })
                  return <>
                    <box {...toggle.handlers}><text ref={bindStyledTextContent(line)} wrapMode="none" /></box>
                    <Show when={expanded()}>
                      <Key each={run().members} by={member => rowIdentity(member)}>
                        {member => <FindBlockScope value={() => rowIdentity(member())}>
                          <ToolRow tool={member()} readSection hideStatusIcon padLeft={0}
                            streamingToolText={props.streamingToolText} onHydrateBody={props.onHydrateBody}
                            availWidth={measured.width()} interrupted={props.block.status === "paused"}
                            connector={isLast() ? "  " : "│ "} continuationConnector={isLast() ? undefined : "│"} />
                        </FindBlockScope>}
                      </Key>
                    </Show>
                  </>
                }}</Show>
              </>
            )
          }}
        </Key>
      </box>
    </BlockFrame>
  )
}
