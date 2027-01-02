import { Key } from "@solid-primitives/keyed"
import { batch, createEffect, createMemo, createSignal, Index, mapArray, on, onCleanup, Show, untrack, type JSX } from "solid-js"

import type { SessionCatalogError } from "../../../../src/protocol/runtime/app-service-types.js"
import type { NeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import type { ListedTurns, SessionListGroup } from "../../../../src/protocol/client/session/session-list-groups.js"
import { contentSearchable, contentResults, createContentSearch, sessionTitleMatcher, type ContentAnswer } from "../../../../src/protocol/client/session/session-search.js"
import { excerptRepeatsSnippet, snippetParts } from "../../../../src/protocol/transcript/search-snippet.js"
import type { FoundChat } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { formatTimeAgo } from "../../../../src/protocol/client/format.js"
import { sessionMark, type MarkSource, type SessionSummary } from "../../client/session/view-state.js"
import { useClient } from "../client-context.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { ProjectChoices } from "./rows/add-project.js"
import { accountItems, attachedItem, hasTitleMatch, keepPlaces, listedItem, type ListItem } from "./rows/account-items.js"
import { ProjectChip } from "./project-chip.js"
import { arriving, firstReadWords, hold, IDLE, READING, shownOf, standsIn, type Held } from "../../../../src/protocol/runtime/reading.js"
import { ProjectHeading, type SessionBrowser } from "./session-browser.js"
import type { FeedProjectChats } from "../../../../src/protocol/client/session/account-feed-reader.js"
import type { AccountFeedChat } from "../../../../src/protocol/rpc/account-feed.js"
import { RunButton, SessionButtons } from "./preview/session-preview.js"
import { Icon, ICONS } from "../controls/icons.js"
import { showsUnread, stopWords } from "../../../../src/protocol/client/session/row-marks.js"
import { bindRowSwipe, type Tray } from "./rows/row-swipe.js"
import { ReadingView } from "../sheets/sheet.js"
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
      takeQuestionReturn={client.actions.takeQuestionReturn}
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
  readonly takeQuestionReturn?: () => boolean
  /** False while the phone's list is behind its chat screen. */
  readonly shown?: boolean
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
  const browser = props.browser
  const attached = () => browser === undefined || browser.attached()
  const messageFilter = () => browser?.localVisible() === false ? "" : props.filter ?? ""
  const [contentAnswer, setContentAnswer] = createSignal<ContentAnswer | undefined>()
  const failedSearch = () => { const answer = contentAnswer(); return answer?.query === messageFilter().trim() ? answer.failure : undefined }
  const [retried, setRetried] = createSignal<ContentAnswer["failure"]>()
  /** Whether Retry still searches: the failure that it answers stands for this filter until the new answer replaces it. */
  const retrying = () => { const failure = failedSearch(); return failure !== undefined && failure === retried() }
  /** Chats among this list's sessions that the last answer found, which a newer filter keeps until its own answer. */
  const answeredChats = createMemo(() => {
    const listed = new Set(props.sessions.map(({ id }) => id))
    return contentAnswer()?.chats.some(({ sessionId }) => listed.has(sessionId)) === true
  })
  const awaitsMessages = () => props.actions.messages !== undefined && attached() && (retrying() || contentResults(contentAnswer(), messageFilter(), new Set()).searching)
  const titlesMatch = (filter: string) => {
    if (browser?.account && hasTitleMatch(browser, filter)) return true
    if (browser?.unnamed() === false) return false
    const matches = sessionTitleMatcher(filter)
    return props.sessions.some((session) => matches([session.title, session.shortTitle, session.id]))
  }
  /** The search that the rows answer. One that only messages can match has no rows until they are searched, so the rows of
   *  the search before it stay (PI-INTERACTION-298). A row acts on its own session, so its actions stay too. Another project
   *  is another list, which starts without them. */
  const shownSearch = createMemo(on(() => browser?.scope(), () => createMemo<Held<string>>((last) => {
    const filter = props.filter ?? ""
    return hold(last, filter, awaitsMessages() && !answeredChats() && !titlesMatch(filter) ? READING : { kind: "ready", value: filter })
  }, IDLE)))
  const shownFilter = createMemo(() => shownOf(shownSearch()()) ?? props.filter ?? "")
  const holding = () => standsIn(shownSearch()())
  const rows = createMemo((previous: readonly Row[]) => {
    if (browser?.unnamed() === false) return []
    const query = shownFilter().trim()
    const matches = sessionTitleMatcher(query)
    const visible = query.length === 0 ? props.sessions : props.sessions.filter((session) => matches([session.title, session.shortTitle, session.id]))
    return layoutSessionRows(visible, props.needsYou, props.turns, props.grouped === true, previous)
  }, [])

  const localProject = () => browser?.groups()?.projects.find(group => group.project.id === browser.local)?.project
  const opening = createMemo(() => {
    const id = browser?.account?.opening()
    return id === undefined ? undefined : browser?.groups()?.projects.find(group => group.project.id === id)?.project.label
  })
  const selected = createMemo(() => props.selected)
  const attachedItems = mapArray(rows, row => attachedItem(row, browser?.projectId))
  const filed = createMemo<ListItem[]>(() => [...attachedItems(), ...browser?.account ? accountItems(browser, selected(), shownFilter()) : []])
  const localMatches = createMemo(() => filed().flatMap(item => item.kind === "chat" && (!item.project || item.project.id === browser?.local) ? [item.row.session.id] : []))

  // Title matches show at once; chats found by what was said in them come
  // after a pause in typing and go below every title match, so an answer
  // never moves a row above the reader (PI-INTERACTION-178).
  const contentSearch = createContentSearch({
    // Each call below first checks that the list searches messages.
    client: () => props.actions.messages!,
    publish: (answer) => { setContentAnswer(answer) },
    ...(props.contentSearchDelayMs === undefined ? {} : { delayMs: props.contentSearchDelayMs }),
  })
  onCleanup(contentSearch.dispose)
  // A list that comes into view brings the message index current, so the first search does not wait for it.
  createEffect(() => {
    if (props.shown === false || !attached() || browser?.localVisible() === false || props.actions.messages === undefined) return
    untrack(contentSearch.prepare)
  })
  createEffect(() => {
    const query = messageFilter()
    // A refused connection searches nothing, and the last answer stays.
    if (props.actions.messages === undefined || !attached()) return
    contentSearch.update(query, untrack(() => holding() ? [] : localMatches()))
  })
  const retrySearch = () => {
    if (retrying() || !attached()) return
    setRetried(failedSearch())
    contentSearch.update(messageFilter(), untrack(localMatches))
  }
  const unsearched = () => props.actions.messages !== undefined && !attached() && contentResults(contentAnswer(), messageFilter(), new Set()).searching
  const content = createMemo(() => contentResults(contentAnswer(), messageFilter(), new Set(localMatches())))
  const found = createMemo(() => {
    if (!content().chats.length || browser?.localVisible() === false) return []
    const listed = new Map(props.sessions.map((session) => [session.id, session]))
    return content().chats.flatMap((chat) => {
      const session = listed.get(chat.sessionId)
      return session ? [{ chat, session }] : []
    })
  })

  const [tray, setTray] = createSignal<Tray | undefined>(undefined)
  /** The row under the pointer, whose controls show as an open tray's do. */
  const [pointed, setPointed] = createSignal<string>()
  const listed = (key: string) => filed().some(item => item.key === key) || listedItem(browser?.groups(), key) !== undefined
  /** The row whose controls show, while it is in the list. */
  const open = createMemo(() => {
    const key = tray()?.id ?? pointed()
    return key !== undefined && (listed(key) || found().some(({ session }) => session.id === key) || props.errors.some(({ sessionId }) => sessionId === key)) ? key : undefined
  })
  // A row whose controls show stays where it is, with the rows above it. The person's own change of the search or of the
  // scope files the rows at once.
  const places = createMemo(on([shownFilter, () => browser?.scope()], () => createMemo<ListItem[]>(shown => {
    const key = open()
    return key === undefined || shown.length === 0 ? filed() : keepPlaces(shown, filed(), key, missing => listedItem(browser?.groups(), missing))
  }, [])))
  const items = () => places()()

  const updating = () => awaitsMessages() && (found().length > 0 || items().length > 0)
  const status = () => {
    const name = opening()
    return name !== undefined ? `Opening ${name}...` : updating() ? firstReadWords("Searching messages", "...") : undefined
  }
  const emptyWords = () => arriving(awaitsMessages() ? undefined : props.filter?.trim() ? "No sessions match." : "No sessions yet.")

  /** The project to switch to when a found message opens while its own connection is refused. */
  const refusedProject = () => browser?.account && !attached() ? browser.projectId : undefined
  const foundActions = createMemo(() => { const id = refusedProject(); return id === undefined ? props.actions : browser!.actionsFor(props.actions, id) })

  // One clock for every age label. Only the labels read it, so a tick
  // changes the text of a label whose age changed and nothing else. Past
  // the first minute an age counts whole minutes, so a tick every 10
  // seconds keeps a label at most 10 seconds late.
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 10_000)
  onCleanup(() => clearInterval(clock))

  const dismissTray = () => batch(() => { setTray(undefined); setPointed(undefined) })
  /** The last place of the pointer. A row that slides under a pointer at rest is not the person's aim. */
  let aim = ""
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return
    const place = `${event.clientX},${event.clientY}`
    if (place === aim) return
    aim = place
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(".session-row") : null
    setPointed(row?.dataset.rowKey ?? row?.dataset.session)
  }
  // A question that is answered loses lines, so its row keeps its height while the controls of a row show.
  const controlled = createMemo(() => open() !== undefined)
  createEffect(on(controlled, held => {
    if (!held) return
    const asks = optionRows().filter(row => row.dataset.tier === "ask").map(row => [row, row.offsetHeight] as const)
    for (const [row, height] of asks) row.style.height = `${height}px`
    onCleanup(() => { for (const [row] of asks) row.style.height = "" })
  }))
  const preview = (id: string, projectId?: string) => {
    dismissTray()
    props.actions.onPreview?.(id, projectId)
  }
  let revealedSelected = false
  let list!: HTMLDivElement
  // Only a transition into view consumes the return. A rail that stayed
  // visible through the answer keeps its own position.
  createEffect(on(() => props.shown !== false, shown => {
    if (!shown || !props.takeQuestionReturn?.()) return
    revealedSelected = items()[0]?.row?.group === "Needs you"
    if (revealedSelected) list.scrollIntoView({ block: "start", behavior: "instant" })
  }))
  const revealSelected = (row: HTMLElement) => {
    if (revealedSelected) return
    revealedSelected = true
    row.scrollIntoView({ block: "nearest", behavior: "instant" })
  }
  const optionRows = () => [...list.querySelectorAll<HTMLElement>('[role="option"]')]
  browser?.listRows({ rows: optionRows, answered: () => items().length > 0 ? !holding() : contentAnswer()?.query === messageFilter().trim() })
  /** Moves between the rows with the arrow keys, and from the first one back to the search. */
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const options = optionRows()
    // A key of a button inside a row belongs to the button.
    const at = event.target instanceof HTMLElement ? options.indexOf(event.target) : -1
    if (at === -1) return
    event.preventDefault()
    if (event.key === "ArrowDown") options[at + 1]?.focus()
    else if (at > 0) options[at - 1]?.focus()
    else browser?.focusSearch()
  }
  const revealOf = (id: string): number => (tray()?.id === id ? tray()?.reveal ?? 0 : 0)
  const draggingOf = (id: string): boolean => tray()?.id === id && tray()?.dragging === true

  const stops = createMemo(() => new Map(props.needsYou.rows.flatMap(row => row.kind === "stopped" ? [[row.sessionId, row.stopped] as const] : [])))
  return (
    <div class="session-list" hidden={browser?.adding()} aria-busy={updating()} data-behind={props.shown === false || undefined} onKeyDown={onKeyDown} onPointerMove={onPointerMove} onPointerLeave={() => setPointed(undefined)} ref={(root) => { list = root; onCleanup(bindRowSwipe(root, tray, setTray, preview)) }}>
      <Show when={status()}>{words => <div class="session-opening" classList={{ "session-updating": opening() === undefined }} role="status"><div>{words()}</div></div>}</Show>
      <Show when={!browser?.awaited && items().length === 0 && found().length === 0 && (props.errors.length === 0 || browser?.scope()) && !failedSearch() && !unsearched()}>
        <ReadingView of={emptyWords()} what="the sessions" remark="session-list-empty" onRetry={retrySearch}>{words => <>
          <div class="session-list-empty">{words()}</div>
          <Show when={browser?.scope() && props.filter?.trim()}>
            <button class="session-more" aria-label="Search all projects" onClick={() => browser?.searchAll()}>Search all projects</button>
          </Show>
        </>}</ReadingView>
      </Show>
      {/* Keyed by the chat, not by row reference: a row object is minted
          whenever the tree is laid out again, and a reference-keyed list would
          rebuild every row's markup for a change to one of them. The attached
          project's rows and the account feed's share this list and its keys. */}
      <Key each={items()} by="key">{item => {
        const first = item()
        if (first.kind === "project") return <ProjectHeading browser={browser!} project={item().project!} more={item().more} gone={item().gone} />
        // The key includes the item kind, so this accessor always holds a chat.
        const row = () => item().row!
        const id = first.project?.id ?? browser?.projectId
        const local = createMemo(() => id === browser?.local)
        const own = () => local() && attached()
        const actions = createMemo(() => id === undefined || own() ? props.actions : browser!.actionsFor(props.actions, id))
        const key = first.key
        return <>
          <Show when={row().heading}>{label => <div class="session-group-label">{label()}</div>}</Show>
          <RowFrame now={now} lastActiveAt={row().lastActiveAt} row={row()} group={item().project || props.grouped ? row().group : undefined}
            selected={local() && row().session.id === selected()} shown={props.shown !== false} revealSelected={revealSelected}
            reveal={revealOf(key)} dragging={draggingOf(key)} actions={actions()} dismissTray={dismissTray}
            unread={row().unread} placed={controlled()} gone={item().gone} onOpen={() => { dismissTray(); actions().onSelect(row().session.id) }}
            foreign={id !== undefined && !own()} offered={item().offered} projectId={id} rowKey={id === undefined ? undefined : key}>
            <SessionBody row={row()} project={item().named ? item().project : undefined} placed={controlled()} />
          </RowFrame>
        </>
      }}</Key>
      <Show when={browser?.awaited}>{read =>
        <ReadingView of={read()} what={browser!.awaitedProjects} doing={browser?.local ? "Reading the other projects" : undefined} remark="session-list-empty" onRetry={() => browser?.retryProjects()}>{() => null}</ReadingView>
      }</Show>
      <Show when={failedSearch()}>{failure =>
        <div class="session-list-empty" role="alert">Could not search messages: {describeFailure(failure().cause)} <button class="ghost-text" aria-busy={retrying() || undefined} onClick={retrySearch}>Retry</button></div>
      }</Show>
      <Show when={unsearched()}><div class="session-list-empty" role="status">Messages cannot be searched until this project is connected.</div></Show>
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
            actions={foundActions()} foreign={refusedProject() !== undefined} projectId={refusedProject()} dismissTray={dismissTray} unread={props.needsYou.unread.has(entry().session.id)}
            placed={controlled()}
            onOpen={() => { dismissTray(); if (refusedProject() === undefined) props.actions.onOpenAt?.(entry().chat.sessionId, entry().chat.entryId); else foundActions().onSelect(entry().chat.sessionId) }}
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
                  <button class="row-action danger-action" title="Delete permanently" aria-label={`Delete ${error().sessionId}`} aria-busy={props.actions.working(error().sessionId) || undefined} aria-disabled={!attached() || undefined} onClick={() => { dismissTray(); if (attached()) props.actions.onDelete?.(error().sessionId) }}>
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
  readonly offered?: AccountFeedChat["control"]
  readonly rowKey?: string | undefined
  readonly projectId?: string | undefined
  readonly now: () => number
  readonly lastActiveAt: number | undefined
  readonly selected: boolean
  readonly shown: boolean
  readonly revealSelected?: (row: HTMLElement) => void
  readonly reveal: number
  readonly dragging: boolean
  readonly actions: SessionListActions
  readonly dismissTray: () => void
  /** The controls of a row show, so no row changes its height or its set of controls. */
  readonly placed: boolean
  /** The session left the list. The row keeps its empty place until the list files its rows again. */
  readonly gone?: true | undefined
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
  const tier = createMemo<{ readonly name: "ask" | "card" | undefined }>(last => {
    const name = props.group === undefined || props.group === "Recent" ? undefined : mark() === "question" ? "ask" : "card"
    return last !== undefined && (props.placed || last.name === name) ? last : { name }
  })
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
      role={props.gone ? "presentation" : "option"}
      inert={props.gone}
      aria-selected={props.selected}
      aria-busy={props.actions.working(session().id) || undefined}
      data-session={props.gone ? undefined : session().id}
      data-row-key={props.gone ? undefined : props.rowKey}
      data-project-id={props.projectId}
      data-tier={tier().name}
      data-found={props.found ? session().id : undefined}
      tabIndex={0}
      classList={{ dragging: props.dragging, revealed: props.reveal > 0, gone: props.gone }}
      style={{ "--session-reveal": `${props.reveal}px` }}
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
        <span class="session-unread" role="img" aria-label="Unread" aria-hidden={!dot() || undefined} title={dot() ? "New messages you have not read" : undefined} />
        <span class="session-when">{formatTimeAgo(when(), props.now())}</span>
        {props.children}
        <Show when={tier().name === "ask"}>
          <button class="session-answer" aria-label={`Answer ${session().title}`} onClick={event => { event.stopPropagation(); open() }}>Answer</button>
        </Show>
      </div>
      <span class="session-row-actions">
        <Show when={props.actions.onPreview}>
          <Show when={props.shown && (props.reveal > 0 || hovered() || focused()) && props.actions.onRun} keyed>
            {run => <RunButton session={session()} run={run} foreign={props.foreign} offered={props.offered} dismissTray={props.dismissTray} />}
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
        <SessionButtons session={session()} unread={props.unread || !!props.row.stopped} actions={props.actions} dismiss={props.dismissTray} placed={props.placed} />
      </span>
    </div>
  )
}

function SessionBody(props: { row: Row; project?: FeedProjectChats | undefined; /** The row keeps its height. */ placed: boolean }) {
  const line = () => {
    const { session, stopped, group } = props.row
    // A row that starts to work under its project keeps its one line until the list files it under Working.
    if (props.placed && group === "Recent") return undefined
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
        <Index each={snippetParts(props.chat.snippet)}>{(part) => <Show when={part().match} fallback={part().text}><mark>{part().text}</mark></Show>}</Index>
      </span>
      <Show when={excerpt()}>{(line) => <span class="session-found-excerpt">{line()}</span>}</Show>
    </>
  )
}
