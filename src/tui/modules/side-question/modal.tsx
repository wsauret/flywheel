/** @jsxImportSource @opentui/solid */
import type { SideQuestionModel } from "./model.js"
import { For, Show } from "solid-js"
import { Button } from "../../components/controls/button.js"
import { ComposerBody } from "../../components/composer/frame/composer-frame.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "../../components/modal/modal-frame.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { useTheme } from "../../context/theme.js"
import { MarkdownBody } from "../../transcript/output-blocks/markdown/markdown-body.js"
import { SIDE_QUESTION_COMMAND_NAME } from "../../../protocol/modules/side-question.js"

const SIDE_QUESTION_CONTROLS = "enter send · shift+enter new line · tab actions · esc close"

/** A bounded answer viewport leaves the follow-up composer and actions visible. */
export function SideQuestionModal(props: { model: SideQuestionModel }) {
  const { theme } = useTheme()
  const { modalWidth, termHeight } = useModalDimensions(88)
  const compact = () => modalWidth() < 60 || termHeight() < 28
  const row = () => props.model.selected()
  const state = () => props.model.request()?.state ?? "done"
  const disabled = () => !!props.model.pending()
  const asks = () => props.model.view()?.current?.state !== "running" && props.model.draft().trim().length > 0 && props.model.draft().trim().length <= props.model.questionLimit
  return <ModalFrame title={SIDE_QUESTION_COMMAND_NAME} width={modalWidth()} height={Math.max(1, termHeight() - 2)} busy={props.model.pending()} onClose={props.model.close} gap={compact() ? 0 : 1}>
    <Show when={props.model.history()}>
      <box flexDirection="row" flexShrink={0} gap={1} flexWrap="wrap">
        <Button label="Previous" focused={props.model.focus() === 1} disabled={!props.model.canBrowse(-1)} onPress={() => props.model.browse(-1)} />
        <text fg={theme.textMuted}>{`${props.model.index() + 1} of ${props.model.rows().length}`}</text>
        <Button label="Next" focused={props.model.focus() === 2} disabled={!props.model.canBrowse(1)} onPress={() => props.model.browse(1)} />
      </box>
    </Show>
    <scrollbox ref={props.model.scroll.attach} minHeight={1} flexGrow={1} flexShrink={1} scrollY scrollX={false}>
      <box flexDirection="column" gap={compact() ? 0 : 1}>
        <Show when={row()} fallback={<text fg={theme.textMuted}>Ask a side question. It uses this session’s context without tools or interruptions. Answers stay temporary unless you keep them.</text>}>{(selected) => <>
          <text fg={theme.primary}>{selected().question}</text>
          <Show when={selected().answer} fallback={<text fg={theme.textMuted}>{state() === "running" ? "Waiting for an answer..." : "No answer."}</text>}>
            <MarkdownBody cache={state() !== "running"}>{selected().answer}</MarkdownBody>
          </Show>
        </>}</Show>
      </box>
    </scrollbox>
    <Show when={props.model.error()}>{(error) => <text flexShrink={0} fg={theme.error}>{error()}</text>}</Show>
    <Show when={props.model.running()}><text flexShrink={0} fg={theme.textMuted}>Answering...</text></Show>
    <Show when={state() === "stopped"}><text flexShrink={0} fg={theme.warning}>Stopped</text></Show>
    <Show when={state() === "error"}><text flexShrink={0} fg={theme.error}>{props.model.request()?.error ?? "The side question failed."}</text></Show>
    <ModalFooter rows={[SIDE_QUESTION_CONTROLS]} align="left" />
    <box flexShrink={0}>
      <ComposerBody theme={theme} width={modalWidth() - MODAL_FRAME_HORIZONTAL_INSET} lines={3} text={props.model.draft()} placeholder="Ask a question or follow up" attach={props.model.attach} onSubmit={() => { if (asks()) void props.model.ask() }} />
    </box>
    <Show when={props.model.draft().trim().length > props.model.questionLimit}><text flexShrink={0} fg={theme.error}>{`Use at most ${props.model.questionLimit} characters.`}</text></Show>
    <box flexDirection="row" flexShrink={0} gap={compact() ? 0 : 1} flexWrap="wrap">
      <Show when={asks()}><Button label="Ask" disabled={disabled()} onPress={() => { void props.model.ask() }} /></Show>
      <For each={props.model.visibleActions()}>{(action) =>
        <Button label={action.label} focused={props.model.focus() === action.id} disabled={action.mutation && disabled()} onPress={() => { void action.press() }} />
      }</For>
    </box>
  </ModalFrame>
}
