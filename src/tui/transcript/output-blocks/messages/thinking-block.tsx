/** @jsxImportSource @opentui/solid */

import { formatElapsed } from "../../../../protocol/client/format.js"
import type { ThinkingBlock as ThinkingBlockType } from "@infra/substrate/events/output-blocks"
import { StyledText, bold as stBold, fg as stFg, italic as stItalic, type TextChunk, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { useBodyToggle, useHeaderToggle } from "@tui/transcript/output-blocks/use-body-toggle.js"
import { useElapsed } from "@tui/components/activity/use-elapsed"
import { bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { createEffect, createMemo, Show } from "solid-js"
import { BlockFrame } from "../block-frame.js"
import { MarkdownBody } from "../markdown/markdown-body.js"

const COLLAPSED_LINES = 3

function lastLines(text: string, maxLines: number): string {
  let idx = text.length
  for (let n = 0; n < maxLines; n++) {
    const next = text.lastIndexOf("\n", idx - 1)
    if (next === -1) return text
    idx = next
  }
  return text.slice(idx + 1)
}

interface ThinkingBlockProps {
  block: ThinkingBlockType
  showContent?: boolean
}

export function ThinkingBlock(props: ThinkingBlockProps) {
  const { theme } = useTheme()

  const streaming = () => props.block.status === "streaming"
  const label = () => streaming() ? "Thinking" : "Thought"
  const liveElapsed = useElapsed(() => streaming() ? props.block.timestamp : undefined)
  const elapsed = createMemo(() => {
    if (streaming()) return liveElapsed()
    return Math.max(0, (props.block.completedAt ?? props.block.timestamp) - props.block.timestamp)
  })
  const collapsedContent = createMemo(() => {
    const chunks: TextChunk[] = [
      stBold(stFg(theme.text)(label())),
    ]
    return new StyledText(chunks)
  })

  const showContent = createMemo(() => props.showContent !== false)
  const disclosure = useBlockDisclosure()
  const key = () => `${blockIdentity(props.block)}#thinking`
  const expanded = () => disclosure.disclosure(key()) ?? false
  const toggle = () => disclosure.setDisclosure(key(), !expanded())

  const trimmed = () => props.block.content.trim()

  const tailLines = createMemo(() => lastLines(trimmed(), COLLAPSED_LINES))
  const isLong = () => tailLines().length < trimmed().length
  const headerToggle = useHeaderToggle(isLong, toggle)
  // Whole-body expand/contract: the collapsed tail expands and the expanded
  // body collapses on click, mirroring the header chevron.
  const bodyToggle = useBodyToggle(isLong, toggle)

  const headerContent = createMemo(() => {
    const chunks: TextChunk[] = [
      stItalic(stFg(theme.textMuted)(label())),
    ]
    if (elapsed() >= 1000) {
      chunks.push(stFg(theme.textMuted)(` ${formatElapsed(elapsed())}`))
    }
    if (isLong()) {
      chunks.push(stFg(theme.textMuted)(expanded() ? " \u25be" : " \u25b8"))
    }
    return new StyledText(chunks)
  })

  return (
    <BlockFrame>
      <Show when={showContent()} fallback={
        <text
          ref={(el: TextRenderable) => {
            createEffect(() => { el.content = collapsedContent() })
          }}
        />
      }>
        <box selectable={false} {...headerToggle.handlers} backgroundColor={headerToggle.background()}>
          <text ref={bindStyledTextContent(headerContent)} />
        </box>
        <box ref={bodyToggle.body} {...bodyToggle.handlers} backgroundColor={bodyToggle.background()}>
          <MarkdownBody dimColor textColor={theme.textMuted} unwrapFences live={props.block.status === "streaming"}>{expanded() ? trimmed() : tailLines()}</MarkdownBody>
        </box>
      </Show>
    </BlockFrame>
  )
}
