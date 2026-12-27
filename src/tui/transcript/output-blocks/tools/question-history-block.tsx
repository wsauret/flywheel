/** @jsxImportSource @opentui/solid */

import type { QuestionBlock } from "@infra/substrate/events/output-blocks"
import { StyledText, bold as stBold, fg as stFg } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { bindSelectableStyledTextContent, bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { displayWidth } from "@tui/terminal/text.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useLandingBackground } from "@tui/context/transcript/landing-highlight.js"
import { createMemo, Index, Show } from "solid-js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { BlankVerticalBarBorder, TreeRailBorder } from "../border.js"
import { MarkdownBody } from "../markdown/markdown-body.js"
import { QuestionImagePreview } from "../message-images.js"
import { adaptQuestionHistoryRows, chosenImageChoices } from "./question-history-format.js"

interface QuestionHistoryBlockProps {
  block: QuestionBlock
  /** The session that asked; without it the block shows no images. */
  sessionId?: string
}

// The dock owns the live state; once it resolves the block renders like a
// tool run: a bold "Ask User" heading with each question as its own railed
// row (question title in the tool-name color, answer as the detail).
export function QuestionHistoryBlock(props: QuestionHistoryBlockProps) {
  const { theme } = useTheme()
  const rows = createMemo(() => adaptQuestionHistoryRows(props.block))
  const headerContent = createMemo(() => new StyledText([stBold(stFg(theme.text)("Ask User"))]))

  // Seeded from the shared row width minus the BlockFrame gutter, so rows
  // wrap into their final shape on the mount frame (same as ToolRunBlock).
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)
  const landingBackground = useLandingBackground(() => [props.block.toolUseId])

  return (
    <BlockFrame>
      <box flexDirection="column" ref={measured.ref} backgroundColor={landingBackground()}>
        <box>
          <text
            ref={bindStyledTextContent(headerContent)}
            overflow="hidden"
            wrapMode="none"
          />
        </box>
        <Index each={rows()}>
          {(row, i) => {
            const isLast = () => i === rows().length - 1
            const multiline = () => /[\r\n]/.test(row().name)
            const content = createMemo(() => {
              const { name, detail, answered } = row()
              const inline = !/[\r\n]/.test(detail) && displayWidth(name) + 1 + displayWidth(detail) <= measured.width() - 2
              return new StyledText([
                ...(multiline() ? [] : [stFg(theme.chatCodeType)(name), stFg(theme.text)(inline ? " " : "\n")]),
                stFg(answered ? theme.text : theme.textMuted)(detail),
              ])
            })
            return (
              <>
                <box flexDirection="row">
                  <box width={2} flexShrink={0}>
                    <text fg={theme.textMuted} selectable={false}>{isLast() ? "└" : "├"}</text>
                    <Show when={!isLast()}>
                      <box flexGrow={1} border={["left"]} borderColor={theme.textMuted} customBorderChars={TreeRailBorder} />
                    </Show>
                  </box>
                  <box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={0}>
                    <Show when={multiline()}><MarkdownBody cache={true} textColor={theme.chatCodeType}>{row().name}</MarkdownBody></Show>
                    <text ref={bindSelectableStyledTextContent(content)} wrapMode="word" />
                  </box>
                </box>
                <Show when={props.sessionId}>
                  {(sessionId) => (
                    <Index each={chosenImageChoices(props.block, i)}>
                      {(choice) => (
                        // The rail runs on beside the image to the next question.
                        <box paddingLeft={1} flexShrink={0} border={["left"]} borderColor={theme.textMuted}
                          customBorderChars={isLast() ? BlankVerticalBarBorder : TreeRailBorder}>
                          <QuestionImagePreview
                            address={{ sessionId: sessionId(), toolUseId: props.block.toolUseId, question: i, choiceId: choice().choiceId }}
                            size={choice().image}
                            label={choice().label}
                            width={measured.width() - 2}
                          />
                        </box>
                      )}
                    </Index>
                  )}
                </Show>
              </>
            )
          }}
        </Index>
      </box>
    </BlockFrame>
  )
}