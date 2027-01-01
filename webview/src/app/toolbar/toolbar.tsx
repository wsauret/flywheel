import { modKeyLabel } from "../controls/mod-key.js"
import { createMemo, createSignal, Show } from "solid-js"

import { sessionLocationOf, sessionMark, summaryOf } from "../../client/session/view-state.js"
import { actionKey } from "../../client/action-key.js"
import { agentsOverviewSections } from "../../web-module.js"
import { useClient, useClientExtensions } from "../client-context.js"
import { agentsHeader, type AgentsHeader } from "../../../../src/protocol/client/work/background-index.js"
import { WorkMark } from "../work/work-mark.js"
import { Icon, ICONS } from "../controls/icons.js"
import { SessionMark } from "./session-mark.js"
import { ComposerStatus } from "./composer-status.js"
import { HeaderReadings } from "./readings/header-readings.js"
import { branchUpdating } from "../../../../src/protocol/git/held-git-directories.js"
import { keptWithPlace, type HeaderPlace } from "./header-place.js"
import { describeUpdateStatus } from "../../../../src/protocol/client/runtime/copy/update-status-copy.js"

/** The header row: which chat this is, the readings that the person chose, and
 *  whether other chats need the person. Everything else lives in the command
 *  panel.
 *
 *  `wide` says the rail is beside the pane, so the title is a plain title;
 *  otherwise the title is the way to the session list. `rail` is present
 *  whenever the pane is wide enough to have a rail at all, folded or not, so
 *  the toolbar can offer the fold and the unfold in the same spot. */
export function Toolbar(props: { readonly wide: boolean; readonly nested?: boolean; readonly rail?: { readonly collapsed: boolean; readonly toggle: () => void } | undefined }) {
  const client = useClient()
  const state = client.state
  const mod = modKeyLabel(navigator.platform)
  const railShortcut = `${mod}${mod === "⌘" ? "" : "+"}B`
  const current = client.header.chat
  // The tab counts every question. The header omits the one already in view.
  const needsYou = createMemo(() => state().needsYou)
  const viewedSessionId = createMemo(() => state().sessionId)
  const need = createMemo(() => {
    const id = viewedSessionId()
    return needsYou().rows.find(row => row.sessionId === id)
  })
  const otherCount = createMemo(() => {
    const viewed = viewedSessionId()
    const account = client.account
    if (account) {
      const front = account.projects().find(project => project.id === account.host.projectId)
      return account.needsYou() - (viewed && front?.needing.get(viewed)?.question ? 1 : 0)
    }
    return needsYou().count - (need()?.kind === "question" ? 1 : 0)
  })
  // The styles put the header on two lines in a narrow pane, and the readings
  // measure which layout they drew.
  const twoLines = createSignal(false)
  const extensions = useClientExtensions()
  const modulePlace = createMemo(() => {
    for (const extension of extensions) { const shown = extension.headerPlace?.(); if (shown) return shown }
    return undefined
  })
  // A wide pane has its own module controls, but both titles follow the same move.
  const place = createMemo(() => twoLines[0]() ? modulePlace() : undefined)
  const updating = () => modulePlace()?.updating === true
  const location = keptWithPlace(place, () => sessionLocationOf(state(), client.stack?.placement()?.project))
  const oldBranch = createMemo(() => branchUpdating(state().git, location().directory))
  const locationLine = () => (
    <>
      <Show when={location().project}>{(project) => <span class="toolbar-location-name">{project()}</span>}</Show>
      <Show when={location().worktree}>{(worktree) => <><Show when={location().project}><span aria-hidden="true"> · </span></Show><span class="toolbar-location-name">{worktree()}</span></>}</Show>
      <Show when={location().branch}>{(branch) => <><Show when={location().project || location().worktree}><span aria-hidden="true"> · </span></Show><span class="toolbar-location-branch" classList={{ "reading-muted": oldBranch() }} title={oldBranch() ? `${branch()}, updating` : branch()}><Icon path={ICONS.branch} /><span class="visually-hidden">branch </span> {branch()}<Show when={oldBranch()}><span class="visually-hidden">, updating</span></Show></span></>}</Show>
    </>
  )
  // A child still opening knows its parent from the tap, so Back shows at once.
  const parent = () => summaryOf(state(), state().parentSessionId)
  // The way back can lead to a chat that did not start the child, such as a
  // fork, so the label never calls it the parent.
  const backLabel = () => parent() === undefined ? "Back" : `Back to ${parent()!.title}`
  const title = () => {
    const destination = state().destinationName
    const name = modulePlace()?.title
    if (name && (twoLines[0]() || updating() || !destination)) return name
    return destination ?? (state().sessions.length === 0 ? "Flywheel" : "Select a session")
  }
  // Close, Delete, and Rename of the open chat often start from the command
  // panel, which closes at once, so the chat's own title shows that they work.
  const acting = () => {
    const sessionId = state().sessionId
    return (sessionId !== undefined && client.actions.sessionWorking(sessionId)) || undefined
  }
  const mark = keptWithPlace(place, () => {
    const sessionless = place()?.sessionless
    if (sessionless) return sessionless.mark
    const chat = current()
    if (!chat) return
    const row = need()
    const account = client.account
    return sessionMark({ session: chat, stopped: row?.kind === "stopped" ? row.stopped : undefined }, account?.pinned(account.host.projectId, chat.id))
  })
  // The index keeps its identity between frames, so a frame of streamed text counts nothing.
  const backgroundIndex = createMemo(() => state().backgroundIndex)
  const hasOverview = createMemo(() => state().pendingQuestion !== undefined || agentsOverviewSections(client.modules, client.state).length > 0)
  const counted = createMemo<AgentsHeader | undefined>((shown) => agentsHeader(backgroundIndex(), shown, hasOverview()))
  /** The agents of the shown session. An agent that has no session yet has none. */
  const agents = () => modulePlace()?.sessionless ? undefined : counted()
  const nested = () => props.nested || place() !== undefined
  /** The way back that leads somewhere other than up the phone's screens. */
  const wayBack = (): HeaderPlace["back"] | undefined => {
    const shown = place()
    if (shown) return shown.back
    const id = parent()?.id
    if (nested() || id === undefined || (client.stack && !props.wide)) return undefined
    return { label: backLabel(), run: () => { if (client.stack) client.stack.openChat(id); else client.actions.selectSession(id) } }
  }
  const heading = () => (
    <span class="toolbar-title-text" classList={{ "reading-muted": updating() }} title={updating() ? `${title()}, updating` : title()}>
      {title()}<Show when={updating()}><span class="visually-hidden">, updating</span></Show>
    </span>
  )
  const [dismissed, setDismissed] = createSignal<string>()
  const updateChip = createMemo(() => {
    const status = state().update?.status
    if (status?.kind !== "available" && status?.kind !== "installing" && status?.kind !== "installed") return
    const id = status.kind === "available" ? `available:${status.version}:${status.blocking}` : `${status.kind}:${status.version}`
    return dismissed() === id ? undefined : { id, label: describeUpdateStatus(status) }
  })
  return (
    <header class="toolbar toolbar-chat">
      {/* A nested view supplies its own named way back, here or in its own header. */}
      <Show when={wayBack()}>
        {(back) => (
          <button
            class="ghost toolbar-back"
            title={back().label}
            aria-label={back().label}
            onClick={() => back().run()}
          >
            <Icon path={ICONS.chevronLeft} size={18} />
          </button>
        )}
      </Show>
      <Show when={props.rail}>
        {(rail) => (
          <button
            class="ghost toolbar-rail"
            title={`${rail().collapsed ? "Show" : "Hide"} the session list (${railShortcut})`}
            aria-label={rail().collapsed ? "Show the session list" : "Hide the session list"}
            aria-pressed={!rail().collapsed}
            onClick={() => rail().toggle()}
          >
            <Icon path={ICONS.sidebar} />
          </button>
        )}
      </Show>
      <Show when={!nested() && !props.wide && client.stack}>
        {(stack) => (
          <button
            class="ghost toolbar-back"
            title={state().parentSessionId === undefined ? "Sessions" : backLabel()}
            aria-label={state().parentSessionId === undefined ? "Back to sessions" : backLabel()}
            onClick={() => stack().back()}
          >
            <Icon path={ICONS.chevronLeft} size={18} />
          </button>
        )}
      </Show>
      <HeaderReadings location={location()} place={place()} twoLines={twoLines}><Show
        when={!props.wide}
        fallback={
          <span class="toolbar-title" aria-busy={acting()}>
            <SessionMark mark={mark()} />
            {heading()}
            <span class="toolbar-location" title={location().directory}>{locationLine()}</span>
          </span>
        }
      >
        <Show
          when={client.stack}
          fallback={
            <>
              {/* On a narrow container the header is the way to the session list.
                  The trigger reads as the title, so the list is where the title is. */}
              <button class="toolbar-sessions" aria-haspopup="dialog" onClick={() => client.openSheet("sessions")}>
                <SessionMark mark={mark()} />
                <span class="toolbar-title" aria-busy={acting()}>{heading()}</span>
                <span class="toolbar-location" title={location().directory}>{locationLine()}</span>
                <Icon path={ICONS.chevronDown} />
              </button>
              {/* New session sits beside the picker on purpose: choosing a session and
                  starting one are the same decision, so they share a spot. */}
              <button class="ghost" title="New session" aria-label="New session" aria-busy={client.actions.working(actionKey("new-chat")) || undefined} onClick={() => client.actions.newSession()}>
                <Icon path={ICONS.plus} />
              </button>
            </>
          }
        >
          <span class="toolbar-heading">
            <span class="toolbar-title" aria-busy={acting()}>
              <SessionMark mark={mark()} />
              {heading()}
            </span>
            <span class="toolbar-subtitle" title={location().directory}>{locationLine()}</span>
          </span>
        </Show>
      </Show></HeaderReadings>

      <ComposerStatus />
      {/* An update the runtime has fetched but not yet running, the way the
          TUI's composer border shows it. Opening Status says what to do. A
          narrow header cuts the words short, down to the arrow, so the
          tooltip has them all. */}
      <Show when={updateChip()}>{(chip) => (
        <span class="toolbar-update">
          <button class="connection connection-update" title={`${chip().label}. Open Status for details.`} onClick={() => client.openSheet("status")}><span class="connection-update-text"><Icon path={ICONS.arrowUp} size={12} />{chip().label}</span></button>
          <button class="ghost" title="Dismiss update" aria-label="Dismiss update" onClick={() => setDismissed(chip().id)}><Icon path={ICONS.close} size={13} /></button>
        </span>
      )}</Show>
      <Show when={!props.wide && otherCount() > 0}>
        <button class="toolbar-needs" title={needsYouLabel(otherCount())} aria-label={needsYouLabel(otherCount())} aria-haspopup="dialog" onClick={() => client.openSheet("sessions")}>{otherCount()} ?</button>
      </Show>
      {/* Not one of the readings that the person arranges: it always shows (PI-INTERACTION-314). */}
      <Show when={agents()}>{(shown) => (
        <button class="toolbar-agents" classList={{ "reading-muted": shown().updating }} title="Open the agents list"
          aria-label={shown().working > 0 ? `${shown().label}, open the agents list` : "Agents, open the agents list"} aria-haspopup="dialog"
          onClick={() => { client.agentsTab.choose("agents"); client.openSheet("background") }}>
          <WorkMark mark={shown().working > 0 ? "running" : "idle"} />
          <span>{shown().working > 0 ? shown().working : ""}</span>
          <span class="toolbar-agents-word">{shown().working > 0 ? "working" : shown().label}</span>
        </button>
      )}</Show>
    </header>
  )
}

function needsYouLabel(count: number): string {
  return count === 1 ? "1 session needs you" : `${count} sessions need you`
}
