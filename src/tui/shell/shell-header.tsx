/** @jsxImportSource @opentui/solid */
import { createEffect, on, Show } from "solid-js"
import { useTheme } from "@tui/context/theme"
import type { HeaderReadingAction, ModuleRowAction } from "../../protocol/protocol-module.js"
import { createContextPopup } from "../components/chrome/context-popup.js"
import { TabsBar } from "../components/chrome/tabs-bar.js"
import type { HeaderDisplay } from "../hooks/state/create-header-display.js"
import { useShellState } from "../hooks/state/shell-state.js"
import type { ChatModeHook } from "../hooks/use-chat-mode.js"
import { ReadingsBar } from "./readings-bar.js"
import type { ShellPlaces } from "./shell-places.js"

/** The blank column on each side of the header. */
export const HEADER_MARGIN = 1

/** The header: the tabs, and the readings that the person chose for the chat in front. */
export function ShellHeader(props: {
  readonly header: HeaderDisplay
  readonly places: Pick<ShellPlaces, "tabs" | "switchForeground" | "startChat" | "reorderTab">
  readonly chat: Pick<ChatModeHook, "compactConversation">
  /** Runs a command or opens a surface that a reading names. */
  readonly activate: (action: ModuleRowAction) => void
  readonly openLink: (url: string) => void
}) {
  const { signals } = useShellState()
  const { theme } = useTheme()
  const context = createContextPopup({
    copy: () => props.header.contextCopy(),
    compacting: () => signals.compactionStartedAt() !== null,
    onCompact: () => props.chat.compactConversation(),
  })
  createEffect(on(signals.foregroundId, context.close, { defer: true }))
  const act = (action: HeaderReadingAction, left: number): void => {
    switch (action.kind) {
      case "context": context.open(left); return
      case "link": props.openLink(action.url); return
      case "command":
      case "surface": props.activate(action)
    }
  }
  const tabsColumns = () => props.header.layout().tabsColumns
  return (
    <box flexShrink={0} flexDirection="row">
      <box width={HEADER_MARGIN} flexShrink={0} />
      <box width={tabsColumns()} overflow="hidden" flexShrink={1}>
        <TabsBar tabs={props.places.tabs} availableWidth={tabsColumns} theme={theme} onActivate={props.places.switchForeground} onNewTab={() => { void props.places.startChat() }} onReorder={props.places.reorderTab} />
      </box>
      {/* The line stays when no reading fits, because dragging it back is how they return. */}
      <Show when={props.header.layout().line}>
        <ReadingsBar header={props.header} rowStart={HEADER_MARGIN} onAct={act} />
      </Show>
      <box width={HEADER_MARGIN} flexShrink={0} />
    </box>
  )
}
