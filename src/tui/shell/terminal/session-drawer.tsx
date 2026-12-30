/** @jsxImportSource @opentui/solid */
import type { CliRenderer, KeyEvent, Renderable } from "@opentui/core"
import { createEffect, createMemo, createRoot, createSignal, getOwner, on, Show, untrack, type Accessor, type JSX } from "solid-js"

import { OpaqueBox } from "@tui/components/layout/opaque-box"
import { HEADER_ROWS } from "../../components/chrome/header-layout.js"
import type { ModalContext } from "../../components/modal-stack.js"
import { TerminalSizeScope } from "../../context/terminal-size.js"
import type { ToastState } from "../../context/toast.js"
import { createProjectToast } from "../../context/toast.js"
import type { TranscriptSelectionDrag } from "../../hooks/transcript/create-transcript-selection-drag.js"
import { createLazyController } from "../../hooks/overlays/lazy-controller.js"
import type { SessionModalHook } from "../../hooks/overlays/modals/session/use-session-modal-types.js"
import { kernelModalControllers } from "../../modals/lazy-modal-registry.js"
import { askWaitingChats } from "../../modals/session-picker/waiting-chats.js"
import type { DrawnSessionList, PickerRow } from "../../modals/session-picker/picker-types.js"
import type { AccountProjects } from "../../../protocol/client/projects/account-projects-reader.js"
import type { Clipboard } from "../../terminal/clipboard.js"
import type { Keymap, KeymapCommandId } from "../../terminal/keymap/keymap.js"
import { createDrawerDismissal } from "./drawer-dismissal.js"
import { createDrawerSlide } from "./drawer-slide.js"
import type { InputHold } from "./input-hold.js"
import type { ListConnections } from "./list-connections.js"
import { tabKey } from "../../terminal/terminal-places.js"
import type { TerminalChats } from "./terminal-chats.js"
import type { TerminalNavigation } from "./terminal-navigation.js"
import type { TerminalProjects } from "./terminal-projects.js"

/** Fits a generated title of `TITLE_MAX_CHARS` on one line, beside its mark, its unread dot, and a date. */
const DRAWER_COLUMNS = 61
/** In a narrower terminal the list takes the whole width and stands above the chat under the cursor. */
const BESIDE_MIN_COLUMNS = 100
/** Over the chat, and under every dialog and toast. */
const DRAWER_Z_INDEX = 20
/** A chat whose agent writes can change its layout in every frame, so the preview does not wait longer for one that rests. */
const MOST_FRAMES_UNTIL_AT_REST = 10

/** The commands that go to another chat or to the list. */
const GOES_ELSEWHERE: ReadonlySet<KeymapCommandId> = new Set(["sessions", "new", "chat.last", "chat.needs-you", "tab.next", "tab.previous", "tab.close", "tab.1", "tab.2", "tab.3", "tab.4", "tab.5", "tab.6", "tab.7", "tab.8", "tab.9"])

interface Extent { readonly left: number; readonly width: number; readonly height: number }
const sameExtent = (before: Extent, after: Extent): boolean => before.left === after.left && before.width === after.width && before.height === after.height

type ListCode = Awaited<ReturnType<typeof kernelModalControllers.sessions>>
interface LoadedList {
  readonly code: ListCode
  readonly list: SessionModalHook
  /** The list as it draws. While it slides away it stays what the person saw. */
  readonly drawn: DrawnSessionList
  /** The row that the person looks at. */
  readonly row: Accessor<PickerRow | undefined>
}

/** A move to another chat that is under way, by Enter in the list or by a key of the terminal. */
interface Handoff {
  readonly questionAt?: number | undefined
  /** Whether the chat that opens is in front. The list closes with it, and a refused open leaves the list as it is. */
  readonly arrived: Accessor<boolean>
  /** The row of that chat under the cursor. Its preview stays until the chat is drawn, if it shows the chat's own messages. */
  readonly cover: PickerRow | undefined
}

/** The terminal's one Sessions list, as a drawer beside the chat
 *  (PI-INTERACTION-282, ARCH-PROTOCOL-082). It is the one place that decides
 *  how many columns the chat gets. Its code loads on the first open, from
 *  whichever project the person opens it. */
export function createSessionDrawer(deps: {
  readonly userDataRoot: string
  readonly renderer: CliRenderer
  readonly dimensions: Accessor<{ readonly width: number; readonly height: number }>
  readonly modal: ModalContext
  readonly projects: TerminalProjects
  readonly chats: TerminalChats
  readonly connections: ListConnections
  readonly navigation: TerminalNavigation
  readonly front: Accessor<{ readonly project: string; readonly sessionId: string | undefined }>
  readonly now: Accessor<number>
  readonly toast: ToastState
  readonly offers?: AccountProjects["offers"]
  /** Does an act on a project of this machine. Absent for a terminal on another machine. */
  readonly projectAct: AccountProjects["request"] | undefined
  readonly clipboard: Clipboard
  readonly hold: InputHold
  readonly selectionDrag: TranscriptSelectionDrag
  readonly resolveKey: Keymap["resolve"]
  readonly hops: { lastChat(): void; nextNeedsYou(): void }
}) {
  const { renderer, dimensions, projects, navigation, toast, hold } = deps
  const { places } = projects
  const owner = getOwner()
  // Settings of the account, which hold while the project in front still loads them or has failed.
  const settings = () => projects.config()?.values
  const side = () => settings()?.sessionListSide ?? "right"
  const beside = createMemo(() => dimensions().width >= BESIDE_MIN_COLUMNS)
  const columns = createMemo(() => beside() ? DRAWER_COLUMNS : dimensions().width)
  const connected = createMemo(() => new Map(projects.projects().flatMap((project) => {
    const signals = project.view()?.signals
    return signals ? [[project.id, signals] as const] : []
  })))

  const [loaded, setLoaded] = createSignal<LoadedList>()
  const controller = createLazyController(kernelModalControllers.sessions, (code) => {
    const list = createList(code)
    const cursorRow = createMemo(() => {
      const row = list.isOpen() ? list.sessionModalResult().rows[list.modalCursor()] : undefined
      return row?.kind === "note" || row?.kind === "header" || row?.kind === "reading" ? undefined : row
    })
    setLoaded({ code, list, drawn: drawnList(list), row: code.createRestingRow(cursorRow) })
    return list
  })
  const isOpen = createMemo(() => loaded()?.list.isOpen() ?? false)
  const close = (): void => { controller.current()?.closeSessionsModal() }

  let questionReturn: (ReturnType<typeof deps.front> & { readonly openedAt: number }) | undefined
  function createList({ useSessionModal }: ListCode): SessionModalHook {
    return useSessionModal({
      userDataRoot: deps.userDataRoot,
      previewSize: () => settings()?.sessionListPreview,
      modal: deps.modal,
      keys: { resolve: deps.resolveKey, closingArrow: () => side() === "right" ? "left" : "right", ...deps.hops },
      now: deps.now,
      chats: deps.chats,
      offers: deps.offers,
      connected,
      connections: deps.connections,
      front: deps.front,
      tabs: places.tabs,
      takeQuestionReturn() {
        const returning = questionReturn
        questionReturn = undefined
        return returning
      },
      async openChat(project, sessionId, title, landOn) {
        const questionAt = landOn === undefined ? deps.chats.needing().find(group => group.id === project)?.needing.get(sessionId)?.question?.openedAt : undefined
        await openChat(project, sessionId, title, questionAt)
        if (landOn !== undefined && isFront(project, sessionId)) projects.find(project)?.view()?.landOnEntry(landOn)
      },
      newChat(project) {
        const before = places.front()
        // A chat that still opens has a message box, and what it holds goes with it.
        return leaveFor({ move: () => navigation.newChat(project), arrived: () => places.front() !== before && places.frontProject() === project, takesInput: "on arrival" })
      },
      openById(sessionId) {
        const [arrived, setArrived] = createSignal(false)
        return leaveFor({ move: async () => { await projects.front()?.view()?.openById(sessionId, () => { setArrived(true) }) }, arrived, takesInput: "once open" })
      },
      joinWaiting: (project) => { if (deps.projectAct) askWaitingChats(project, { dialog: deps.modal, request: deps.projectAct, showToast: toast.show }) },
      closeChat: navigation.closeChat,
      removeTab(project, sessionId) {
        const tab = { project, target: { kind: "session", sessionId } } as const
        if (projects.find(project)?.place.targets().some((target) => target.kind === "session" && target.sessionId === sessionId)) navigation.removeTab(tab)
      },
      toastAbout: ({ id, label }) => createProjectToast(toast, { name: label, inFront: () => places.frontProject() === id }).show,
      showToast: toast.show,
      clipboard: deps.clipboard,
    })
  }

  /** The list resets when it opens and has no rows while it is closed. */
  function drawnList(list: SessionModalHook): DrawnSessionList {
    const held = <T,>(read: Accessor<T>): Accessor<T> => {
      const kept = createMemo<{ readonly value: T }>((before) => before === undefined || list.isOpen() ? { value: read() } : before)
      return () => kept().value
    }
    const title = held(() => list.renamePresentation("title"))
    const shortTitle = held(() => list.renamePresentation("shortTitle"))
    return {
      sessionModalResult: held(list.sessionModalResult), modalCursor: held(list.modalCursor), modalNavigationRevision: held(list.modalNavigationRevision),
      sessionModalActions: held(list.sessionModalActions), newSession: held(list.newSession), frontRow: held(list.frontRow), tabRows: held(list.tabRows), pickerNow: held(list.pickerNow),
      modalConfirmDelete: held(list.modalConfirmDelete), deletingRows: held(list.deletingRows), filterQuery: held(list.filterQuery),
      inputPresentation: held(list.inputPresentation), renameState: held(list.renameState),
      renamePresentation: (field) => field === "title" ? title() : shortTitle(),
      selectModalItem: list.selectModalItem, activateRow: list.activateRow, closeSessionsModal: list.closeSessionsModal,
    }
  }

  const [handoff, setHandoff] = createSignal<Handoff | undefined>()
  const arrived = createMemo(() => handoff()?.arrived() ?? false)
  createEffect(() => { if (arrived()) close() })

  const slide = createDrawerSlide(renderer)
  createEffect(on([isOpen, columns], ([open, width], before) => {
    const to = open ? width : 0
    // A list that opens again over a chat that still starts ends the move there.
    if (open && untrack(arrived)) setHandoff(undefined)
    // Going to a chat has no motion, a resize leaves nothing to watch, and a list over the whole screen has nothing to slide beside.
    if (untrack(handoff) !== undefined || !beside() || settings()?.reduceMotion || (before !== undefined && before[1] !== width)) slide.put(to)
    else slide.slide(to, width)
  }))

  const extent = (reduced: boolean): Extent => {
    const { width, height } = dimensions()
    return reduced ? { left: side() === "left" ? DRAWER_COLUMNS : 0, width: width - DRAWER_COLUMNS, height } : { left: 0, width, height }
  }
  /** Where the chat stands. It gives up its columns once the list has arrived
   *  and takes them back before the list leaves, so it wraps once each time. */
  const chat = createMemo(() => extent(beside() && isOpen() && slide.shown() === DRAWER_COLUMNS), undefined, { equals: sameExtent })
  /** Where a preview stands: beside the list from its first frame on. */
  const free = createMemo(() => extent(beside() && isOpen()), undefined, { equals: sameExtent })
  /** The row whose own messages the preview shows now. */
  const [messagesOf, setMessagesOf] = createSignal<string | undefined>()
  /** The row that the preview is at. Beside the list, a chat with a tab shows itself. */
  const preview = createMemo(() => {
    if (arrived()) { const cover = handoff()?.cover; return cover?.id === messagesOf() ? cover : undefined }
    const row = loaded()?.row()
    return beside() && row !== undefined && loaded()?.list.tabRows().has(row.id) ? undefined : row
  })
  // The cursor brings the tab of its chat to the front (PI-INTERACTION-297).
  // The row that the list opens on brings none: the person did not go there.
  createEffect(on([() => loaded()?.row()?.id, beside], ([id, wide], before) => {
    if (!wide || id === undefined || before?.[0] === undefined || untrack(handoff) !== undefined) return
    const row = untrack(() => loaded()?.row())
    if (row?.kind === "session" || row?.kind === "found") navigation.showTab(tabKey({ project: row.project.id, target: { kind: "session", sessionId: row.chat.id } }))
  }))
  // Capture why this chat came to the front before the handoff or highlight goes away.
  const questionAt = createMemo(on(deps.front, ({ project, sessionId }) => {
    const move = handoff()
    if (move) return move.arrived() ? move.questionAt : undefined
    const row = loaded()?.row()
    if (row?.kind === "session" && row.project.id === project && row.chat.id === sessionId) return row.chat.question?.openedAt
    return undefined
  }))
  /** The chat that was in front when the list opened. */
  const cameFrom = createMemo<ReturnType<typeof deps.front> | undefined>((held) => isOpen() ? held ?? untrack(deps.front) : undefined)
  /** Whether the front only shows a tab that the cursor went to. */
  const browses = () => {
    const from = cameFrom()
    return from !== undefined && !isFront(from.project, from.sessionId)
  }
  /** Whether the cursor is at another row than the chat in front, also in the
   *  moment before the tab of that row comes to the front. */
  const looksElsewhere = () => {
    const row = loaded()?.row()
    return row !== undefined && row.id !== loaded()?.list.frontRow()
  }

  const coversFront = () => preview() !== undefined || (isOpen() && !beside())

  function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
      renderer.once("frame", () => { resolve() })
      renderer.requestRender()
    })
  }

  function until(holds: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      createRoot((dispose) => {
        createEffect(() => {
          if (!holds()) return
          resolve()
          queueMicrotask(dispose)
        })
      }, owner)
    })
  }

  /** Resolves once the chat in front stands as it will stay, which two frames of one layout say, or once it left the front. */
  async function drawn(inFront: Accessor<boolean>): Promise<void> {
    const view = () => projects.front()?.view()
    await until(() => !inFront() || (view()?.drawable() ?? true))
    let before: string | undefined
    for (let frame = 0; frame < MOST_FRAMES_UNTIL_AT_REST && untrack(inFront); frame++) {
      await nextFrame()
      const layout = untrack(view)?.transcriptExtent()
      if (frame > 0 && layout === before) return
      before = layout
    }
  }

  /** The row that the preview is at, when it is that chat's and the chat itself is not under it already. */
  function coverOf(project: string, sessionId: string): PickerRow | undefined {
    const row = untrack(preview)
    if (row?.kind !== "session" && row?.kind !== "found") return undefined
    return row.project.id === project && row.chat.id === sessionId && !isFront(project, sessionId) ? row : undefined
  }

  /** Whether a key goes elsewhere while the project of the chat in front still starts, which can take minutes. */
  function leavesStart(key: KeyEvent): boolean {
    const command = deps.resolveKey(key)
    return command !== null && GOES_ELSEWHERE.has(command) && untrack(() => arrived() && projects.front()?.view()?.signals.catalogReady() === false)
  }

  /** Moves to another chat. What the person types meanwhile goes to it, and
   *  a move that does not arrive drops that. Rejects with why a chat cannot open. */
  function leaveFor(to: { readonly move: () => Promise<void>; readonly questionAt?: number | undefined; readonly arrived: Accessor<boolean>; readonly cover?: PickerRow | undefined; readonly takesInput: "on arrival" | "once open" }): Promise<void> {
    const own: Handoff = { arrived: to.arrived, cover: to.cover, questionAt: to.questionAt }
    setHandoff(own)
    const moving = to.move()
    const open = to.takesInput === "once open" ? moving : Promise.race([moving, until(to.arrived)])
    hold.until(open.then(nextFrame).then(() => untrack(to.arrived)), leavesStart)
    const end = (): void => { setHandoff((held) => held === own ? undefined : held) }
    void moving.then(() => own.cover && untrack(to.arrived) ? drawn(to.arrived) : undefined).then(end, end)
    return moving
  }

  function isFront(project: string, sessionId: string | undefined): boolean {
    const front = deps.front()
    return front.project === project && front.sessionId === sessionId
  }

  const openChat = (project: string, sessionId: string, title: string | undefined, openedAt?: number): Promise<void> => leaveFor({
    questionAt: openedAt,
    move: () => navigation.openChat(project, sessionId, title),
    arrived: () => isFront(project, sessionId),
    cover: coverOf(project, sessionId),
    takesInput: "once open",
  })

  /** Loads the list for an open. The keys wait until the list is there and never reach the message box. */
  function load(): Promise<SessionModalHook | undefined> {
    const loading = controller.load()
    hold.until(loading.then(nextFrame).then(isOpen))
    return loading
  }

  const [chatArea, setChatArea] = createSignal<Renderable>()
  // A link in the preview goes to its chat with the same press.
  const dismissal = createDrawerDismissal({ renderer, selectionDrag: deps.selectionDrag, dismiss: () => { if (isOpen() && handoff() === undefined) close() } })

  /** The lines that the list takes: the whole height beside the chat, a share of it above one. */
  const listRows = (ui: LoadedList) => beside() ? dimensions().height : ui.code.rowsAboveChat(ui.drawn, columns(), dimensions().height)

  /** The preview, over the chat in front, which stays laid out under it. One
   *  pane serves both places, so a resize between them only moves it. */
  function Preview(props: { readonly ui: LoadedList; readonly row: PickerRow }): JSX.Element {
    const { SessionReadingPane } = untrack(() => props.ui.code)
    // The list above it goes first when its chat opens.
    const top = () => beside() || !isOpen() ? HEADER_ROWS : listRows(props.ui)
    const rows = () => Math.max(1, dimensions().height - top())
    return (
      <OpaqueBox position="absolute" top={top()} left={chat().left} width={chat().width} height={rows()} zIndex={DRAWER_Z_INDEX - 1} {...(beside() ? dismissal.handlers : {})}>
        <TerminalSizeScope value={free}>
          <box position="absolute" top={0} left={free().left - chat().left} width={free().width} height={rows()}>
            <SessionReadingPane list={props.ui.list} row={props.row} onMessagesOf={setMessagesOf} width={free().width} height={rows()} compact={!beside()}
              frontProject={deps.front().project} showThinking={settings()?.showThinking ?? false} diffColors={() => settings()?.diffColors ?? "theme"}
              onFollowLink={(project, uri) => { projects.find(project)?.view()?.followLink(uri) }} />
          </box>
        </TerminalSizeScope>
      </OpaqueBox>
    )
  }

  /** The list, which lies over the chat while it moves. A click in it is no click beside it. */
  function Column(props: { readonly ui: LoadedList; readonly shown: number }): JSX.Element {
    const { SessionListColumn } = untrack(() => props.ui.code)
    return (
      <box position="absolute" top={0} left={side() === "left" ? props.shown - columns() : dimensions().width - props.shown} width={columns()} height={listRows(props.ui)} zIndex={DRAWER_Z_INDEX}
        onMouseDown={(event) => { event.stopPropagation() }} onMouseUp={(event) => { event.stopPropagation() }}>
        <SessionListColumn list={props.ui.drawn} width={columns()} height={listRows(props.ui)} />
      </box>
    )
  }

  /** What the terminal draws over the chat while the list is open or moves. */
  function Drawer(): JSX.Element {
    return (
      <Show when={loaded()}>{(ui) => <>
        <Show when={beside() && isOpen()}><dismissal.Shield under={chatArea()} left={chat().left} width={chat().width} height={dimensions().height} zIndex={DRAWER_Z_INDEX - 2} /></Show>
        <Show when={preview()}>{(row) => <Preview ui={ui()} row={row()} />}</Show>
        <Show when={slide.shown() > 0}><Column ui={ui()} shown={slide.shown()} /></Show>
      </>}</Show>
    )
  }

  return {
    async pinFront() {
      const { project, sessionId } = deps.front()
      if (sessionId !== undefined) (await controller.load())?.togglePin(project, sessionId)
    },
    load, isOpen, chat, openChat, Drawer, coversFront, setChatArea,
    questionAt: () => arrived() ? handoff()?.questionAt : questionAt(),
    // The dock can close before the reply. A late refusal must not undo a newer answer.
    questionSubmitted(openedAt: number) {
      const submitted = { ...deps.front(), openedAt }
      questionReturn = submitted
      return () => { if (questionReturn === submitted) questionReturn = undefined }
    },
    /** The arrow that opens the list, which points to its side. */
    openingArrow: side,
    /** Whether the person is not at the chat in front: something else covers it,
     *  or the cursor of the list only passes its tab. The list stays open until
     *  the chat that opens is in front, and its preview is that chat. */
    hidesFront: () => isOpen() && (coversFront() || looksElsewhere() || browses()),
    /** Whether the preview of another chat shows, whose readings the header does not have. */
    previews: () => beside() && preview() !== undefined,
  }
}
