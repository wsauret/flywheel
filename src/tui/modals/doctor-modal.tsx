/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { Key } from "@solid-primitives/keyed"
import { createResource, createRoot, Index, onCleanup, Show } from "solid-js"
import { DOCTOR, readDoctor } from "../../protocol/client/modules/doctor.js"
import { KERNEL_COMMAND_NAMES } from "../../protocol/commands/command-names.js"
import type { RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import { Button } from "../components/controls/button.js"
import type { ModalContext } from "../components/modal-stack.js"
import { ModalFrame } from "../components/modal/modal-frame.js"
import { createModalScrollController } from "../components/modal/scroll/modal-scroll-controller.js"
import { useModalDimensions } from "../components/modal/use-modal-dimensions.js"
import { useTheme } from "../context/theme.js"
import { BOLD } from "../terminal/text-attributes.js"

/** The lines kept for the reason of a failed repeat check. The runtime's
 *  deadline message fits in them down to a 44-column terminal. */
const FAILURE_LINES = 3

/** Each opening owns its query and its scroll position until the person closes it. */
export function openDoctorModal(modal: ModalContext, client: Pick<RuntimeClient, "query">): void {
  createRoot((dispose) => {
    const check = new AbortController()
    onCleanup(() => check.abort())
    const [report, { refetch }] = createResource((_: true, { value }): ReturnType<typeof readDoctor> => readDoctor(client, check.signal, value))
    const sections = () => report.latest?.value
    /** Why the last check that ended failed. It stands until the next check ends. */
    const failure = () => { const error = report.latest?.error; return error && `Could not check: ${error}` }
    const scroll = createModalScrollController()
    const refresh = () => {
      if (report.loading) return
      void refetch()
    }
    const close = () => entry.close()
    const entry = modal.replace(() => {
      const { theme } = useTheme()
      const { modalWidth, listMaxHeight, termHeight } = useModalDimensions(88, { reservedRows: 9 + FAILURE_LINES, maxHeight: 28 })
      onCleanup(scroll.detach)
      return (
        <ModalFrame title={KERNEL_COMMAND_NAMES.doctor} width={modalWidth()} maxHeight={termHeight()} onClose={close} gap={1}>
          <scrollbox ref={(element: ScrollBoxRenderable) => scroll.attach(element)} maxHeight={listMaxHeight()}
            contentOptions={{ minHeight: 0 }} viewportOptions={{ paddingRight: 1 }}
            verticalScrollbarOptions={{ trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}>
            <Show when={sections() === undefined && failure()}>{(message) => <text fg={theme.error} wrapMode="word">{message()}</text>}</Show>
            <Show when={sections()?.length === 0}><text fg={theme.text}>{DOCTOR.unavailable}</text></Show>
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
          </scrollbox>
          <box flexDirection="column">
            <box flexDirection="row" columnGap={2} flexShrink={0}>
              <box flexShrink={0}><Button label={report.loading ? DOCTOR.checking : DOCTOR.again} hotkey="r" disabled={report.loading} onPress={refresh} /></box>
              <text fg={theme.textMuted}>{scroll.hasOverflow() && modalWidth() >= 48 ? "↑↓ scroll · esc close" : "esc close"}</text>
            </box>
            {/* Every report keeps these lines, so a failure moves nothing that the person reads. */}
            <Show when={sections()}><text height={FAILURE_LINES} fg={theme.error} wrapMode="word" overflow="hidden">{failure() ?? ""}</text></Show>
          </box>
        </ModalFrame>
      )
    }, {
      onClose: dispose,
      onKey(event) {
        switch (event.name) {
          case "escape": close(); break
          case "r": refresh(); break
          case "up": scroll.scrollBy(-1); break
          case "down": scroll.scrollBy(1); break
          case "pageup": scroll.pageBy(-1); break
          case "pagedown": scroll.pageBy(1); break
          default: return
        }
        event.preventDefault?.()
      },
    })
  })
}
