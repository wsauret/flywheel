/** @jsxImportSource @opentui/solid */

import type { DividerBlock as DividerBlockType, SystemBlock as SystemBlockType } from "@infra/substrate/events/output-blocks"
import { watchRowView } from "../../../protocol/transcript/notice-rows.js"
import { blockIdentity } from "../../../protocol/transcript/block-identity.js"
import { isReturnedInputNotice } from "../../../protocol/transcript/composer-returns.js"
import { StyledText, bold as stBold, fg as stFg, type TextChunk, type TextRenderable } from "@opentui/core"
import { useUnifiedToggle } from "@tui/transcript/output-blocks/use-body-toggle.js"
import { BlankVerticalBarBorder, VerticalBarBorder } from "@tui/transcript/output-blocks/border"
import { BlockFrame } from "./block-frame.js"
import { MutationEvidencePreview } from "./tools/diff-preview.js"
import { useTheme } from "@tui/context/theme"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { allowSelectionStart } from "@tui/terminal/selection.js"
import { type Accessor, createEffect, createMemo, For, Show } from "solid-js"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"

interface SystemBlockProps {
  block: SystemBlockType
  diffColors?: Accessor<DiffColorMode>
}

export function SystemBlock(props: SystemBlockProps) {
  const themeCtx = useTheme()
  const { theme } = themeCtx
  const isError = createMemo(() => props.block.level === "error")
  const isReturnedInput = createMemo(() => isReturnedInputNotice(props.block.id))

  const hasDiff = () => (props.block.mutationEvidence?.applied ?? 0) > 0 || (props.block.mutationEvidence?.omissions ?? 0) > 0
  const disclosure = useBlockDisclosure()
  const key = () => `${blockIdentity(props.block)}#notice-diff`
  const bodyExpanded = () => disclosure.disclosure(key()) ?? false

  // A watch row names its summary or its command on a muted label line and
  // shows the command's own lines below it as body text, never as a person's
  // message. An end row says how the watch ended on its own line, in notice
  // style. A row shows the lines that `watchRowView` selects until it is
  // disclosed. A summarized row's label is one line whose chevron ends it,
  // open or closed: only its summary shortens to fit (PI-AGENT-159).
  const watch = createMemo(() => {
    const row = props.block.watch
    return row ? watchRowView({ watch: row, message: props.block.message }, bodyExpanded()) : undefined
  })
  const summaryHead = createMemo(() => watch()?.labelDiscloses === true ? watch() : undefined)
  const chevron = createMemo(() => hasDiff() || watch()?.expandable === true ? (bodyExpanded() ? "▾" : "▸") : null)

  const toggleDiff = (): void => { disclosure.setDisclosure(key(), !bodyExpanded()) }
  const toggle = useUnifiedToggle(() => chevron() !== null, toggleDiff, () => hasDiff() && bodyExpanded())

  // Returned person input and watch output are literal text, not the notice
  // author's code spans.
  const isLiteral = () => isReturnedInput() || watch() !== undefined
  /** Each line with whether it is muted: a watch row's label, how it ended,
   *  and its count of hidden lines are; its command's lines are not. */
  const messageLines = createMemo((): readonly { readonly text: string; readonly muted: boolean }[] => {
    const view = watch()
    if (view === undefined) return props.block.message.split("\n").map((text) => ({ text, muted: false }))
    return [
      ...(view.labelDiscloses ? [] : [{ text: view.label, muted: true }]),
      ...(view.ending === undefined ? [] : [{ text: view.ending, muted: true }]),
      ...view.lines.map((text) => ({ text, muted: false })),
      ...(view.hidden > 0 ? [{ text: `${view.hidden} more lines`, muted: true }] : []),
    ]
  })
  const noticeLineColor = (index: number, hasCode: boolean) => {
    if (isReturnedInput()) return index === 0 ? theme.textMuted : theme.text
    if (hasCode) return theme.secondary
    return isError() ? theme.error : theme.textMuted
  }
  const markerChunks = (marker: string | null): TextChunk[] => marker === null ? []
    : [stFg(theme.text)(" "), toggle.hovered() ? stBold(stFg(theme.primaryBright)(marker)) : stFg(theme.primary)(marker)]
  const styledLine = ({ text: line, muted }: { readonly text: string; readonly muted: boolean }, index: number): StyledText => {
    const hasCode = !isLiteral() && line.includes("`")
    const fg = watch() !== undefined ? (muted ? theme.textMuted : theme.text) : noticeLineColor(index, hasCode)
    const last = summaryHead() === undefined && index === messageLines().length - 1
    return new StyledText([stFg(fg)(hasCode ? line.replace(/`/g, "") : (line || " ")), ...markerChunks(last ? chevron() : null)])
  }
  /** What follows a summarized label on its line, kept whole: its counts and its chevron. */
  const headTail = createMemo(() => {
    const counts = summaryHead()?.counts
    return new StyledText([...(counts === undefined ? [] : [stFg(theme.textMuted)(` · ${counts}`)]), ...markerChunks(chevron())])
  })

  return (
    <BlockFrame>
      <box
        flexDirection="column"
        {...toggle.handlers}
      >
        <box flexDirection="column" selectable={false}>
          <Show when={summaryHead()}>
            {(head) => (
              <box flexDirection="row">
                <text fg={theme.textMuted} wrapMode="none" truncate flexShrink={1}>{head().label}</text>
                <text flexShrink={0} wrapMode="none" ref={(el: TextRenderable) => { createEffect(() => { el.content = headTail() }) }} />
              </box>
            )}
          </Show>
          <For each={messageLines()}>
            {(line, index) => (
              <text
                ref={(el: TextRenderable) => {
                  el.content = styledLine(line, index())
                  createEffect(() => { el.content = styledLine(line, index()) })
                }}
              />
            )}
          </For>
        </box>
        {hasDiff() && bodyExpanded() ? (
          <box
            ref={toggle.body}
            flexDirection="column"
            border={["left"]}
            borderColor={theme.primary}
            customBorderChars={toggle.hovered() ? VerticalBarBorder : BlankVerticalBarBorder}
            paddingTop={1}
            paddingBottom={1}
            paddingLeft={1}
            paddingRight={1}
          >
            {props.block.mutationEvidence !== undefined ? <MutationEvidencePreview
              ownerId={blockIdentity(props.block)}
              evidence={props.block.mutationEvidence}
              expanded
              diffColors={props.diffColors}
            /> : null}
          </box>
        ) : null}
      </box>
    </BlockFrame>
  )
}

interface DividerBlockProps {
  block: DividerBlockType
}

const SHOW_IMPLICIT_DIVIDERS = false

/** BlockRenderer supplies the ordinary selectable gap even without a divider. */
export function Divider() {
  return <Show when={SHOW_IMPLICIT_DIVIDERS}>
    <box height={1} width="100%" ref={allowSelectionStart} />
    <DividerBlock block={{ kind: "divider", id: "boundary-before", label: "", timestamp: 0 }} />
  </Show>
}

export function DividerBlock(props: DividerBlockProps) {
  const themeCtx = useTheme()
  const boundaryContent = createMemo(() => {
    const chunks: TextChunk[] = []
    if (props.block.label) {
      chunks.push(stBold(stFg(themeCtx.theme.accent)(props.block.label)), stFg(themeCtx.theme.borderSubtle)(` ${"\u2500".repeat(200)}`))
    } else {
      chunks.push(stFg(themeCtx.theme.borderSubtle)("\u2500".repeat(200)))
    }
    return new StyledText(chunks)
  })
  return (
    <box marginTop={0} marginBottom={0}>
      <text
        ref={(el: TextRenderable) => {
          createEffect(() => { el.content = boundaryContent() })
        }}
        overflow="hidden"
        wrapMode="none"
      />
    </box>
  )
}
