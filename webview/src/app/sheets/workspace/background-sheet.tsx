import { createMemo, createSignal, Show, untrack, type Accessor } from "solid-js"
import { keyedRows } from "../../controls/keyed-rows.js"

import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import {
  backgroundIndexEntries,
  backgroundRowDetail,
  canStopBackgroundRow,
  servedBackgroundRow,
  stopBackgroundRow,
  type BackgroundIndexFilter,
  type BackgroundIndexEntry,
} from "../../../../../src/protocol/client/work/background-index.js"
import { actionKey } from "../../../client/action-key.js"
import { sessionNoun, summaryOf } from "../../../client/session/view-state.js"
import { useClient } from "../../client-context.js"
import { childCancelRequest } from "../../controls/child-cancel.js"
import { createSessionReading } from "../../transcript/blocks/agents/session-reading.js"
import { SheetEmpty, SheetLoading, SheetRow } from "../sheet.js"
import { WorkspaceSurface } from "./workspace-surface.js"
import { useClientExtensions } from "../../client-extensions.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

/** The word of a row's end control: a person stops a command but cancels a
 *  child, which is then final. */
function backgroundStopWord(row: Pick<BackgroundWorkRow, "kind">): "Stop" | "Cancel" {
  return row.kind === "command" ? "Stop" : "Cancel"
}

/** The background index of the selected chat, as the terminal's `/bg` modal
 *  lists it: the chat's background commands and every child it started, in
 *  the order they started, a nested child under the child that started it.
 *  The runtime answers the rows from durable facts, so a long chat that loads
 *  lazily still lists work whose card is outside the loaded window. The
 *  client follows the index from the chat's selection, so the sheet opens on
 *  held rows and row patches change them in place. A tap
 *  lands on the row's card, a child opens with Open or Enter, and Stop (of a
 *  command) or Cancel (of a child) ends the launching call after a
 *  confirmation. A canceled child is final. */

const TAIL_LINES = 12
const FILTER_KEY = "flywheel.background.filter"

/** The Active, Agents, or All choice of this browser. A host with no
 *  storage, or one that denies it, keeps the choice for the life of the page. */
function readFilter(): BackgroundIndexFilter {
  try {
    const stored = localStorage.getItem(FILTER_KEY)
    return stored === "agents" || stored === "all" ? stored : "active"
  } catch {
    return "active"
  }
}

function writeFilter(filter: BackgroundIndexFilter): void {
  try {
    localStorage.setItem(FILTER_KEY, filter)
  } catch {
    // Storage denied: the choice lasts for this page and no longer.
  }
}

function tailOf(text: string | undefined): string {
  if (!text) return "No output yet"
  return text.replace(/\r?\n$/, "").split(/\r?\n/).slice(-TAIL_LINES).join("\n")
}

export function BackgroundSheet(props: { readonly docked?: boolean; readonly onClose?: () => void } = {}) {
  const client = useClient()
  const extensions = useClientExtensions()
  const state = client.state
  const [filter, setFilter] = createSignal(readFilter())
  const chatId = () => state().sessionId
  const index = () => state().backgroundIndex
  const rows = createMemo<readonly BackgroundWorkRow[]>(() => {
    const current = index()
    return current !== undefined && "rows" in current ? current.rows ?? [] : []
  })
  const entries = createMemo(() => backgroundIndexEntries(rows(), filter()))
  const choose = (next: BackgroundIndexFilter) => {
    setFilter(next)
    writeFilter(next)
  }
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const runningCommand = (row: BackgroundWorkRow) => row.kind === "command" && row.status === "running"
  const toggleOutput = (id: string) => {
    const next = new Set(expanded())
    if (!next.delete(id)) next.add(id)
    setExpanded(next)
  }
  const land = (row: BackgroundWorkRow) => {
    const sessionId = chatId()
    if (sessionId === undefined) return
    if (!props.docked) client.closeSheet()
    void client.actions.openAround(sessionId, row.cardToolUseId).then((blockId) => client.markBlock(blockId))
  }
  const open = (row: BackgroundWorkRow) => {
    const destination = row.target
    if (destination === undefined) return
    if (!props.docked) client.closeSheet()
    if (destination.kind !== "session") {
      extensions.some(extension => extension.openTarget?.(destination))
      return
    }
    const sessionId = destination.sessionId
    // The chat that lists the row is the place Back returns to.
    const link = { label: row.title, parentSessionId: chatId() }
    if (client.stack) client.stack.openChat(sessionId, link)
    else client.actions.selectSession(sessionId, link)
  }
  const select = (row: BackgroundWorkRow) => {
    if (row.kind === "command" && row.target !== undefined) open(row)
    else land(row)
  }
  const stop = (row: BackgroundWorkRow) => {
    const confirmed = row.kind === "command"
      ? client.confirm({ title: `Stop ${row.title}?`, detail: "The work ends now. Its output so far stays in the transcript.", confirmLabel: "Stop", destructive: true })
      : client.confirm(childCancelRequest(row.title))
    void confirmed.then((stopped) => {
      if (stopped) void client.actions.run(actionKey("stop-tool", row.id), () => stopBackgroundRow(client.connection, row))
    })
  }
  const empty = () => {
    const current = index()
    if (current?.status === "error") return `Flywheel could not read the background work: ${current.error}`
    if (rows().length === 0) return `No background work in this ${sessionNoun(summaryOf(state(), chatId())?.kind)}.`
    return filter() === "agents" ? "No active agents. Choose All to see work that is not running." : "No active background work. Choose All to see work that is not running."
  }
  const roleReadings = untrack(() => ({ get: state().roleAssignments, subscribe: state().subscribeRoleAssignments }))
  const renderEntry = (entry: Accessor<BackgroundIndexEntry>) => {
    const roles = createSessionReading(() => entry().row.roleSessionId, roleReadings)
    return <div class="background-row" classList={{ "background-row-done": entry().dimmed }} style={{ "--background-depth": entry().depth }}>
      <SheetRow label={entry().row.title} detail={backgroundRowDetail(servedBackgroundRow(entry().row, roles()))} onClick={() => select(entry().row)} onEnter={entry().row.target === undefined ? undefined : () => open(entry().row)}>
        <Show when={runningCommand(entry().row)}>
          <button class="tool-action" aria-expanded={expanded().has(entry().row.id)}
            aria-label={`${expanded().has(entry().row.id) ? "Hide" : "Show"} output for ${entry().row.title}`}
            onClick={(event) => { event.stopPropagation(); toggleOutput(entry().row.id) }}>
            {expanded().has(entry().row.id) ? "Hide" : "Output"}
          </button>
        </Show>
        <Show when={entry().row.target !== undefined}>
          <button class="tool-action" onClick={(event) => { event.stopPropagation(); open(entry().row) }}>Open</button>
        </Show>
        <Show when={canStopBackgroundRow(entry().row)}>
          <button class="tool-action" aria-busy={client.actions.working(actionKey("stop-tool", entry().row.id)) || undefined} onClick={(event) => { event.stopPropagation(); stop(entry().row) }}>{backgroundStopWord(entry().row)}</button>
        </Show>
      </SheetRow>
      <Show when={runningCommand(entry().row) && expanded().has(entry().row.id)}>
        <pre class="background-tail">{tailOf(state().streamingToolText[entry().row.id]?.content)}</pre>
      </Show>
    </div>
  }
  return (
    <WorkspaceSurface title={KERNEL_COMMAND_NAMES.bg} docked={props.docked} onClose={props.onClose ?? client.closeSheet} tools={
      <div class="background-filter" role="group" aria-label="Show">
        <button class="ghost-text" aria-pressed={filter() === "active"} onClick={() => choose("active")}>Active</button>
        <button class="ghost-text" aria-pressed={filter() === "agents"} onClick={() => choose("agents")}>Agents</button>
        <button class="ghost-text" aria-pressed={filter() === "all"} onClick={() => choose("all")}>All</button>
      </div>
    } contentRef={(parent) => keyedRows(parent, entries, entry => entry.row.id, renderEntry)}>
      <Show when={chatId() !== undefined} fallback={<SheetEmpty>Select a session to see its background work.</SheetEmpty>}>
        <Show when={entries().length === 0}><Show when={index()?.status !== "loading"} fallback={<SheetLoading />}><SheetEmpty>{empty()}</SheetEmpty></Show></Show>
      </Show>
    </WorkspaceSurface>
  )
}
