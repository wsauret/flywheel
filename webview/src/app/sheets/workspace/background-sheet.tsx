import { createMemo, createSignal, createUniqueId, ErrorBoundary, For, onCleanup, Show, untrack, type Accessor, type Component, type JSX } from "solid-js"
import { currentOf, hold, IDLE, isReading, offersRetry, READING, shownOf, standsIn, type Current, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import { keyedRows } from "../../controls/keyed-rows.js"

import { Icon, ICONS } from "../../controls/icons.js"
import {
  agentsList,
  aroundPullRequests,
  BACKGROUND_TABS,
  commandsList,
  stopBackgroundRow,
  type AgentEntry,
  type BackgroundIndexState,
  type HeldBackgroundIndex,
  type WorkGroup,
  type WorkList,
} from "../../../../../src/protocol/client/work/background-index.js"
import { markdownPreview } from "../../../../../src/protocol/client/work/markdown-preview.js"
import { actionKey } from "../../../client/action-key.js"
import { QUESTION_WITHOUT_TEXT, sessionNoun, summaryOf } from "../../../client/session/view-state.js"
import { agentsOverviewSections } from "../../../web-module.js"
import { useClient, useClientExtensions } from "../../client-context.js"
import { childCancelRequest } from "../../controls/child-cancel.js"
import { ReadingView, SheetEmpty } from "../sheet.js"
import type { WorkspacePlace } from "../../screens/workspace-navigation.js"
import { AgentRow, type BackgroundRowActions } from "./agent-row.js"
import { CommandRow } from "./command-row.js"
import { WorkspaceSurface } from "./workspace-surface.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

/** The index that the page follows, as a reading. The page reads a chat's index again by itself. */
function readingOfIndex(index: BackgroundIndexState | undefined): Reading<HeldBackgroundIndex> {
  if (index === undefined || index.status === "loading") return READING
  if (index.status === "ready") return { kind: "ready", value: index }
  const failed = { kind: "failed", cause: index.error } as const
  return index.rows === undefined ? failed : { kind: "ready", value: index, newer: failed }
}

/** One line of a tab. The lines of every group stand in one parent, so a row that changes its group moves and keeps its
 *  nodes. */
type GroupLine<Entry> =
  | { readonly key: string; readonly kind: "heading"; readonly group: WorkGroup<Entry> }
  | { readonly key: string; readonly kind: "entry"; readonly entry: Entry }
  | { readonly key: string; readonly kind: "more"; readonly more: NonNullable<WorkGroup<Entry>["more"]> }
  | { readonly key: string; readonly kind: "links" }

const LINKS_LINE = { key: "links", kind: "links" } as const

const groupLines = <Entry,>(groups: readonly WorkGroup<Entry>[], idOf: (entry: Entry) => string): readonly GroupLine<Entry>[] => groups.flatMap((group): GroupLine<Entry>[] => [
  { key: `heading:${group.kind}`, kind: "heading", group },
  ...group.entries.map((entry): GroupLine<Entry> => ({ key: `entry:${idOf(entry)}`, kind: "entry", entry })),
  ...(group.more === undefined ? [] : [{ key: `more:${group.kind}`, kind: "more", more: group.more } as const]),
])

/** What the person last asked of the long group of one chat. Each press is a new one. */
interface GroupChoice {
  readonly scope: string | undefined
  readonly whole: boolean
}

/** The Agents tab as it is drawn. `whole` says that the long group shows all of its agents. */
interface DrawnAgents extends DrawnGroup {
  readonly list: WorkList<AgentEntry>
}

interface DrawnGroup extends GroupChoice {
  readonly choice: GroupChoice | undefined
}

const LINK_PREVIEW = 3

/** What stands above the agents. The question can open while work is still loading. */
function AgentsOverview(props: { readonly sections: readonly Component[]; readonly question: string | undefined }) {
  const client = useClient()
  const attend = () => {
    const { sessionId } = client.state()
    if (sessionId !== undefined && props.question !== undefined) client.attendQuestion(sessionId)
  }
  return (
    <div class="agents-overview">
      <Show when={props.question}>
        <h3 class="agents-heading">Needs you</h3>
        <button type="button" class="agent-row-head agents-overview-action" onClick={attend}>
          <span class="agent-row-title">{props.question}</span><Icon path={ICONS.chevronRight} />
        </button>
      </Show>
      <For each={props.sections}>{Section => (
        <ErrorBoundary fallback={<div class="sheet-problem" role="alert">Could not show this section.</div>}>
          <Section />
        </ErrorBoundary>
      )}</For>
    </div>
  )
}

/** What the chat and its delegated work opened. It stands between the working agents and the other groups. */
function PullRequests(props: { readonly index: Held<HeldBackgroundIndex>; readonly scope: string | undefined }) {
  const client = useClient()
  const links = createMemo(() => shownOf(props.index)?.pullRequests ?? [])
  const failed = () => shownOf(props.index)?.pullRequestsFailed
  const [choice, setChoice] = createSignal<GroupChoice>()
  let focused: { button: HTMLButtonElement; url: string } | undefined
  // As with Finished, keep a focused row even if a new arrival pushes it out of the preview.
  const drawn = createMemo<DrawnGroup>((last) => {
    const now = { scope: props.scope, choice: choice() }
    const same = last !== undefined && last.scope === now.scope && last.choice === now.choice
    const all = links()
    if (!same) return { ...now, whole: now.choice !== undefined && now.choice.scope === now.scope && now.choice.whole }
    const active = focused
    const displaced = active !== undefined && active.button.ownerDocument.activeElement === active.button
      && all.some((row, i) => i >= LINK_PREVIEW && row.url === active.url)
    return { ...now, whole: last.whole || displaced }
  })
  const preview = createMemo(() => drawn().whole ? links() : links().slice(0, LINK_PREVIEW))
  return (
    <div class="agents-links">
      <h3 class="agents-heading">Pull requests</h3>
      <div ref={parent => keyedRows(parent, preview, link => link.url, link =>
        <button type="button" class="agent-row-head agents-overview-action" title={link().url} aria-disabled={standsIn(props.index) || undefined}
          onFocus={event => { focused = { button: event.currentTarget, url: link().url } }}
          onClick={() => { if (currentOf(props.index)) client.actions.openExternal(link().url) }}>
          <span class="agent-row-title">{link().label}</span><Icon path={ICONS.arrowUpRight} />
        </button>
      )} />
      <Show when={links().length > LINK_PREVIEW}>
        <button type="button" class="ghost-text agents-more" aria-expanded={drawn().whole} disabled={standsIn(props.index)}
          onClick={() => setChoice({ scope: props.scope, whole: !drawn().whole })}>
          {drawn().whole ? "Show fewer" : `Show all ${links().length}`}
        </button>
      </Show>
      <Show when={failed() && !offersRetry(props.index)}>
        <div class="sheet-problem" role="status">Could not read pull requests. <button type="button" class="ghost-text" disabled={isReading(props.index)} onClick={client.actions.rereadBackground}>Retry</button></div>
      </Show>
    </div>
  )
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
  const held = createMemo<Held<HeldBackgroundIndex>>((previous) => hold(previous, state().sessionId, readingOfIndex(state().backgroundIndex)), IDLE)
  const rows = createMemo(() => shownOf(held())?.rows)
  const pendingQuestion = createMemo(() => state().pendingQuestion)
  const question = createMemo(() => {
    const pending = pendingQuestion()
    return pending && (markdownPreview(pending.questions[0]?.question ?? "") || QUESTION_WITHOUT_TEXT)
  })
  const sections = createMemo(() => agentsOverviewSections(client.modules, client.state))
  const overview = () => question() !== undefined || sections().length > 0
  const links = createMemo(() => {
    const index = shownOf(held())
    return (index?.pullRequests?.length ?? 0) > 0 || index?.pullRequestsFailed === true
  })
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
  const agentLines = createMemo(() => {
    const { above, below } = aroundPullRequests(agents().groups)
    const lines = (groups: readonly WorkGroup<AgentEntry>[]) => groupLines(groups, (entry) => entry.row.id)
    return [...lines(above), ...(links() ? [LINKS_LINE] : []), ...lines(below)]
  })
  const commands = createMemo(() => commandsList(rows() ?? []))
  // A chat can hold hundreds of commands, so their rows wait for the first look at them.
  const commandsSeen = createMemo<boolean>((seen) => seen || tab() === "commands", false)
  const commandLines = createMemo(() => commandsSeen() ? groupLines(commands().groups, (row) => row.id) : [])
  const counts = { agents: () => agents().count, commands: () => commands().count }

  const act = (action: (index: Current<HeldBackgroundIndex>) => void) => {
    const index = currentOf(held())
    if (index !== undefined) action(index)
  }
  const leave = () => { if (!props.place?.docked) client.closeSheet() }
  const on: BackgroundRowActions = {
    show: (row) => act((index) => {
      leave()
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
      client.openLinked(destination.sessionId, { label: row.title, parentSessionId: index.scope })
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

  const agentRow = (entry: Accessor<AgentEntry>) => {
    const { id: rowId } = untrack(entry).row
    onCleanup(() => inUse.delete(rowId))
    return <AgentRow entry={entry()} waiting={waiting()} on={on} inUse={(asked) => { inUse.set(rowId, asked) }} />
  }

  const groupLine = <Entry,>(line: Accessor<GroupLine<Entry>>, drawEntry: (entry: Accessor<Entry>) => JSX.Element) => {
    // A key names one kind of line for as long as it stands, so the line is drawn once.
    const first = untrack(line)
    switch (first.kind) {
      case "links":
        return <PullRequests index={held()} scope={scope()} />
      case "entry":
        return drawEntry(createMemo<Entry>((last) => { const now = line(); return now.kind === "entry" ? now.entry : last }, first.entry))
      case "heading": {
        const group = createMemo<WorkGroup<Entry>>((last) => { const now = line(); return now.kind === "heading" ? now.group : last }, first.group)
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
        {() => <Show when={counts[tab()]() === 0 && (tab() === "commands" || !(overview() || links()))}><SheetEmpty>{empty()}</SheetEmpty></Show>}
      </ReadingView>
      <div class="agents-panel" role="tabpanel" id={`${id}-agents`} aria-labelledby={`${id}-agents-tab`} hidden={tab() !== "agents"}>
        <Show when={overview()}><AgentsOverview question={question()} sections={sections()} /></Show>
        <div class="agents-groups" ref={(parent) => keyedRows(parent, agentLines, line => line.key, line => groupLine(line, agentRow))} />
      </div>
      <div class="agents-panel" role="tabpanel" id={`${id}-commands`} aria-labelledby={`${id}-commands-tab`} hidden={tab() !== "commands"}
        ref={(parent) => keyedRows(parent, commandLines, line => line.key, line => groupLine(line, row => <CommandRow row={row()} waiting={waiting()} on={on} />))} />
    </WorkspaceSurface>
  )
}
