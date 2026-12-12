/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { formatDuration } from "../../../../protocol/client/format.js"
import { presentsAsFileChange } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import { toolActivity, toolProcess } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { toolGroupSummaryParts } from "../../../../protocol/client/chat/transcript/tool-run-category.js"
import { StyledText, bold as stBold, fg as stFg, type TextChunk } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { createMemo, Index, Show } from "solid-js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { useHeaderToggle } from "../use-body-toggle.js"
import { mergeExploreReadRuns, type ToolRenderEntry } from "../tool-entry-helpers.js"
import { ToolRow } from "./tool-row.js"
import { toolRowBody } from "./tool-row-body.js"
import { ToolEntry } from "./tool-entry.js"
import type { RowProcessControls } from "../stop-affordance.js"
import { toolRunDisclosureKey, type ToolRun } from "../visible-output-blocks.js"
import { FindBlockScope } from "@tui/context/find/find-highlight.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"

// A tool run is a display-only fold of consecutive calls that join a run
// (reads, searches, commands, bookkeeping, script calls), synthesized per
// frame by visible-output-blocks. Unlike an agent group it has no lifecycle of
// its own: status derives from its children (active/paused/completed, never
// pending/error) and it carries no link. A click on its header collapses it
// to that one line or opens it again; it starts open (PI-INTERACTION-200). The header is the
// counting heading the web client shows; each row names its tool and owns
// its own expand/contract affordance.
interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }

interface ToolRunBlockProps {
  block: ToolRun
  streamingToolText?: StreamingToolTextById
  /** Forwarded to exec rows for lazy historical output hydration. */
  onHydrateBody?: (blockId: string) => void
  processControls?: RowProcessControls
}

export function ToolRunBlock(props: ToolRunBlockProps) {
  const { theme } = useTheme()
  const disclosure = useBlockDisclosure()
  // A row shows a body when it draws lines below its header line: a diff, a
  // script it carries inline, or output the person disclosed. A detail that
  // only wraps is not a body.
  const showsBody = (row: ToolRenderEntry): boolean => {
    if (presentsAsFileChange(row)) return true
    const body = toolRowBody(row, { streamingToolText: props.streamingToolText })
    return body.inline || (body.expandable && disclosure.disclosure(body.key) === true)
  }
  const visibleTools = createMemo(() => mergeExploreReadRuns(props.block.children))
  const isPaused = () => props.block.status === "paused"
  const isActive = () => {
    if (props.block.status === "active") return true
    const status = props.processControls?.status()
    return props.block.children.some((entry) => toolActivity(entry, toolProcess(status, entry.id)).active)
  }

  // The open state lives in the transcript-scoped store, so a run that
  // virtualization remounts keeps the state the person left it in.
  const open = () => disclosure.disclosure(toolRunDisclosureKey(props.block)) ?? true
  const headerToggle = useHeaderToggle(() => true, () => disclosure.setDisclosure(toolRunDisclosureKey(props.block), !open()))

  // Bold counting heading, then the failed and interrupted counts as the web
  // client shows them. The gutter dot is the only run marker; elapsed time
  // trails when finished as the completeness marker, and the disclosure
  // chevron comes last.
  const headerContent = createMemo(() => {
    const { heading, failed, interrupted } = toolGroupSummaryParts(props.block.children)
    const chunks: TextChunk[] = [stBold(stFg(theme.text)(heading))]
    if (failed > 0 || interrupted > 0) {
      chunks.push(stFg(theme.text)(" ("))
      if (failed > 0) chunks.push(stFg(theme.error)(`${failed} failed`))
      if (failed > 0 && interrupted > 0) chunks.push(stFg(theme.text)(", "))
      if (interrupted > 0) chunks.push(stFg(theme.text)(`${interrupted} interrupted`))
      chunks.push(stFg(theme.text)(")"))
    }
    if (!isActive() && props.block.duration != null) {
      chunks.push(stFg(theme.textSubtle)(` · ${formatDuration(props.block.duration)}`))
    }
    chunks.push(stFg(theme.textMuted)(` ${open() ? "▾" : "▸"}`))
    return new StyledText(chunks)
  })

  // Seeded from the shared row width minus the BlockFrame gutter, so rows
  // wrap into their final shape on the mount frame; the element measurement
  // remains the drift-healing authority.
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)

  return (
    <BlockFrame active={isActive}>
      <box flexDirection="column" ref={measured.ref}>
        <box
          selectable={false}
          {...headerToggle.handlers}
          backgroundColor={headerToggle.background()}
        >
          <text
            ref={bindStyledTextContent(headerContent)}
            overflow="hidden"
            wrapMode="none"
          />
        </box>
        <Show when={open()}>
          <Index each={visibleTools()}>
            {(child, i) => {
              const isLast = () => i === visibleTools().length - 1
              // Rows stay compact. A rail-only spacer line sets a row that shows
              // a body apart from its neighbours; two such rows share one spacer
              // (PI-INTERACTION-201).
              const spacedFromPrevious = () => {
                const previous = visibleTools()[i - 1]
                return previous !== undefined && (showsBody(previous) || showsBody(child()))
              }
              return (
                // A message or a notice shown as a row keeps its native identity, which a find landing names.
                <FindBlockScope value={() => child().disclosureId ?? blockIdentity(child())}>
                  <Show when={spacedFromPrevious()}>
                    <text fg={theme.textMuted} overflow="hidden" wrapMode="none">│</text>
                  </Show>
                  {presentsAsFileChange(child())
                    ? (
                        <ToolEntry
                          block={child()}
                          streamingToolText={props.streamingToolText}
                          interrupted={isPaused()}
                          onHydrateBody={props.onHydrateBody}
                          rowControls={props.processControls}
                          embedded
                        />
                      )
                    : (
                        <ToolRow
                          tool={child()}
                          streamingToolText={props.streamingToolText}
                          onHydrateBody={props.onHydrateBody}
                          rowControls={props.processControls}
                          availWidth={measured.width()}
                          interrupted={isPaused()}
                          hideStatusIcon
                          padLeft={0}
                          connector={isLast() ? "└ " : "├ "}
                          continuationConnector={isLast() ? undefined : "│"}
                        />
                      )}
                </FindBlockScope>
              )
            }}
          </Index>
        </Show>
      </box>
    </BlockFrame>
  )
}
