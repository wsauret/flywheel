import { Key } from "@solid-primitives/keyed"
import { createComputed, createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack, type JSX } from "solid-js"

import type { SessionCatalogError } from "../../../../src/protocol/runtime/app-service-types.js"
import type { NeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import type { StoppedChat } from "../../../../src/protocol/session/unread-protocol-types.js"
import type { ListedTurns } from "../../../../src/protocol/client/session/session-list-groups.js"
import { contentSearchable, contentResults, createContentSearch, type ContentAnswer } from "../../../../src/protocol/client/session/chat-content-search.js"
import { excerptRepeatsSnippet, snippetParts } from "../../../../src/protocol/transcript/search-snippet.js"
import { sessionTitleMatcher } from "../../../../src/protocol/client/session/session-title-match.js"
import type { FoundChat } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { formatTimeAgo } from "../../client/format/format-time.js"
import type { SessionSummary } from "../../client/session/view-state.js"
import { useClient } from "../client-context.js"
import { accountItems } from "./rows/account-items.js"
import { ProjectHeading, projectColor, type SessionBrowser } from "./session-browser.js"
import type { FeedProjectChats } from "../../../../src/protocol/client/session/account-feed-reader.js"
import { RunButton, SessionButtons, SessionDiff } from "./preview/session-preview.js"
import { Icon, ICONS } from "../controls/icons.js"
import { bindRowSwipe, type Tray } from "./rows/row-swipe.js"
import { layoutSessionRows, type SessionRow as Row, type SessionListActions } from "./rows/session-rows.js"
import "../../styles/session-list.css"

/** The session list, as the rail, the phone's own screen, and the sessions
 *  sheet all draw it. Each row shows the session title, state, changes, and age.
 *
 *  A row is a face over a tray. The face carries everything a person reads;
 *  the tray behind it holds the row's actions. A pointer that can hover sees
 *  the tray laid over the row's end on hover, as before. A finger slides the
 *  face aside to reveal it, the way a mail row opens, and one row is open at a
 *  time: the next touch anywhere else closes it. */

/** What a stop on an error says in the row's description line. */
const ENDING_WORDS = {
  local_persistence_error: "Stopped: this session could not be saved",
  context_overflow: "Stopped: the conversation is too long for the model",
  output_overflow: "Stopped: the answer was too long for the model",
  api_error: "Stopped: the provider returned an error",
  model_unavailable: "Stopped: the model is not available",
  transient_disconnect: "Stopped: the connection to the provider dropped",
  stream_stalled: "Stopped: the provider stopped answering",
  api_overloaded: "Stopped: the provider is overloaded",
} as const satisfies { readonly [Kind in Extract<StoppedChat["ending"], { kind: "failed" }>["failure"]]: string }

function stoppedOnError(stopped: StoppedChat): boolean {
  return stopped.ending.kind !== "completed"
}

/** The description line of a stopped row: the first line of the final
 *  message, or what the error was. */
function stopLine(stopped: StoppedChat): string | undefined {
  const ending = stopped.ending
  if (ending.kind === "failed") return ENDING_WORDS[ending.failure]
  if (ending.kind === "refused") return "Stopped: the provider refused the conversation"
  return stopped.firstLine
}

/** The same account view and local message index back all three list frames. */
export function BrowserList(props: { browser: SessionBrowser; actions: SessionListActions; shown?: boolean }) {
  const client = useClient()
  return <SessionList
    sessions={client.state().sessions}
    needsYou={client.state().needsYou}
    turns={client.state().turns}
    errors={props.browser.localVisible() ? client.state().sessionErrors : []}
    selected={client.state().sessionId}
    shown={props.shown !== false}
    grouped
    filter={props.browser.filter()}
    browser={props.browser}
    actions={props.actions}
  />
}
export function SessionList(props: {
  readonly browser?: SessionBrowser
  readonly sessions: readonly SessionSummary[]
  readonly errors: readonly SessionCatalogError[]
  readonly selected: string | undefined
  /** False while the phone's list is behind its chat screen. */
  readonly shown?: boolean
  /** Highlighted row for keyboard navigation, by index into the visible rows. */
  readonly active?: number
  readonly onActive?: (index: number) => void
  /** Group headings for the long-form list. */
  readonly grouped?: boolean
  readonly filter?: string
  /** The chats that need the person and the chats with unread messages. */
  readonly needsYou: NeedsYou
  /** The latest turn time of each chat, which orders Working and Recent. */
  readonly turns: ListedTurns
  readonly actions: SessionListActions
  /** The pause in typing before the messages are searched; the shared default when absent. */
  readonly contentSearchDelayMs?: number
}) {
  const rows = createMemo((previous: readonly Row[]) => {
    if (props.browser?.account) return []
    const query = props.filter?.trim() ?? ""
    const matches = sessionTitleMatcher(query)
    const visible = query.length === 0 ? props.sessions : props.sessions.filter((session) => matches([session.title, session.shortTitle, session.id]))
    return layoutSessionRows(visible, props.needsYou, props.turns, props.grouped === true, previous)
  }, [])

  const browser = props.browser
  const localProject = () => browser?.groups()?.projects.find(group => group.project.id === browser.local)?.project
  const opening = createMemo(() => {
    const id = browser?.account?.opening()
    return id === undefined ? undefined : browser?.groups()?.projects.find(group => group.project.id === id)?.project.label
  })
  const selected = createMemo(() => props.selected)
  const items = createMemo(() => browser?.account ? accountItems(browser, selected()) : undefined)
  const localMatches = createMemo(() => items()?.flatMap(item => item.kind === "chat" && item.project.id === browser?.local ? [item.row.session.id] : [])
    ?? rows().map(row => row.session.id))
  const messageFilter = () => browser?.localVisible() === false ? "" : props.filter ?? ""
  const layout = () => items() ?? rows()
  // A keyed move inserts a row's node again, and a browser drops the focus
  // of a node it moves, such as a row's Rename button when a read patch
  // moves the row to Recent. So the control that held the focus before a
  // layout is focused again after it, without a scroll (PI-INTERACTION-062).
  // The computation runs before the list's nodes move and the effect after.
  let listRoot: HTMLElement | undefined
  let focusedBefore: HTMLElement | undefined
  createComputed(on(layout, () => { focusedBefore = listRoot?.querySelector<HTMLElement>(":focus") ?? undefined }))
  createEffect(on(layout, () => {
    const control = focusedBefore
    focusedBefore = undefined
    if (control?.isConnected && control.ownerDocument.activeElement !== control) control.focus({ preventScroll: true })
  }))

  // Title matches show at once; chats found by what was said in them come
  // after a pause in typing and go below every title match, so an answer
  // never moves a row above the reader (PI-INTERACTION-178).
  const [contentAnswer, setContentAnswer] = createSignal<ContentAnswer | undefined>()
  const contentSearch = createContentSearch({
    search: (request, signal) => props.actions.searchChats?.(request, signal) ?? Promise.resolve({ chats: [] }),
    publish: setContentAnswer,
    fail: (cause) => props.actions.onSearchFailed?.(cause),
    ...(props.contentSearchDelayMs === undefined ? {} : { delayMs: props.contentSearchDelayMs }),
  })
  onCleanup(contentSearch.dispose)
  // A list that comes into view brings the message index current, so the first search does not wait for it.
  createEffect(() => {
    if (props.shown === false || browser?.localVisible() === false || props.actions.searchChats === undefined) return
    untrack(contentSearch.prepare)
  })
  createEffect(() => {
    const query = messageFilter()
    if (props.actions.searchChats === undefined) return
    contentSearch.update(query, untrack(localMatches))
  })
  const content = createMemo(() => contentResults(contentAnswer(), messageFilter(), new Set(localMatches())))
  const found = createMemo(() => {
    if (!content().chats.length || browser?.localVisible() === false) return []
    const listed = new Map(props.sessions.map((session) => [session.id, session]))
    return content().chats.flatMap((chat) => {
      const session = listed.get(chat.sessionId)
      return session ? [{ chat, session }] : []
    })
  })
  const searchingMessages = () => props.actions.searchChats !== undefined && content().searching

  // One clock for every age label. Only the labels read it, so a tick
  // changes the text of a label whose age changed and nothing else. Past
  // the first minute an age counts whole minutes, so a tick every 10
  // seconds keeps a label at most 10 seconds late.
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 10_000)
  onCleanup(() => clearInterval(clock))

  const [tray, setTray] = createSignal<Tray | undefined>(undefined)
  const dismissTray = () => setTray(undefined)
  const preview = (id: string, projectId?: string) => {
    dismissTray()
    props.actions.onPreview?.(id, projectId)
  }
  let revealedSelected = false
  const revealSelected = (row: HTMLElement) => {
    if (revealedSelected) return
    revealedSelected = true
    row.scrollIntoView({ block: "nearest", behavior: "instant" })
  }
  const revealOf = (id: string): number => (tray()?.id === id ? tray()?.reveal ?? 0 : 0)
  const draggingOf = (id: string): boolean => tray()?.id === id && tray()?.dragging === true

  const unread = createMemo(() => new Set([...props.needsYou.unread, ...props.needsYou.rows.filter(row => row.kind === "stopped").map(row => row.sessionId)]))
  return (
    <div class="session-list" data-account={browser?.account ? true : undefined} ref={(root) => { listRoot = root; onCleanup(bindRowSwipe(root, tray, setTray, preview)) }}>
      <Show when={opening()}>{name => <div class="session-opening" role="status"><div>Opening {name()}...</div></div>}</Show>
      <Show when={layout().length === 0 && found().length === 0 && (props.errors.length === 0 || browser?.scope())}>
        <div class="session-list-empty">{browser?.loading() ? "Loading projects..." : searchingMessages() ? "Searching messages..." : (props.filter?.trim().length ?? 0) > 0 ? "No sessions match." : "No sessions yet."}</div>
        <Show when={browser?.scope() && !browser.loading() && props.filter?.trim() && !searchingMessages()}>
          <button class="session-more" aria-label="Search all projects" onClick={() => browser?.searchAll()}>Search all projects</button>
        </Show>
      </Show>
      <Key each={items()} by="key">{item => {
        const view = browser!
        const first = item()
        const project = () => item().project
        if (first.kind === "project") return <ProjectHeading browser={view} project={project()} />
        const id = first.project.id
        if (first.kind === "more") {
          onCleanup(() => view.more.delete(id))
          return <button class="session-more" ref={element => { view.more.set(id, element) }}
            aria-label={`View all ${project().listedCount} sessions in ${project().label}`}
            onClick={event => view.viewAll(id, event.currentTarget)}>
            View all {project().listedCount}<Icon path={ICONS.chevronRight} size={12} />
          </button>
        }
        // The key includes the item kind, so this accessor always holds a chat.
        const row = () => item().row!
        const local = createMemo(() => id === view.local)
        const actions = createMemo(() => local() ? props.actions : view.actionsFor(props.actions, id))
        const key = first.key
        return <>
          <Show when={row().heading}>{label => <div class="session-group-label">{label()}</div>}</Show>
          <RowFrame now={now} lastActiveAt={row().lastActiveAt} session={row().session}
            selected={local() && row().session.id === selected()} shown={props.shown !== false} revealSelected={revealSelected}
            reveal={revealOf(key)} dragging={draggingOf(key)} actions={actions()} dismissTray={dismissTray}
            unread={row().unread || !!row().stopped} onOpen={() => actions().onSelect(row().session.id)}
            foreign={!local()} resumable={item().resumable} projectId={id} rowKey={key}>
            <SessionBody row={row()} project={item().named ? project() : undefined} />
          </RowFrame>
        </>
      }}</Key>
      {/* Keyed by the session's id, not by row reference: a row object is
          minted whenever the tree is laid out again, and a reference-keyed
          list would rebuild every row's markup for a change to one of them. */}
      <Key each={rows()} by={(row) => row.session.id}>
        {(row, index) => (
          <>
            <Show when={row().heading}>{(label) => <div class="session-group-label">{label()}</div>}</Show>
            <RowFrame
              now={now} lastActiveAt={row().lastActiveAt}
              session={row().session} selected={row().session.id === props.selected}
              shown={props.shown !== false} revealSelected={revealSelected}
              active={props.active === index()} onActive={() => props.onActive?.(index())}
              reveal={revealOf(row().session.id)} dragging={draggingOf(row().session.id)}
              actions={props.actions} dismissTray={dismissTray} unread={row().unread || row().need === "stopped"}
              onOpen={() => props.actions.onSelect(row().session.id)}
            >
              <SessionBody row={row()} />
            </RowFrame>
          </>
        )}
      </Key>
      <Show when={found().length > 0}>
        <div class="session-group-label">In messages<Show when={browser?.account && !browser.scope()}>
          {" · "}<span style={projectColor(localProject()?.colorSlot)}>{localProject()?.label ?? "Current project"}</span>
        </Show></div>
      </Show>
      <Key each={found()} by={(entry) => entry.chat.sessionId}>
        {(entry) => (
          <RowFrame
            now={now} lastActiveAt={entry().chat.lastActivityAt}
            session={entry().session} selected={entry().session.id === props.selected}
            shown={props.shown !== false} found
            reveal={revealOf(entry().session.id)} dragging={draggingOf(entry().session.id)}
            actions={props.actions} dismissTray={dismissTray} unread={unread().has(entry().session.id)}
            onOpen={() => props.actions.onOpenAt?.(entry().chat.sessionId, entry().chat.entryId)}
          >
            <FoundBody chat={entry().chat} />
          </RowFrame>
        )}
      </Key>
      <Show when={browser?.account && contentSearchable(props.filter ?? "") && (browser.scope() ? !browser.localVisible() : (browser.groups()?.projects.length ?? 0) > 1)}>
        <button class="session-more" onClick={() => browser?.messages()}>{browser?.scope() ? "Search messages in this project" : "Search messages in another project"}</button>
      </Show>
      <Show when={props.errors.length > 0}>
        <div class="session-group-label">Unreadable</div>
        <Key each={props.errors} by="sessionId">
          {(error) => (
            <div
              class="session-row session-row-unreadable"
              data-session={error().sessionId}
              classList={{ dragging: draggingOf(error().sessionId), revealed: revealOf(error().sessionId) > 0 }}
              style={{ "--session-reveal": `${revealOf(error().sessionId)}px` }}
            >
              <div class="session-row-body">
                <span class="session-dot" />
                <span class="session-title">{error().sessionId}</span>
              </div>
              <span class="session-row-actions">
                <Show when={props.actions.onCopy}>
                  <button class="row-action" title="Copy session ID" aria-label={`Copy session ID for ${error().sessionId}`} onClick={() => { dismissTray(); props.actions.onCopy?.(error().sessionId) }}>
                    <Icon path={ICONS.copy} size={13} />
                    <span class="row-action-label">Copy ID</span>
                  </button>
                </Show>
                <Show when={props.actions.onDelete}>
                  <button class="row-action danger-action" title="Delete permanently" aria-label={`Delete ${error().sessionId}`} aria-busy={props.actions.working(error().sessionId) || undefined} onClick={() => { dismissTray(); props.actions.onDelete?.(error().sessionId) }}>
                    <Icon path={ICONS.trash} size={13} />
                    <span class="row-action-label">Delete</span>
                  </button>
                </Show>
              </span>
            </div>
          )}
        </Key>
      </Show>
    </div>
  )
}

function RowFrame(props: {
  readonly foreign?: boolean
  readonly resumable?: boolean | undefined
  readonly rowKey?: string
  readonly projectId?: string
  readonly now: () => number
  readonly lastActiveAt: number | undefined
  readonly session: SessionSummary
  readonly selected: boolean
  readonly shown: boolean
  readonly revealSelected?: (row: HTMLElement) => void
  readonly active?: boolean
  readonly reveal: number
  readonly dragging: boolean
  readonly onActive?: () => void
  readonly actions: SessionListActions
  readonly dismissTray: () => void
  readonly unread: boolean
  readonly found?: boolean
  readonly onOpen: () => void
  readonly children: JSX.Element
}) {
  const session = () => props.session
  const when = () => props.lastActiveAt === undefined ? session().lastUpdated : new Date(props.lastActiveAt).toISOString()
  const [hovered, setHovered] = createSignal(false)
  const [focused, setFocused] = createSignal(false)
  const open = () => props.reveal > 0 ? props.dismissTray() : props.onOpen()
  let element: HTMLDivElement | undefined
  createEffect(() => {
    const row = element
    if (props.selected && props.shown && row) untrack(() => props.revealSelected?.(row))
  })
  return (
    <div
      class="session-row"
      ref={(el) => { element = el }}
      role="option"
      aria-selected={props.selected}
      aria-busy={props.actions.working(session().id) || undefined}
      data-active={props.active}
      data-session={session().id}
      data-row-key={props.rowKey}
      data-project-id={props.projectId}
      data-found={props.found ? session().id : undefined}
      tabIndex={props.found || props.rowKey ? 0 : undefined}
      classList={{ dragging: props.dragging, revealed: props.reveal > 0 }}
      style={{ "--session-reveal": `${props.reveal}px` }}
      onMouseEnter={props.onActive}
      onPointerEnter={event => { if (event.pointerType !== "touch") setHovered(true) }}
      onPointerLeave={() => setHovered(false)}
      onFocusIn={() => setFocused(true)}
      onFocusOut={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setFocused(false) }}
      onClick={open}
      onKeyDown={event => { if (event.target === event.currentTarget && event.key === "Enter") { event.preventDefault(); open() } }}
    >
      <div class="session-row-body">
        <span class="session-dot" classList={{ open: session().active, live: session().working, waiting: session().awaitingAnswer === true }} />
        <span class="session-title">{session().title}</span>
        <span class="session-unread" role="img" aria-label="Unread" aria-hidden={!props.unread || undefined} title={props.unread ? "New messages you have not read" : undefined} />
        <span class="session-when"><Show when={props.actions.pinned?.(session().id)}><span class="session-pin" role="img" aria-label="Pinned"><Icon path={ICONS.pin} size={12} /></span></Show>{formatTimeAgo(when(), props.now())}</span>
        {props.children}
      </div>
      <span class="session-row-actions">
        <Show when={props.actions.onPreview}>
          <Show when={props.shown && (props.reveal > 0 || hovered() || focused()) && props.actions.onRun} keyed>
            {run => <RunButton session={session()} run={run} foreign={props.foreign} resumable={props.resumable} dismissTray={props.dismissTray} />}
          </Show>
          <button class="row-action preview-action" title="Preview" aria-label={`Preview ${session().title}`} onClick={event => {
            event.stopPropagation()
            props.dismissTray()
            props.actions.onPreview?.(session().id)
          }}>
            <Icon path={ICONS.eye} size={13} />
            <span class="row-action-label">Preview</span>
          </button>
        </Show>
        <SessionButtons session={session()} unread={props.unread} actions={props.actions} dismiss={props.dismissTray} />
      </span>
    </div>
  )
}

function SessionBody(props: { row: Row; project?: FeedProjectChats | undefined }) {
  const session = () => props.row.session
  const stopped = () => props.row.stopped
  const line = () => {
    const stop = stopped()
    return stop ? stopLine(stop) : session().step
  }
  const errored = () => { const stop = stopped(); return props.row.need === "error" || (stop !== undefined && stoppedOnError(stop)) }
  return (
    <span class="session-meta" aria-busy={session().totalsLoading || session().totalsUpdating || undefined}>
      <Show when={props.project}>{project => <span class="session-project-tag" style={projectColor(project().colorSlot)} title={project().label}>{project().label}</span>}</Show>
      <span
        class="session-step"
        hidden={!session().working && !session().awaitingAnswer && !line()}
        classList={{ "step-question": session().awaitingAnswer === true }}
      >
        {line()}
      </span>
      <Show when={errored()}>
        <span class="session-badge error" title={stopped() ? "This session stopped on an error" : "This session reports an error"}>error</span>
      </Show>
      <SessionDiff session={session()} />
    </span>
  )
}

function FoundBody(props: { chat: FoundChat }) {
  let passage!: HTMLSpanElement
  const [excerpt, setExcerpt] = createSignal<string>()
  createEffect(on(() => props.chat, ({ snippet, excerpt: line }) => {
    if (!line) {
      setExcerpt(undefined)
      return
    }
    // Both lines span the same columns. Observe the match, which stays
    // mounted even when the standing line no longer adds anything.
    const host = passage.ownerDocument.defaultView!
    let context: CanvasRenderingContext2D | null | undefined
    const observer = new host.ResizeObserver(() => {
      const fits = (text: string) => {
        context ??= passage.ownerDocument.createElement("canvas").getContext("2d")
        if (!context) return true
        context.font = host.getComputedStyle(passage).font
        return context.measureText(text).width <= passage.clientWidth
      }
      setExcerpt(excerptRepeatsSnippet(snippet, line.text, fits) ? undefined : line.text)
    })
    observer.observe(passage)
    onCleanup(() => observer.disconnect())
  }))
  return (
    <>
      <span ref={(el) => { passage = el }} class="session-found-snippet">
        <For each={snippetParts(props.chat.snippet)}>{(part) => part.match ? <mark>{part.text}</mark> : <>{part.text}</>}</For>
      </span>
      <Show when={excerpt()}>{(line) => <span class="session-found-excerpt">{line()}</span>}</Show>
    </>
  )
}
