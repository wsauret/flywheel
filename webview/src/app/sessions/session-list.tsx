import { Key } from "@solid-primitives/keyed"
import { createComputed, createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack, type JSX } from "solid-js"

import type { SessionCatalogError } from "../../../../src/protocol/runtime/app-service-types.js"
import type { NeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import type { ListedTurns, SessionListGroup } from "../../../../src/protocol/client/session/session-list-groups.js"
import { contentSearchable, contentResults, createContentSearch, sessionTitleMatcher, type ContentAnswer } from "../../../../src/protocol/client/session/session-search.js"
import { excerptRepeatsSnippet, snippetParts } from "../../../../src/protocol/transcript/search-snippet.js"
import type { FoundChat } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { formatTimeAgo } from "../../../../src/protocol/client/format.js"
import { sessionMark, type MarkSource, type SessionSummary } from "../../client/session/view-state.js"
import { useClient } from "../client-context.js"
import { ProjectChoices } from "./rows/add-project.js"
import { accountItems } from "./rows/account-items.js"
import { ProjectChip } from "./project-chip.js"
import { ProjectHeading, type SessionBrowser } from "./session-browser.js"
import type { FeedProjectChats } from "../../../../src/protocol/client/session/account-feed-reader.js"
import { RunButton, SessionButtons } from "./preview/session-preview.js"
import { Icon, ICONS } from "../controls/icons.js"
import { showsUnread, stopWords } from "../../../../src/protocol/client/session/row-marks.js"
import { bindRowSwipe, type Tray } from "./rows/row-swipe.js"
import { SessionMark } from "../toolbar/session-mark.js"
import { layoutSessionRows, type SessionRow as Row, type SessionListActions } from "./rows/session-rows.js"
import "../../styles/session-list.css"

/** The session list, as the rail, the phone's own screen, and the sessions
 *  sheet all draw it. Each row shows the session title, state, and age.
 *
 *  A row is a face over a tray. The face carries everything a person reads;
 *  the tray behind it holds the row's actions. A pointer that can hover sees
 *  the tray laid over the row's end on hover, as before. A finger slides the
 *  face aside to reveal it, the way a mail row opens, and one row is open at a
 *  time: the next touch anywhere else closes it. */

/** The same account view and local message index back all three list frames. */
export function BrowserList(props: { browser: SessionBrowser; actions: SessionListActions; shown?: boolean }) {
  const client = useClient()
  const view = props.browser
  return <div ref={view.listRef}>
    <SessionList
      sessions={client.state().sessions}
      needsYou={client.state().needsYou}
      turns={client.state().turns}
      errors={view.localVisible() ? client.state().sessionErrors : []}
      selected={client.state().sessionId}
      shown={props.shown !== false && !view.adding()}
      grouped
      filter={view.filter()}
      browser={view}
      actions={props.actions}
    />
    <Show when={!view.scope() && (view.adding() || view.filter().trim().length > 0) && view.offers}>{offers =>
      <ProjectChoices offers={offers()} query={view.addQuery() ?? view.filter()} inSearch={!view.adding()} shown={props.shown !== false} onAdded={view.added} />
    }</Show>
  </div>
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

  const stops = createMemo(() => new Map(props.needsYou.rows.flatMap(row => row.kind === "stopped" ? [[row.sessionId, row.stopped] as const] : [])))
  return (
    <div class="session-list" hidden={browser?.adding()} data-behind={props.shown === false || undefined} ref={(root) => { listRoot = root; onCleanup(bindRowSwipe(root, tray, setTray, preview)) }}>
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
        if (first.kind === "project") return <ProjectHeading browser={view} project={project()} more={item().more} />
        const id = first.project.id
        // The key includes the item kind, so this accessor always holds a chat.
        const row = () => item().row!
        const local = createMemo(() => id === view.local)
        const actions = createMemo(() => local() ? props.actions : view.actionsFor(props.actions, id))
        const key = first.key
        return <>
          <Show when={row().heading}>{label => <div class="session-group-label">{label()}</div>}</Show>
          <RowFrame now={now} lastActiveAt={row().lastActiveAt} row={row()} group={row().group}
            selected={local() && row().session.id === selected()} shown={props.shown !== false} revealSelected={revealSelected}
            reveal={revealOf(key)} dragging={draggingOf(key)} actions={actions()} dismissTray={dismissTray}
            unread={row().unread} onOpen={() => actions().onSelect(row().session.id)}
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
              now={now} lastActiveAt={row().lastActiveAt} group={props.grouped ? row().group : undefined}
              row={row()} selected={row().session.id === props.selected}
              shown={props.shown !== false} revealSelected={revealSelected}
              active={props.active === index()} onActive={() => props.onActive?.(index())}
              reveal={revealOf(row().session.id)} dragging={draggingOf(row().session.id)}
              actions={props.actions} dismissTray={dismissTray} unread={row().unread}
              onOpen={() => props.actions.onSelect(row().session.id)}
            >
              <SessionBody row={row()} />
            </RowFrame>
          </>
        )}
      </Key>
      <Show when={found().length > 0}>
        <div class="session-group-label">In messages<Show when={browser?.account && !browser.scope()}>
          {" · "}<ProjectChip label={localProject()?.label ?? "Current project"} slot={localProject()?.colorSlot} />
        </Show></div>
      </Show>
      <Key each={found()} by={(entry) => entry.chat.sessionId}>
        {(entry) => (
          <RowFrame
            now={now} lastActiveAt={entry().chat.lastActivityAt}
            row={{ session: entry().session, stopped: stops().get(entry().session.id) }} selected={entry().session.id === props.selected}
            shown={props.shown !== false} found
            reveal={revealOf(entry().session.id)} dragging={draggingOf(entry().session.id)}
            actions={props.actions} dismissTray={dismissTray} unread={props.needsYou.unread.has(entry().session.id)}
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
                <SessionMark mark={undefined} />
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
  readonly row: MarkSource
  /** The group that files the row, which chooses its tier. A row outside the groups is flat. */
  readonly group?: SessionListGroup | undefined
  readonly foreign?: boolean
  readonly resumable?: boolean | undefined
  readonly rowKey?: string
  readonly projectId?: string
  readonly now: () => number
  readonly lastActiveAt: number | undefined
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
  const session = () => props.row.session
  const when = () => props.lastActiveAt ?? Date.parse(session().lastUpdated)
  const mark = createMemo(() => {
    const row = props.row
    return sessionMark(row, props.actions.pinned?.(row.session.id))
  })
  // A question is a card of its own, and every other row of Needs you and
  // Working shares the lifted card of its run. The rest of the list is flat.
  const tier = () => props.group === undefined || props.group === "Recent" ? undefined : mark() === "question" ? "ask" : "card"
  const dot = () => showsUnread(props.unread, mark())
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
      data-tier={tier()}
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
        <SessionMark mark={mark()} />
        <span class="session-title">{session().title}</span>
        <span class="session-when">
          <span class="session-unread" role="img" aria-label="Unread" aria-hidden={!dot() || undefined} title={dot() ? "New messages you have not read" : undefined} />
          {formatTimeAgo(when(), props.now())}
        </span>
        {props.children}
        <Show when={tier() === "ask"}>
          <button class="session-answer" aria-label={`Answer ${session().title}`} onClick={event => { event.stopPropagation(); open() }}>Answer</button>
        </Show>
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
        <SessionButtons session={session()} unread={props.unread || !!props.row.stopped} actions={props.actions} dismiss={props.dismissTray} />
      </span>
    </div>
  )
}

function SessionBody(props: { row: Row; project?: FeedProjectChats | undefined }) {
  const line = () => {
    const { session, stopped } = props.row
    return stopped ? stopWords(stopped) : session.awaitingAnswer || session.working ? session.step : undefined
  }
  return (
    <span class="session-meta">
      <Show when={props.project}>{project => <ProjectChip class="session-project-tag" label={project().label} slot={project().colorSlot} title={project().label} />}</Show>
      <span class="session-step" hidden={!line()}>{line()}</span>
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
