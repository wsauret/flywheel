/** @jsxImportSource @opentui/solid */
import { createEffect, on, Show } from "solid-js"
import { useTheme } from "@tui/context/theme"
import type { HeaderReadingAction, ModuleRowAction } from "../../protocol/protocol-module.js"
import { ContextExplanation, createReadingPopup, TotalValueBreakdown } from "../components/chrome/reading-popup.js"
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
  const popup = createReadingPopup()
  createEffect(on(signals.foregroundId, popup.close, { defer: true }))
  const compacting = () => signals.compactionStartedAt() !== null
  const compact = (): void => {
    if (compacting()) return
    popup.close()
    void props.chat.compactConversation()
  }
  const showContents = (): void => {
    const id = props.header.contextContents()
    if (id === undefined) return
    popup.close()
    props.activate({ kind: "command", id })
  }
  const act = (action: HeaderReadingAction, left: number): void => {
    switch (action.kind) {
      case "context":
        // Opening it never starts compaction (PI-INTERACTION-020).
        popup.open(left, {
          copy: () => props.header.contextCopy(), keys: { return: compact, s: showContents },
          body: (copy) => <ContextExplanation copy={copy()} compacting={compacting()} onCompact={compact} onShowContents={props.header.contextContents() === undefined ? undefined : showContents} />,
        })
        return
      case "total-value":
        popup.open(left, { copy: () => props.header.totalValueCopy(), body: (copy) => <TotalValueBreakdown copy={copy()} /> })
        return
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
      <Show when={props.header.drawn().length > 0}>
        <ReadingsBar header={props.header} onAct={act} />
      </Show>
      <box width={HEADER_MARGIN} flexShrink={0} />
    </box>
  )
}
