/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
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
import { mergeExploreReadRuns } from "../tool-entry-helpers.js"
import { ToolRow } from "./tool-row.js"
import { toolRowBody } from "./tool-row-body.js"
import { ToolEntry } from "./tool-entry.js"
import type { RowProcessControls } from "../stop-affordance.js"
import { toolRunDisclosureKey, type ToolRun } from "../visible-output-blocks.js"
import { FindBlockScope } from "@tui/context/find/find-highlight.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { isReviewNoticeEntry } from "../../../../protocol/transcript/notice-rows.js"

// A tool run is a display-only fold of consecutive calls that join a run
// (reads, searches, commands, bookkeeping, script calls), synthesized per
// frame by visible-output-blocks. Unlike an agent group it has no lifecycle of
// its own: status derives from its children (active/paused/completed, never
// pending/error) and it carries no link. Its header toggles the run independently
// of each row's own disclosure (PI-INTERACTION-200).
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
  const visibleTools = createMemo(() => mergeExploreReadRuns(props.block.children))
  const isPaused = () => props.block.status === "paused"
  const isActive = createMemo(() => {
    if (props.block.status === "active") return true
    const status = props.processControls?.status()
    return props.block.children.some((entry) => toolActivity(entry, toolProcess(status, entry.id)).active)
  })

  // The open state lives in the transcript-scoped store, so a run that
  // virtualization remounts keeps the state the person left it in.
  const open = createMemo(() => {
    const run = props.block
    const override = disclosure.disclosure(toolRunDisclosureKey(run))
    if (override !== undefined) return override
    if (!run.closed) return true
    // A reply does not undo a manual collapse while a command still runs.
    if (isActive()) return disclosure.disclosure(toolRunDisclosureKey(run, true)) ?? true
    return run.children.some(entry => entry.watchCommand !== undefined
      && disclosure.disclosure(toolRowBody(entry, {}).key) === true)
  })
  const headerToggle = useHeaderToggle(() => true, () => disclosure.setDisclosure(toolRunDisclosureKey(props.block), !open()))

  const headerContent = createMemo(() => {
    const { heading: calls, failed, interrupted } = toolGroupSummaryParts(props.block.children)
    let heading = calls
    if (!heading) {
      // Only watches can start a run without a call. Reviews can join it.
      const updates = props.block.children.filter(child => !isReviewNoticeEntry(child)).length
      heading = updates === 1 ? "1 watch update" : `${updates} watch updates`
    }
    const chunks: TextChunk[] = [stBold(stFg(theme.text)(heading))]
    if (failed > 0 || interrupted > 0) {
      chunks.push(stFg(theme.text)(" ("))
      if (failed > 0) chunks.push(stFg(theme.error)(`${failed} failed`))
      if (failed > 0 && interrupted > 0) chunks.push(stFg(theme.text)(", "))
      if (interrupted > 0) chunks.push(stFg(theme.text)(`${interrupted} interrupted`))
      chunks.push(stFg(theme.text)(")"))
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
              const previousShowsBody = () => {
                const previous = visibleTools()[i - 1]
                if (previous === undefined) return false
                if (presentsAsFileChange(previous)) return true
                const body = toolRowBody(previous, { streamingToolText: props.streamingToolText })
                return body.inline || (body.expandable && disclosure.disclosure(body.key) === true)
              }
              return (
                // A message or a notice shown as a row keeps its native identity, which a find landing names.
                <FindBlockScope value={() => child().disclosureId ?? blockIdentity(child())}>
                  <Show when={previousShowsBody()}>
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
