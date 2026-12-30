import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { errorMessage as extractErrorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { isSessionId } from "../../../../../infra/substrate/session-id.js"
import type { FeedProjectChats } from "../../../../../protocol/client/session/account-feed-reader.js"
import { contentSearchable } from "../../../../../protocol/client/session/session-search.js"
import { groupAccountSessions, type AccountSessionList } from "../../../../../protocol/client/session/session-list-groups.js"
import { dispatchInterrupt, isInterruptible, offeredSessionControls, resumeNotice } from "../../../../../protocol/client/work/session-controls.js"
import type { AccountFeedChat } from "../../../../../protocol/rpc/account-feed.js"
import { effectiveSessionShortTitle, fitSessionTabTitle, isActiveActivity, type FrontendMutation } from "../../../../../protocol/runtime/app-service-types.js"
import type { ModalHandle } from "../../../../components/modal-stack.js"
import { createListModalKeys, type ListModalKeyEvent } from "../../../../components/modal/select/modal-list-keys.js"
import { firstSelectableRow, matchAction } from "../../../../components/modal/select/modal-select-helpers.js"
import { commandNotice } from "../../../../context/toast.js"
import { chooseProjectColor } from "../../../../modals/session-picker/project-color-picker.js"
import { chatName } from "../../../../modals/session-picker/picker-helpers.js"
import { chatRowId, firstHiddenChat, firstPreview, heldProjectAdvice, isSelectablePickerRow, pickerRowsFor, shownPickerRows, type ConnectedCatalog, type PickerRows } from "../../../../modals/session-picker/picker-rows.js"
import type { HeadingMark, PickerChatRow, PickerCorruptRow, PickerFoundRow, PickerRow, SelectablePickerRow, SessionPickerResult, SessionRenameState } from "../../../../modals/session-picker/picker-types.js"
import { copyNotice } from "../../../../terminal/clipboard.js"
import { ADD_PROJECT_KEYS, SESSION_LIST_KEYS, SESSION_ROW_KEYS } from "../../../../terminal/keymap/session-list-keys.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY, type TextEditorPresentation } from "../../../../terminal/keymap/text-entry.js"
import { createKeyedListSelection } from "../../../../components/modal/select/create-keyed-list-selection.js"
import { createSessionPins } from "./create-session-pins.js"
import { ADD_PROJECT_COPY } from "../../../../../protocol/client/projects/add-project.js"
import { createAddProject, removeProject } from "./create-add-project.js"
import { createMessageSearch } from "./create-message-search.js"
import type { SessionModalAction, SessionModalDeps, SessionModalHook } from "./use-session-modal-types.js"

/** Whether two readings of the chats state the same. A connected project
 *  builds its rows anew for each status change, and most change no row. */
function sameProjects(before: readonly FeedProjectChats[], after: readonly FeedProjectChats[]): boolean {
  return before.length === after.length && before.every((project, index) => project === after[index] || JSON.stringify(project) === JSON.stringify(after[index]))
}

/** Names the list's entry on the dialog stack. The terminal draws the list beside the chat. */
const LIST_ENTRY = (): undefined => undefined

/** The Sessions list of the terminal: the chats of every known project, from
 *  the account feed, with the actions of each row in its own project. */
export function useSessionModal(deps: SessionModalDeps, contentSearchDelayMs?: number): SessionModalHook {
  const { showToast, connections } = deps
  const pins = createSessionPins(deps)
  const [modalConfirmDelete, setModalConfirmDelete] = createSignal<string | undefined>()
  /** The deletes that were sent, by row. One that the runtime did keeps its
   *  row marked until its change takes the row from the list. */
  const [deletes, setDeletes] = createSignal<ReadonlyMap<string, "waits" | "done">>(new Map())
  const deletingRows = createMemo<ReadonlySet<string>>(() => new Set(deletes().keys()))
  const [filterQuery, setFilterQuery] = createSignal("")
  const [renameState, setRenameState] = createSignal<SessionRenameState | undefined>()
  const [scope, setScope] = createSignal<{ id: string; name: string; returnTo: string }>()
  const filterEditor = createControlledTextEditor({ value: filterQuery, setValue: handleSessionFilter, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  const titleEditor = createControlledTextEditor({ value: () => renameState()?.title ?? "", setValue: (title) => setRenameState((state) => state ? { ...state, title } : state), policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  const shortTitleEditor = createControlledTextEditor({ value: () => renameState()?.shortTitle ?? "", setValue: (shortTitle) => setRenameState((state) => state ? { ...state, shortTitle } : state), policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  const renameEditor = () => renameState()?.field === "title" ? titleEditor : shortTitleEditor
  // The modal entry of the currently open list. An asynchronous action
  // captures it, so a late completion can only touch its own list.
  let entry: ModalHandle | undefined

  const nowMinute = createMemo(() => Math.floor(deps.now() / 60_000) * 60_000)
  const isOpen = createMemo(() => deps.modal.stack.some((modal) => modal.element === LIST_ENTRY))
  const frontRow = createMemo(() => {
    const { project, sessionId } = deps.front()
    return sessionId === undefined ? undefined : chatRowId(project, sessionId)
  })
  const tabRows = createMemo<ReadonlySet<string>>(() => new Set(deps.tabs().flatMap(({ project, target }) => target.kind === "session" ? [chatRowId(project, target.sessionId)] : [])))
  // The chats are read and grouped only while the list is open.
  const projects = createMemo<readonly FeedProjectChats[]>(() => isOpen() ? deps.chats.projects().map((project) => {
    const hidden = deps.connected().get(project.id)?.hiddenSessions()
    if (hidden === undefined || hidden.size === 0) return project
    const listed = project.listed.filter((chat) => !hidden.has(chat.id))
    return { ...project, listed, listedCount: listed.length }
  }) : [], [], { equals: sameProjects })
  const list = createMemo<AccountSessionList>(() => {
    const focused = scope()
    const included = focused ? projects().filter((project) => project.id === focused.id) : projects()
    return groupAccountSessions({ pinned: pins.pinned, projects: included })
  })
  const paths = createMemo(() => new Map(list().projects.map(({ project, path }) => [project.id, path])))
  const several = () => list().projects.length > 1
  const catalogs = createMemo<ReadonlyMap<string, ConnectedCatalog>>(() => new Map(isOpen() ? [...deps.connected()].map(([id, signals]) =>
    [id, { rows: new Map(signals.listedSessions().map((row) => [row.id, row])), errors: signals.sessionCatalogErrors() }]) : []))
  const titleRows = createMemo<PickerRows>(() => pickerRowsFor({
    list: list(), removalFor, colorFor, catalogOf: (id) => catalogs().get(id), query: filterQuery(), tabRows: tabRows(),
    scoped: scope() !== undefined, previewSize: deps.previewSize?.(),
  }))
  const titleMatches = createMemo<ReadonlyMap<string, readonly string[]>>(() => {
    const matches = new Map<string, string[]>()
    for (const row of titleRows().rows) {
      if (row.kind !== "session") continue
      const { id } = row.project
      const found = matches.get(id)
      if (found) found.push(row.chat.id)
      else matches.set(id, [row.chat.id])
    }
    return matches
  })

  const adding = deps.offers && createAddProject(deps.offers, filterQuery, (path) => {
    handleSessionFilter(path)
    filterEditor.resetEphemeralState({ cursor: path.length })
  }, deps.newChat)
  const addPage = () => adding?.page() === true
  const canAdd = () => adding !== undefined && !scope() && !addPage()
  // The fixed action is reachable by arrows, but never takes the cursor from
  // an exact session id or a search still waiting for its first result.
  const [projectAction, setProjectAction] = createSignal<"add" | "offer">()

  // Chats found by their messages go below every title match, so an answer
  // never moves a row above it (PI-INTERACTION-178).
  const search = () => createMessageSearch({
    client: connections.client,
    query: filterQuery,
    projects: () => list().projects.map(({ project }) => project),
    titleMatches: (id) => titleMatches().get(id) ?? [],
    fail: reportSearchFailure,
    ...(contentSearchDelayMs === undefined ? {} : { delayMs: contentSearchDelayMs }),
  })
  // A scoped search can use a project with no tab. It must not add that project to global searches.
  const globalSearch = search()
  const projectSearch = search()
  const messages = () => scope() ? projectSearch : globalSearch
  onCleanup(globalSearch.stop)
  onCleanup(projectSearch.stop)
  /** The projects added to the search that already said why they cannot be searched. */
  const unsearchable = new Set<string>()
  function reportSearchFailure(id: string, cause: unknown): void {
    const project = projectAt(id)
    if (project === undefined || unsearchable.has(id)) return
    if (!deps.connected().has(id)) unsearchable.add(id)
    deps.toastAbout(project)({ message: `Message search failed: ${extractErrorMessage(cause)}`, variant: "warning" })
  }
  const searching = () => messages().results().some((result) => result.searching)
  const foundRows = createMemo((): readonly PickerRow[] => {
    const rows: PickerRow[] = []
    for (const { project, chats } of messages().results()) {
      if (chats.length === 0) continue
      const byId = new Map(project.listed.map((chat) => [chat.id, chat]))
      const found = chats.flatMap((hit): readonly PickerFoundRow[] => {
        const chat = byId.get(hit.sessionId)
        const catalog = catalogs().get(project.id)?.rows.get(hit.sessionId)
        return chat ? [{ kind: "found", id: chatRowId(project.id, chat.id), chat, project, pinned: pins.pinned(project.id, chat.id), found: hit, lastActiveAt: hit.lastActivityAt ?? chat.lastActiveAt, ...(catalog ? { catalog } : {}) }] : []
      })
      if (found.length === 0) continue
      if (rows.length > 0 || titleRows().rows.length > 0) rows.push({ kind: "header", id: `spacer:messages:${project.id}`, label: "" })
      const path = paths().get(project.id)
      const label = several() ? `In messages · ${project.label}` : "In messages"
      rows.push({ kind: "header", id: `header:messages:${project.id}`, label, ...(several() ? { messageProject: project } : {}), ...(path === undefined ? {} : { path }) }, ...found)
    }
    return rows
  })
  // The end of a list of several projects says that a search runs, and then
  // offers to search the projects that it left out. So the cursor waits for
  // the first chat that is found. A session id is opened, not searched for,
  // when no row shows it.
  const searchRows = createMemo((): readonly PickerRow[] => {
    if (!several()) return []
    if (searching()) return [{ kind: "note", id: "searching", text: "Searching messages…", failed: false }]
    const query = filterQuery().trim()
    if (!contentSearchable(query) || isSessionId(query.toLowerCase())) return []
    const others = list().projects.flatMap(({ project }) => project.listed.length > 0 && !globalSearch.searches(project.id) ? [project] : [])
    if (others.length === 0) return []
    return [{ kind: "search", id: "search", projects: others }]
  })

  const trailingRows = createMemo((): readonly PickerRow[] => {
    const offers = canAdd() ? adding?.inSearch() ?? [] : []
    const rows = [...foundRows(), ...searchRows()]
    if (offers.length && (titleRows().rows.length || rows.length)) rows.push({ kind: "header", id: "spacer:offers", label: "" })
    return [...rows, ...offers]
  })
  const selection = createKeyedListSelection(() => {
    const rows = adding?.page() ? adding.rows() : [...titleRows().rows, ...trailingRows()]
    // Keep offers reachable by arrow while the automatic cursor waits for a chat.
    const wait = canAdd() && searching() && !projectAction()
    return rows.map((row) => {
      if (wait && (row.kind === "offer" || row.kind === "retry")) return undefined
      return isSelectablePickerRow(row) ? row.id : undefined
    })
  })
  const currentResult = createMemo<SessionPickerResult>(() => {
    if (adding?.page()) return {
      rows: adding.rows(), addView: { backArrow: deps.keys.closingArrow(), back: leaveAdd },
      totalMatches: 0, capped: false, effectiveHighlightQuery: "", searchingMessages: false,
    }
    const titles = titleRows()
    const { totalMatches, capped, effectiveHighlightQuery } = titles
    const visible = titles.beyond.size > 0 || capped ? shownPickerRows(titles, selection.key()) : titles.rows
    const rows = [...visible, ...trailingRows()]
    if (canAdd()) rows.push({ kind: "add", id: "add" })
    const focused = scope()
    return {
      rows, totalMatches, capped, effectiveHighlightQuery, searchingMessages: searching(),
      ...(canAdd() && !several() ? { meaning: ADD_PROJECT_COPY.meaning } : {}),
      ...(focused ? { projectView: { name: focused.name, count: projectAt(focused.id)?.listedCount ?? 0, colorSlot: projectAt(focused.id)?.colorSlot, backArrow: deps.keys.closingArrow(), backToProjects } } : {}),
    }
  })
  const modalCursor = createMemo((): number => {
    if (projectAction() === "add" && canAdd()) return currentResult().rows.length - 1
    const selected = selection.key()
    const index = currentResult().rows.findIndex((row) => isSelectablePickerRow(row) && row.id === selected)
    return index === -1 && currentResult().rows[0]?.kind === "add" ? -1 : Math.max(0, index)
  })
  const setModalCursor = (index: number): void => {
    const row = currentResult().rows[index]
    setProjectAction(row?.kind === "add" ? "add" : row?.kind === "offer" || row?.kind === "retry" ? "offer" : undefined)
    selection.choose(isSelectablePickerRow(row) ? row.id : undefined)
  }

  /** Whether a key may act on the highlighted row. Add project has its own place, which no update takes away. */
  const claimHighlight = (): boolean => projectAction() === "add" || selection.claim()

  function projectAt(id: string): FeedProjectChats | undefined {
    return projects().find((project) => project.id === id)
  }

  function selectedPickerRow(): SelectablePickerRow | undefined {
    const row = currentResult().rows[modalCursor()]
    return isSelectablePickerRow(row) ? row : undefined
  }

  function resetEditors(): void {
    setModalConfirmDelete(undefined)
    setRenameState(undefined)
    for (const editor of [filterEditor, titleEditor, shortTitleEditor]) editor.resetEphemeralState({ cursor: 0 })
  }

  function listClosed(): void {
    adding?.close()
    globalSearch.stop()
    projectSearch.stop()
    unsearchable.clear()
    connections.release()
    setDeletes((held) => new Map([...held].filter(([, state]) => state === "waits")))
    resetEditors()
  }

  function openSessionsModal(): void {
    batch(() => {
      pins.refresh()
      setFilterQuery("")
      setScope(undefined)
      setProjectAction(undefined)
      selection.choose(undefined)
      entry = deps.modal.replace(LIST_ENTRY, { onKey: handleKey, onPaste: handlePaste, onClose: listClosed, route: { kind: "sessions" }, drawnByOpener: true })
      const { rows } = currentResult()
      const front = rows.findIndex((row) => row.id === frontRow())
      setModalCursor(front >= 0 ? front : firstPreview(rows))
    })
    resetEditors()
    connections.keep()
    globalSearch.start(list().projects.flatMap(({ project }) => deps.connected().has(project.id) ? [project.id] : []))
  }

  function close(): void {
    entry?.close()
  }

  function selectModalItem(rowIndex: number): void {
    batch(() => { setModalCursor(rowIndex); setModalConfirmDelete(undefined); setRenameState(undefined) })
  }

  /** Says who has the project open, and answers true, when another Flywheel
   *  process does. Nothing can run there until that process leaves it. The
   *  project may have changed hands since the caller read it. */
  function heldElsewhere(project: FeedProjectChats): boolean {
    const { label, state } = projectAt(project.id) ?? project
    if (state.kind !== "held") return false
    showToast({ message: heldProjectAdvice(label, state.by), variant: "warning" })
    return true
  }

  /** Whether the holder is on another system. It may have ended, and only the
   *  project's own view lets the person say so (PI-INTERACTION-259), so that
   *  view opens and nothing else does. */
  function mayHaveEnded(project: FeedProjectChats): boolean {
    const { state } = projectAt(project.id) ?? project
    return state.kind === "held" && state.by === "another-system"
  }

  /** Runs one mutation in a project, and answers whether it did it. A
   *  failure shows its reason after `failed`. */
  async function act(project: FeedProjectChats, mutation: Extract<FrontendMutation, { type: "session.delete" | "session.rename" | "session.close" | "chat.mark_read" | "chat.mark_unread" | "chat.resume" }>, failed: string): Promise<boolean> {
    if (heldElsewhere(project)) return false
    try {
      const result = await connections.client(project.id).dispatch(mutation)
      if (!result.ok) throw new Error(result.error)
      const notice = mutation.type === "chat.resume" ? resumeNotice(result) : result.notice
      if (notice) deps.toastAbout(project)(commandNotice(notice))
      return true
    } catch (error) {
      deps.toastAbout(project)({ message: `${failed}: ${extractErrorMessage(error)}`, variant: "error" })
      return false
    }
  }

  /** Opens the chat of a row. `then` opens a view over the chat, and only
   *  while the chat is in front: the person can go elsewhere while its project
   *  connects, and an open can be refused. */
  function openChat(row: PickerChatRow, then?: () => void): void {
    const { project, chat } = row
    if (!mayHaveEnded(project) && heldElsewhere(project)) return
    const toast = deps.toastAbout(project)
    void deps.openChat(project.id, chat.id, effectiveSessionShortTitle(chat.title, chat.shortTitle), row.kind === "found" ? row.found.entryId : undefined).then(() => {
      if (frontRow() !== chatRowId(project.id, chat.id)) return
      // Metadata-scope errors never reach this: those sessions are corrupt rows, which cannot be opened.
      const degraded = deps.connected().get(project.id)?.sessionCatalogErrors().some((error) => error.sessionId === chat.id)
      if (degraded) toast({ message: "Some details for this session couldn't be loaded", variant: "warning" })
      then?.()
    }).catch((error: unknown) => { toast({ message: `Open failed for ${chatName(chat)}: ${extractErrorMessage(error)}`, variant: "error" }) })
  }

  function startChat(project: FeedProjectChats): void {
    if (!mayHaveEnded(project) && heldElsewhere(project)) return
    void deps.newChat(project.id).catch((error: unknown) => { deps.toastAbout(project)({ message: extractErrorMessage(error), variant: "error" }) })
  }

  const newSession = createMemo(() => {
    if (addPage()) return undefined
    const row = selectedPickerRow()
    const only = list().projects.length === 1 ? list().projects[0]?.project : undefined
    const project = row && "project" in row ? row.project : only
    if (!project) return undefined
    const name = scope()?.name ?? paths().get(project.id) ?? project.label
    return { name, start: () => startChat(project) }
  })

  function viewAll(row: Extract<SelectablePickerRow, { kind: "more" }>): void {
    const { id, label } = row.project
    const first = firstHiddenChat(titleRows(), id)
    const name = paths().get(id) ?? label
    batch(() => {
      setFilterQuery("")
      resetEditors()
      setScope({ id, name, returnTo: row.id })
      if (row.project.state.kind !== "held") projectSearch.extend([id])
      selection.choose(first)
    })
  }

  function backToProjects(): void {
    const returnTo = scope()?.returnTo
    batch(() => {
      projectSearch.stop()
      setFilterQuery("")
      resetEditors()
      setScope(undefined)
      selection.choose(returnTo)
    })
  }

  type OverviewPosition = { query: string; key: string | undefined; action: ReturnType<typeof projectAction> }
  let overview: OverviewPosition

  /** Opens the page of Add project. It takes the search text with it, because a
   *  person who did not find a project by name looks for its folder next. */
  function showAdd(): void {
    if (!adding || addPage()) return
    overview = { query: filterQuery(), key: selection.key(), action: projectAction() }
    batch(() => {
      setProjectAction(undefined)
      setModalConfirmDelete(undefined)
      adding.show()
      selection.select(firstSelectableRow(currentResult().rows, isSelectablePickerRow))
    })
  }

  function leaveAdd(): void {
    batch(() => {
      adding?.leave()
      setFilterQuery(overview.query)
      adding?.change()
      filterEditor.resetEphemeralState({ cursor: overview.query.length })
      setProjectAction(overview.action)
      selection.choose(overview.key)
    })
  }

  function activateRow(rowIndex: number, mark?: HeadingMark): void {
    const row = currentResult().rows[rowIndex]
    if (!isSelectablePickerRow(row)) return
    const claimed = claimHighlight()
    // Add project returns to the highlight that it left, so a press on it moves none. A project's rows leave the list.
    if (!claimed || row.kind === "offer" || row.kind === "retry") selectModalItem(rowIndex)
    if (!claimed) return
    switch (row.kind) {
      case "add": return showAdd()
      case "retry": return adding?.retry()
      case "offer": void adding?.choose(row.row); return
      case "session":
      case "found": return openChat(row)
      case "new": return mark === "remove" || mark === "color" ? row[mark]?.() : startChat(row.project)
      case "more": return viewAll(row)
      case "waiting": return deps.joinWaiting(row.project)
      case "search": return globalSearch.extend(row.projects.filter((project) => !heldElsewhere(project)).map((project) => project.id))
      case "corrupt":
    }
  }

  function resumeChat(row: PickerChatRow): void {
    openChat(row)
    if (!mayHaveEnded(row.project)) void act(row.project, { type: "chat.resume", sessionId: row.chat.id }, `Resume failed for ${chatName(row.chat)}`)
  }

  function interruptChat({ project, chat }: PickerChatRow): void {
    if (heldElsewhere(project)) return
    // The call starts before the list closes, so the end of the list's own connection waits for it.
    const refused = dispatchInterrupt(connections.client(project.id), { id: chat.id, kind: "chat" })
    close()
    void refused.then((refusal) => {
      if (refusal) deps.toastAbout(project)({ message: `Interrupt failed for ${chatName(chat)}: ${refusal.reason}`, variant: refusal.variant })
    })
  }

  /** The first press asks and the second deletes. The cursor stays on the
   *  row until the row leaves the list, and then on the one after it. A
   *  project that is asleep starts first, so the row says that its delete runs. */
  function triggerDelete(rowId: string, project: FeedProjectChats, sessionId: string, name: string): void {
    if (deletes().has(rowId)) return
    const confirmed = modalConfirmDelete() === rowId
    setModalConfirmDelete(undefined)
    if (heldElsewhere(project)) return
    if (!confirmed) {
      setModalConfirmDelete(rowId)
      return
    }
    setDeletes((held) => new Map(held).set(rowId, "waits"))
    void act(project, { type: "session.delete", sessionId }, `Delete failed for ${name}`).then((deleted) => {
      setDeletes((held) => {
        const next = new Map(held)
        if (deleted && isOpen()) next.set(rowId, "done")
        else next.delete(rowId)
        return next
      })
      if (!deleted) return
      deps.removeTab(project.id, sessionId)
      deps.toastAbout(project)({ message: `Session deleted: ${name}`, variant: "info" })
    })
  }

  function copySessionId(sessionId: string): void {
    const opened = entry
    void deps.clipboard.copy(sessionId)
      .then((outcome) => { if (opened?.isOpen()) showToast(copyNotice(outcome, "session ID")) })
  }

  function commitRename(): void {
    const state = renameState()
    if (!state) return
    const title = state.title.trim()
    const shortTitle = state.shortTitle === state.originalShortTitle ? state.originalShortTitle : fitSessionTabTitle(state.shortTitle.trim())
    const patch = {
      ...(state.title !== state.originalTitle ? { title } : {}),
      ...(shortTitle !== state.originalShortTitle ? { shortTitle } : {}),
    }
    const changes = (patch.title !== undefined || patch.shortTitle !== undefined) && patch.title !== "" && patch.shortTitle !== ""
    // The fields keep what the person typed when another process took the project.
    if (changes && heldElsewhere(state.project)) return
    setRenameState(undefined)
    if (changes) void act(state.project, { type: "session.rename", sessionId: state.sessionId, ...patch }, `Rename failed for ${state.sessionId}`)
  }

  function beginRename({ project, chat, catalog }: PickerChatRow): void {
    if (heldElsewhere(project)) return
    setModalConfirmDelete(undefined)
    const { title, shortTitle: givenShortTitle } = catalog ?? chat
    const shortTitle = effectiveSessionShortTitle(title, givenShortTitle)
    setRenameState({ project, sessionId: chat.id, title, shortTitle, originalTitle: title, originalShortTitle: shortTitle, field: "title" })
    titleEditor.resetEphemeralState({ cursor: title.length })
    shortTitleEditor.resetEphemeralState({ cursor: shortTitle.length })
  }

  /** Close chat ends the chat's work now, unlike the close of its tab
   *  (PI-INTERACTION-082), and a tab that shows the chat goes with it. A
   *  project with no connection here has no tab. */
  function closeChat({ project, chat }: PickerChatRow): void {
    const failed = `Close failed for ${chatName(chat)}`
    if (deps.connected().has(project.id)) void deps.closeChat(project.id, chat.id).catch((error: unknown) => { deps.toastAbout(project)({ message: `${failed}: ${extractErrorMessage(error)}`, variant: "error" }) })
    else void act(project, { type: "session.close", sessionId: chat.id }, failed)
  }

  /** The catalog row of a connected project says what it admits, by the same
   *  rule as the prompt hint and the phase line. A held status also says
   *  whether the chat waits on background work, which the row's activity
   *  alone does not. For any other chat only its work is known, so it offers
   *  Interrupt and never Resume. */
  function primaryControl({ project, chat, catalog }: PickerChatRow): "interrupt" | "resume" | null {
    if (catalog === undefined) return chat.working ? "interrupt" : null
    const status = deps.connected().get(project.id)?.statusView(chat.id)
    return offeredSessionControls(catalog, status ? isInterruptible(status) : isActiveActivity(catalog.activity)).primary
  }

  function chatActions(row: PickerChatRow): SessionModalAction[] {
    const { project, chat } = row
    const primary = primaryControl(row)
    const markAction = markActionFor(project, chat)
    return [
      { ...SESSION_ROW_KEYS.rename, onTrigger: () => beginRename(row) },
      ...(markAction ? [markAction] : []),
      { ...SESSION_ROW_KEYS.copyId, onTrigger: () => copySessionId(chat.id) },
      ...(primary === "resume" ? [{ ...SESSION_ROW_KEYS.resume, onTrigger: () => resumeChat(row) }] : []),
      ...(primary === "interrupt" ? [{ ...SESSION_ROW_KEYS.interrupt, onTrigger: () => interruptChat(row) }] : []),
      ...(chat.active ? [{ ...SESSION_ROW_KEYS.closeChat, onTrigger: () => closeChat(row) }] : []),
      { ...(row.pinned ? SESSION_ROW_KEYS.unpin : SESSION_ROW_KEYS.pin), onTrigger: () => pins.toggle(project.id, chat.id) },
      { ...SESSION_ROW_KEYS.delete, onTrigger: () => triggerDelete(row.id, project, chat.id, chatName(chat)) },
    ]
  }

  /** Mark read for a chat that holds something unread, and mark unread for
   *  any other chat, from the list (PI-INTERACTION-187). A chat that waits on
   *  a question needs its answer, so it offers neither. Only the runtime
   *  knows when there is nothing to mark unread. */
  function markActionFor(project: FeedProjectChats, chat: AccountFeedChat): SessionModalAction | undefined {
    if (chat.question !== undefined) return undefined
    const read = chat.stopped !== undefined || chat.unread
    return {
      ...(read ? SESSION_ROW_KEYS.markRead : SESSION_ROW_KEYS.markUnread),
      onTrigger: () => { void act(project, { type: read ? "chat.mark_read" : "chat.mark_unread", sessionId: chat.id }, `Mark ${read ? "read" : "unread"} failed for ${chatName(chat)}`) },
    }
  }

  function corruptActions(row: PickerCorruptRow): SessionModalAction[] {
    return [
      { ...SESSION_ROW_KEYS.copyId, onTrigger: () => copySessionId(row.sessionId) },
      { ...SESSION_ROW_KEYS.delete, onTrigger: () => triggerDelete(row.id, row.project, row.sessionId, row.sessionId) },
    ]
  }

  function colorFor({ id, label, colorSlot }: FeedProjectChats): (() => void) | undefined {
    const { setProjectColor } = deps.chats
    if (!setProjectColor || colorSlot === undefined) return undefined
    const currentColor = () => projectAt(id)?.colorSlot
    return () => chooseProjectColor(deps.modal, label, currentColor, (slot) => {
      void setProjectColor(id, slot).catch(() => {
        showToast({ message: `Could not save the color for ${label}`, variant: "error" })
      })
    })
  }

  /** Only a project that nothing uses can leave the list. */
  function removalFor(project: FeedProjectChats): (() => void) | undefined {
    const { forget } = deps.chats
    const { state: { kind }, id } = project
    if (forget === undefined || (kind !== "asleep" && kind !== "failed") || deps.connected().has(id)) return undefined
    return () => { void removeProject(project, forget, showToast, adding?.invalidate) }
  }

  function actionsForRow(row: SelectablePickerRow): SessionModalAction[] {
    switch (row.kind) {
      case "session":
      case "found": return chatActions(row)
      case "corrupt": return corruptActions(row)
      case "new": return [
        ...(row.color ? [{ ...SESSION_ROW_KEYS.projectColor, onTrigger: row.color }] : []),
        ...(row.remove ? [{ ...SESSION_ROW_KEYS.removeProject, onTrigger: row.remove }] : []),
      ]
      case "retry":
      case "offer":
      case "more":
      case "waiting":
      case "add":
      case "search": return []
    }
  }

  const sessionModalActions = (): readonly SessionModalAction[] => {
    if (renameState() !== undefined) return []
    const row = selectedPickerRow()
    if (adding?.path()) return [
      ...(!row ? [{ ...ADD_PROJECT_KEYS.checkPath, onTrigger: () => { void adding.resolvePath(false) } }] : []),
      { ...SESSION_LIST_KEYS.complete, onTrigger: () => { void adding.resolvePath(true, selectedPickerRow()) } },
    ]
    return row ? actionsForRow(row) : []
  }

  /** Every row action is a ctrl chord, so it never competes with the
   *  search text and acts on the selected row whatever the box holds
   *  (PI-INTERACTION-180). It goes before the filter editor, whose own ctrl
   *  bindings (such as ctrl+e for line end) yield to the footer's actions. */
  function handleActionKey(evt: ListModalKeyEvent): boolean {
    if (!evt.ctrl || evt.meta || evt.shift || evt.super) return false
    if (canAdd() && evt.name.toLowerCase() === "a") {
      evt.preventDefault?.()
      showAdd()
      return true
    }
    const row = selectedPickerRow()
    const action = row ? matchAction(`ctrl+${evt.name.toLowerCase()}`, actionsForRow(row)) : undefined
    if (!action) return false
    evt.preventDefault?.()
    if (claimHighlight()) action.onTrigger()
    return true
  }

  /** The arrow toward the chat steps out one level. A search with text
   *  keeps both arrows for the caret. */
  function handleTerminalKey(evt: ListModalKeyEvent): boolean {
    const { keys } = deps
    const take = (run: (() => void) | undefined): true => {
      evt.preventDefault?.()
      run?.()
      return true
    }
    const plain = !evt.ctrl && !evt.meta && !evt.shift && !evt.super
    if (plain && evt.name === keys.closingArrow() && filterQuery() === "") return take(addPage() ? leaveAdd : scope() ? backToProjects : close)
    switch (keys.resolve(evt)) {
      case "new": return take(selectedPickerRow() === undefined || claimHighlight() ? newSession()?.start : undefined)
      case "sessions": return take(close)
      case "chat.last": return take(keys.lastChat)
      case "chat.needs-you": return take(keys.nextNeedsYou)
      default: return false
    }
  }

  /** Only text shaped like a session id is read through detail, so an
   *  unlisted child opens by its id and a search with no match stays a search. */
  function openUnlisted(): void {
    const id = filterQuery().trim().toLowerCase()
    // The unlisted-id lookup belongs to the project in front, not the preview.
    const focused = scope()
    if (!isSessionId(id) || (focused && focused.id !== deps.front().project)) return
    const opened = entry
    void deps.openById(id).catch((err) => {
      if (opened?.isOpen()) showToast({ message: `Open failed for ${id}: ${extractErrorMessage(err)}`, variant: "error" })
    })
  }

  const handleKey = createListModalKeys({
    rows: () => currentResult().rows,
    cursor: modalCursor,
    setCursor: selectModalItem,
    selectable: isSelectablePickerRow,
    onSelect: () => {
      const row = selectedPickerRow()
      if (row) activateRow(modalCursor())
      else if (adding?.page()) void adding.resolvePath(false)
      else openUnlisted()
    },
    onClose: close,
    extra: (evt) => {
      const name = evt.name.toLowerCase()
      if (renameState()) {
        if (name === "tab") {
          evt.preventDefault?.()
          setRenameState((state) => state ? { ...state, field: state.field === "title" ? "shortTitle" : "title" } : state)
          return true
        }
        const result = renameEditor().handleKey(evt)
        if (result === "cancel") setRenameState(undefined)
        else if (result === "submit") commitRename()
        return true
      }
      if (evt.super && (name === "up" || name === "down")) {
        evt.preventDefault?.()
        const { rows } = currentResult()
        selectModalItem(name === "up" ? firstSelectableRow(rows, isSelectablePickerRow) : Math.max(0, rows.findLastIndex(isSelectablePickerRow)))
        return true
      }
      if (addPage() && name === "tab") {
        evt.preventDefault?.()
        void adding?.resolvePath(true, selectedPickerRow())
        return true
      }
      return handleActionKey(evt) || handleTerminalKey(evt)
    },
    textInput: (evt) => { filterEditor.handleKey(evt) },
  })

  function handlePaste(text: string): void {
    const editor = renameState() ? renameEditor() : filterEditor
    editor.handlePaste(text)
  }

  function handleSessionFilter(query: string): void {
    batch(() => {
      setFilterQuery(query)
      if (!scope()) adding?.change()
      // Clearing search keeps Enter on a chat, not the new session action above it.
      const rows = currentResult().rows
      const first = firstPreview(rows)
      setProjectAction(undefined)
      const row = rows[first]
      selection.choose(isSelectablePickerRow(row) ? row.id : undefined)
      setModalConfirmDelete(undefined)
    })
    if (!addPage()) messages().update()
  }

  return {
    modalCursor,
    modalNavigationRevision: selection.revision,
    modalConfirmDelete,
    deletingRows,
    sessionModalResult: currentResult,
    frontRow,
    tabRows,
    pickerNow: nowMinute,
    sessionModalActions,
    newSession,
    previewClient: connections.look,
    isOpen,
    openSessionsModal,
    openAddProject: () => { openSessionsModal(); showAdd() },
    togglePin: pins.toggle,
    closeSessionsModal: close,
    selectModalItem,
    activateRow,
    openFromPreview: openChat,
    handleSessionFilter,
    filterQuery,
    renameState,
    inputPresentation: () => (renameState() ? renameEditor() : filterEditor).presentation(),
    renamePresentation: (field): TextEditorPresentation => (field === "title" ? titleEditor : shortTitleEditor).presentation(),
  }
}
