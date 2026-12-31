/** @jsxImportSource @opentui/solid */
import { createEffect, on, Show, type Accessor, type ParentProps } from "solid-js"
import { useTheme } from "@tui/context/theme"
import type { HeaderReadingAction, ModuleRowAction } from "../../protocol/protocol-module.js"
import { AgentsCount, agentsCountColumns } from "../components/chrome/agents-count.js"
import { ContextExplanation, createReadingPopup, TotalValueBreakdown } from "../components/chrome/reading-popup.js"
import { TabsBar } from "../components/chrome/tabs-bar.js"
import type { TerminalTab } from "../hooks/create-tabs.js"
import type { HeaderDisplay } from "../hooks/state/create-header-display.js"
import { useShellState } from "../hooks/state/shell-state.js"
import type { ChatModeHook } from "../hooks/use-chat-mode.js"
import { ReadingsBar } from "./readings-bar.js"

/** The blank column on each side of the header. */
export const HEADER_MARGIN = 1

/** The header: the terminal's tabs, and beside them the readings of the
 *  project in front, which its view gives as the children. */
export function ShellHeader(props: ParentProps<{
  readonly tabs: Accessor<readonly TerminalTab[]>
  readonly tabsColumns: Accessor<number>
  readonly onActivate: (id: string) => void
  readonly onNewTab: () => void
  readonly onReorder: (id: string, beforeId: string | null) => void
}>) {
  const { theme } = useTheme()
  return (
    <box flexShrink={0} flexDirection="row">
      <box width={HEADER_MARGIN} flexShrink={0} />
      <box width={props.tabsColumns()} overflow="hidden" flexShrink={1}>
        <TabsBar tabs={props.tabs} availableWidth={props.tabsColumns} theme={theme} onActivate={props.onActivate} onNewTab={props.onNewTab} onReorder={props.onReorder} />
      </box>
      {props.children}
      <box width={HEADER_MARGIN} flexShrink={0} />
    </box>
  )
}

/** The right part of the header: the readings that the person chose for the
 *  chat in front, then the count of its working agents, which is no reading
 *  and always shows while the chat has agents (PI-INTERACTION-314). */
export function ShellReadings(props: {
  readonly header: HeaderDisplay
  readonly chat: Pick<ChatModeHook, "compactConversation">
  /** Runs a command or opens a surface that a reading names. */
  readonly activate: (action: ModuleRowAction) => void
  readonly openLink: (url: string) => void
  readonly onOpenAgents: () => void
}) {
  const { theme } = useTheme()
  const { signals } = useShellState()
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
  return (
    <>
      <Show when={props.header.drawn().length > 0}>
        <ReadingsBar header={props.header} onAct={act} />
      </Show>
      <Show when={signals.agentsHeader()}>{(agents) => (
        <box flexDirection="column" flexShrink={0} paddingTop={1} width={agentsCountColumns(agents())}>
          <AgentsCount header={agents()} onOpen={props.onOpenAgents} />
          <text selectable={false} fg={theme.text} overflow="hidden" wrapMode="none">{"─".repeat(agentsCountColumns(agents()))}</text>
        </box>
      )}</Show>
    </>
  )
}
