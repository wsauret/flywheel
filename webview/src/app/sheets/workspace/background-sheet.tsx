import { createMemo, createSignal, createUniqueId, For, onCleanup, Show, untrack, type Accessor } from "solid-js"
import { currentOf, hold, IDLE, READING, shownOf, standsIn, type Current, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import { keyedRows } from "../../controls/keyed-rows.js"

import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import {
  agentsList,
  BACKGROUND_TABS,
  commandsList,
  stopBackgroundRow,
  type AgentEntry,
  type AgentGroup,
  type AgentsList,
  type BackgroundIndexState,
} from "../../../../../src/protocol/client/work/background-index.js"
import { actionKey } from "../../../client/action-key.js"
import { sessionNoun, summaryOf } from "../../../client/session/view-state.js"
import { useClient } from "../../client-context.js"
import { childCancelRequest } from "../../controls/child-cancel.js"
import { ReadingView, SheetEmpty } from "../sheet.js"
import type { WorkspacePlace } from "../../screens/workspace-navigation.js"
import { AgentRow, type BackgroundRowActions } from "./agent-row.js"
import { CommandRow } from "./command-row.js"
import { WorkspaceSurface } from "./workspace-surface.js"
import { useClientExtensions } from "../../client-extensions.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

type BackgroundRows = readonly BackgroundWorkRow[]

/** The index that the page follows, as a reading. The page reads a chat's index again by itself. */
function readingOfIndex(index: BackgroundIndexState | undefined): Reading<BackgroundRows> {
  if (index === undefined || index.status === "loading") return READING
  if (index.status === "ready") return { kind: "ready", value: index.rows }
  const failed = { kind: "failed", cause: index.error } as const
  return index.rows === undefined ? failed : { kind: "ready", value: index.rows, newer: failed }
}

/** One line of the Agents tab. The lines of every group stand in one parent, so a row that changes its group moves and
 *  keeps its nodes. */
type AgentsLine =
  | { readonly key: string; readonly kind: "heading"; readonly group: AgentGroup }
  | { readonly key: string; readonly kind: "agent"; readonly entry: AgentEntry }
  | { readonly key: string; readonly kind: "more"; readonly more: NonNullable<AgentGroup["more"]> }

/** What the person last asked of the long group of one chat. Each press is a new one. */
interface GroupChoice {
  readonly scope: string | undefined
  readonly whole: boolean
}

/** The Agents tab as it is drawn. `whole` says that the long group shows all of its agents. */
interface DrawnAgents {
  readonly list: AgentsList
  readonly scope: string | undefined
  readonly choice: GroupChoice | undefined
  readonly whole: boolean
}

/** The agents and the commands of the selected chat, each on its tab (PI-INTERACTION-037). The runtime answers the
 *  rows from durable facts, so a long chat that loads lazily still lists work whose card is outside the loaded window.
 *  The client follows the index from the chat's selection, so the list opens on held rows and row patches change them
 *  in place. Both tabs stay mounted, so a change of tab keeps the open output and the place in each. */
export function BackgroundSheet(props: { readonly place?: WorkspacePlace } = {}) {
  const client = useClient()
  const extensions = useClientExtensions()
  const state = client.state
  const tab = client.agentsTab.shown
  const id = createUniqueId()
  // The rows of the chat that was shown stay until those of the next one are here. An action takes its chat from them.
  const held = createMemo<Held<BackgroundRows>>((previous) => hold(previous, state().sessionId, readingOfIndex(state().backgroundIndex)), IDLE)
  const rows = createMemo(() => shownOf(held()))
  const waiting = () => standsIn(held())
  const scope = createMemo(() => { const shown = held(); return shown.kind === "idle" ? undefined : shown.scope })
  const [choice, setChoice] = createSignal<GroupChoice>()
  /** Whether each mounted agent row holds the focus or shows its menu. */
  const inUse = new Map<string, () => boolean>()
  const drawnAgents = createMemo<DrawnAgents>((last) => {
    const now = { scope: scope(), choice: choice() }
    const all = rows() ?? []
    const same = last !== undefined && last.scope === now.scope && last.choice === now.choice
    if ((now.choice?.whole && now.choice.scope === now.scope) || (same && last.whole)) return { ...now, list: agentsList(all, true), whole: true }
    const list = agentsList(all, false)
    // A row in use that the preview leaves out would lose its focus and its menu. So the group opens, and it stays open
    // until the person folds it, because a fold at the end of the use would move the rows under the next press.
    const drawn = new Set(list.groups.flatMap((group) => group.entries.map((entry) => entry.row.id)))
    const whole = same && untrack(() => all.some((row) => !drawn.has(row.id) && inUse.get(row.id)?.()))
    return { ...now, list: whole ? agentsList(all, true) : list, whole }
  })
  const agents = () => drawnAgents().list
  const lines = createMemo(() => agents().groups.flatMap((group): AgentsLine[] => [
    { key: `heading:${group.kind}`, kind: "heading", group },
    ...group.entries.map((entry): AgentsLine => ({ key: `agent:${entry.row.id}`, kind: "agent", entry })),
    ...(group.more === undefined ? [] : [{ key: `more:${group.kind}`, kind: "more", more: group.more } as const]),
  ]))
  const commands = createMemo(() => commandsList(rows() ?? []))
  // A chat can hold hundreds of commands, so their rows wait for the first look at them.
  const commandsSeen = createMemo<boolean>((seen) => seen || tab() === "commands", false)
  const counts = { agents: () => agents().count, commands: () => commands().length }

  const act = (action: (index: Current<BackgroundRows>) => void) => {
    const index = currentOf(held())
    if (index !== undefined) action(index)
  }
  const leave = () => { if (!props.place?.docked) client.closeSheet() }
  const on: BackgroundRowActions = {
    show: (row) => act((index) => {
      leave()
      // A hidden transcript has no layout to land in, so what covers it leaves before the landing.
      for (const extension of extensions) extension.reveal?.(index.scope)
      void client.actions.openAround(index.scope, row.cardToolUseId).then((blockId) => client.markBlock(blockId))
    }),
    open: (row) => act((index) => {
      const destination = row.target
      if (destination === undefined) return
      leave()
      if (destination.kind !== "session") {
        extensions.some(extension => extension.openTarget?.(destination))
        return
      }
      // The chat that lists the row is the place Back returns to.
      const link = { label: row.title, parentSessionId: index.scope }
      if (client.stack) client.stack.openChat(destination.sessionId, link)
      else client.actions.selectSession(destination.sessionId, link)
    }),
    stop: (row, interruptible) => act(() => {
      const confirmed = row.kind === "command"
        ? client.confirm({ title: `Stop ${row.title}?`, detail: "The work ends now. Its output so far stays in the transcript.", confirmLabel: "Stop", destructive: true })
        : client.confirm(childCancelRequest(row.title, { kind: row.kind, interruptible: interruptible === true }))
      void confirmed.then((stopped) => {
        if (stopped) void client.actions.run(actionKey("stop-tool", row.stop?.toolUseId), () => stopBackgroundRow(client.connection, row))
      })
    }),
  }

  const agentsLine = (line: Accessor<AgentsLine>) => {
    // A key names one kind of line for as long as it stands, so the line is drawn once.
    const first = untrack(line)
    switch (first.kind) {
      case "agent": {
        const entry = createMemo<AgentEntry>((last) => { const now = line(); return now.kind === "agent" ? now.entry : last }, first.entry)
        const { id: rowId } = first.entry.row
        onCleanup(() => inUse.delete(rowId))
        return <AgentRow entry={entry()} waiting={waiting()} on={on} inUse={(asked) => { inUse.set(rowId, asked) }} />
      }
      case "heading": {
        const group = createMemo<AgentGroup>((last) => { const now = line(); return now.kind === "heading" ? now.group : last }, first.group)
        return <h3 class="agents-heading">{group().label} <span class="agents-heading-count">{group().count}</span></h3>
      }
      case "more": {
        const more = createMemo<typeof first.more>((last) => { const now = line(); return now.kind === "more" ? now.more : last }, first.more)
        return <button type="button" class="ghost-text agents-more" aria-expanded={more().shown} onClick={() => setChoice({ scope: scope(), whole: !more().shown })}>{more().label}</button>
      }
    }
  }

  const chooseBeside = (event: KeyboardEvent & { readonly currentTarget: HTMLElement }) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    event.preventDefault()
    const next = tab() === "agents" ? "commands" : "agents"
    client.agentsTab.choose(next)
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus()
  }
  const empty = () => `No ${tab()} in this ${sessionNoun(summaryOf(state(), state().sessionId)?.kind)}.`

  return (
    <WorkspaceSurface title={KERNEL_COMMAND_NAMES.bg} place={props.place} onClose={client.closeSheet} page={tab()} heading={
      <div class="agents-tabs" role="tablist" aria-label={KERNEL_COMMAND_NAMES.bg} onKeyDown={chooseBeside}>
        <For each={BACKGROUND_TABS}>{(entry) =>
          <button type="button" class="agents-tab" role="tab" data-tab={entry.id} id={`${id}-${entry.id}-tab`} aria-controls={`${id}-${entry.id}`}
            data-autofocus={!props.place?.docked && tab() === entry.id ? "" : undefined} aria-selected={tab() === entry.id} tabIndex={tab() === entry.id ? 0 : -1} onClick={() => client.agentsTab.choose(entry.id)}>
            {entry.label} <span class="agents-tab-count">{rows() === undefined ? "" : counts[entry.id]()}</span>
          </button>
        }</For>
      </div>
    }>
      <ReadingView of={held()} what="the agents and commands" idle={<SheetEmpty>Select a session to see its agents and commands.</SheetEmpty>} onRetry={client.actions.rereadBackground}>
        {() => <Show when={counts[tab()]() === 0}><SheetEmpty>{empty()}</SheetEmpty></Show>}
      </ReadingView>
      <div class="agents-panel" role="tabpanel" id={`${id}-agents`} aria-labelledby={`${id}-agents-tab`} hidden={tab() !== "agents"}
        ref={(parent) => keyedRows(parent, lines, line => line.key, agentsLine)} />
      <div class="agents-panel" role="tabpanel" id={`${id}-commands`} aria-labelledby={`${id}-commands-tab`} hidden={tab() !== "commands"}
        ref={(parent) => keyedRows(parent, () => commandsSeen() ? commands() : [], row => row.id, row => <CommandRow row={row()} waiting={waiting()} on={on} />)} />
    </WorkspaceSurface>
  )
}
