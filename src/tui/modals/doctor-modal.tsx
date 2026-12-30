/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { Key } from "@solid-primitives/keyed"
import { Index, onCleanup, Show } from "solid-js"
import { DOCTOR } from "../../protocol/client/modules/doctor.js"
import { shownOf, type Held } from "../../protocol/runtime/reading.js"
import type { DoctorSection } from "../../protocol/commands/command-catalog-protocol-types.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"
import { Button } from "../components/controls/button.js"
import { ModalFrame } from "../components/modal/modal-frame.js"
import { isReading } from "../components/modal/reading-retry.js"
import { ReadingView } from "../components/modal/reading-view.js"
import type { ModalScrollController } from "../components/modal/scroll/modal-scroll-controller.js"
import { useModalDimensions } from "../components/modal/use-modal-dimensions.js"
import { useTheme } from "../context/theme.js"
import { BOLD } from "../terminal/text-attributes.js"

interface DoctorModalProps {
  readonly report: Held<readonly DoctorSection[]>
  readonly scroll: ModalScrollController
  readonly onRefresh: () => void
  readonly onClose: () => void
}

export function DoctorModal(props: DoctorModalProps) {
  const { theme } = useTheme()
  const { modalWidth, listMaxHeight, termHeight } = useModalDimensions(88, { maxHeight: 28 })
  onCleanup(() => props.scroll.detach())
  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.doctor} width={modalWidth()} maxHeight={termHeight()} onClose={props.onClose} gap={1}>
      <scrollbox ref={(element: ScrollBoxRenderable) => props.scroll.attach(element)} maxHeight={listMaxHeight()}
        contentOptions={{ minHeight: 0 }} viewportOptions={{ paddingRight: 1 }}
        verticalScrollbarOptions={{ trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}>
        <ReadingView of={props.report} what="the health report" retry={{ hotkey: "r", run: props.onRefresh }}>{(sections) => <>
          <Show when={sections().length === 0}><text fg={theme.text}>{DOCTOR.unavailable}</text></Show>
          <Key each={sections()} by="title">{(section, index) => (
            <box flexDirection="column" flexShrink={0} paddingTop={index() === 0 ? 0 : 1}>
              <box flexDirection="row" flexWrap="wrap" columnGap={2} justifyContent="space-between">
                <text fg={theme.text} attributes={BOLD}>{section().title}</text>
                <Show when={section().attention}><text fg={theme.warning}>{DOCTOR.attention}</text></Show>
              </box>
              <Index each={section().findings} fallback={<text fg={theme.text}>{DOCTOR.empty}</text>}>{(line) => (
                <text fg={theme.text} wrapMode="word">{line().replace(/`([^`\n]+)`/g, "$1")}</text>
              )}</Index>
              <Index each={section().details}>{(line) => <text fg={theme.textMuted} wrapMode="word">{line()}</text>}</Index>
            </box>
          )}</Key>
        </>}</ReadingView>
      </scrollbox>
      <box flexDirection="row" columnGap={2} flexShrink={0}>
        <Show when={shownOf(props.report)}><box flexShrink={0}><Button label={DOCTOR.again} hotkey="r" disabled={isReading(props.report)} onPress={props.onRefresh} /></box></Show>
        <text fg={theme.textMuted}>{props.scroll.hasOverflow() && modalWidth() >= 48 ? "↑↓ scroll · esc close" : "esc close"}</text>
      </box>
    </ModalFrame>
  )
}
