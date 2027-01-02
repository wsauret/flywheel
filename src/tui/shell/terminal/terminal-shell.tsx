/** @jsxImportSource @opentui/solid */
import { useKeyboard, usePaste, useRenderer } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, mapArray, onCleanup, onMount, Show } from "solid-js"
import { OverlayHost, useOverlay } from "@tui/components/modal/modal"
import { useQuestionInput } from "../question/question-input.js"
import { ToastDisplay } from "@tui/components/notices/toast-display"
import { presentKeymapIssues, useKeymap } from "@tui/context/keymap"
import { TerminalSizeScope, useTerminalSize } from "@tui/context/terminal-size.js"
import { useTheme } from "@tui/context/theme"
import { useTickPool } from "@tui/context/tick-pool-context"
import { createProjectToast, useToast } from "@tui/context/toast"

import type { AccountProjects } from "../../../protocol/client/projects/account-projects-reader.js"
import { configStatusText } from "../../../protocol/settings/config-problem-copy.js"
import { isUntitledSession } from "../../../protocol/runtime/untitled-session.js"
import { startupTrace, traceShellMount } from "../../../infra/diagnostics/startup-trace.js"
import { LAUNCH_STATE_VERSION } from "../../../infra/update/distribution/launch-state.js"
import { HEADER_ROWS } from "../../components/chrome/header-layout.js"
import { useCopySelection } from "../../components/use-copy-selection.js"
import { createAsyncReporter, createToastPresenter } from "../../context/toast-presenter.js"
import { createTerminalBackground } from "../../hooks/create-terminal-background.js"
import { startWhenReady } from "../../hooks/state/start-when-ready.js"
import { createTerminalPresence } from "../../hooks/foreground/create-terminal-presence.js"
import { createTranscriptSelectionDrag } from "../../hooks/transcript/create-transcript-selection-drag.js"
import { exitTUI, registerPreExitCleanup, setLaunchStateCapture } from "../../terminal/exit.js"
import { createTerminalReports } from "../../terminal/terminal-reports.js"
import type { NativeOutput } from "../../terminal/terminal-writer.js"
import { createKeyboardHandler } from "../create-keyboard-handler.js"
import { HEADER_MARGIN, ShellHeader } from "../shell-header.js"
import { ProjectArea, type ProjectShellHost } from "./project-shell.js"
import { createChatHops } from "./chat-hops.js"
import { createInputHold } from "./input-hold.js"
import { createListConnections } from "./list-connections.js"
import { createSessionDrawer } from "./session-drawer.js"
import { countNeedsYou, reportedNeeds } from "./terminal-attention.js"
import { createTerminalChats, type TerminalFeed } from "./terminal-chats.js"
import { createTerminalNavigation } from "./terminal-navigation.js"
import { createTerminalProjectsView } from "./terminal-projects-view.js"
import type { TerminalProjects } from "./terminal-projects.js"

/** The window title of a chat with no title of its own. */
const TERMINAL_TITLE_BASE = "flywheel"

/** What a terminal owns once, whatever project the chat in front belongs to
 *  (ARCH-PROTOCOL-082): the frame, the tab bar, the keys and pastes, the
 *  title, presence, pages and status, the toasts, and the restart place. Each
 *  project's own part is its `ProjectArea`. */
export function TerminalShell(props: Pick<ProjectShellHost, "directories" | "appVersion" | "launcher" | "clipboard" | "settingsOperations"> & {
  readonly projects: TerminalProjects
  /** The account feed. Absent for a terminal on another machine. */
  readonly feed: TerminalFeed | undefined
  /** Every project of this machine and the acts on them. Absent for a terminal on another machine. */
  readonly accountProjects: AccountProjects | undefined
  readonly terminalWriter: NativeOutput
}) {
  startupTrace("flywheel shell setup start")
  const renderer = useRenderer()
  const themeContext = useTheme()
  const dimensions = useTerminalSize()
  const overlay = useOverlay()
  const questionInput = useQuestionInput()
  const toast = useToast()
  const { keymap } = useKeymap()
  /* eslint-disable solid/reactivity -- the props are static for the terminal's lifetime, set once from the composition root */
  const { projects, terminalWriter } = props
  const { places, tabs } = projects
  const openTabs = createMemo(() => tabs().length)
  const frontView = createMemo(() => projects.front()?.view())
  const navigation = createTerminalNavigation(projects, (id) => {
    const project = projects.ensure(id)
    return createProjectToast(toast, { name: project.name, inFront: project.place.isFront }).show
  })
  const [drawn, setDrawn] = createSignal(false)
  // A view that failed has nothing left to wait for, and neither has a project that cannot open.
  const frontSettled = () => { const signals = frontView()?.signals; return signals === undefined || signals.catalogReady() || signals.runtimeHealth().kind === "faulted" }
  const chats = createTerminalChats({ feed: props.feed, connected: projects.projects, ready: () => drawn() && frontSettled() })
  const headerTabs = createMemo(() => {
    const all = tabs()
    if (!all.some((tab) => tab.project !== all[0]?.project)) return all
    // Only visible cells read the feed. A feed update never reflows the tabs.
    return all.map((tab) => ({ ...tab, get colorSlot() { return chats.find(tab.project)?.colorSlot } }))
  })
  // The feed ends with the exit, before the renderer goes.
  onCleanup(registerPreExitCleanup(async () => { chats.close() }))
  const front = createMemo(() => {
    const { project, target } = places.front()
    return { project, sessionId: target?.kind === "session" ? target.sessionId : undefined }
  })
  const needsYouCount = createMemo(() => countNeedsYou(chats.needing(), front()))
  const connections = createListConnections({ connect: projects.connect, look: chats.look, find: projects.find, attended: chats.attended })

  // Terminal.app (or the Compatible rendering setting): transparent base
  // cells + OSC 11 render theme-colored with native-drawn connected borders.
  // Other terminals get the theme background painted per cell by the root
  // box below, and the hook restores their own default background.
  createTerminalBackground(terminalWriter)
  const wallTick = useTickPool().createSharedTick(1000, () => true)
  const now = createMemo(() => { wallTick(); return Date.now() })
  const copySelection = useCopySelection(props.clipboard)
  const selectionDrag = createTranscriptSelectionDrag(renderer)
  const report = createAsyncReporter(toast.show)
  const hold = createInputHold(renderer.keyInput)
  // A held key counts from its press, however long the chat before it took to open.
  const hops = createChatHops({ places, chats, showToast: toast.show, now: hold.inputAt, passing: () => drawer.isOpen(), open: (...args) => report(() => drawer.openChat(...args)) })
  const accountProjects = props.accountProjects && { ...props.accountProjects, request: followJoins(props.accountProjects.request) }
  const drawer = createSessionDrawer({ userDataRoot: props.directories.userDataRoot, renderer, dimensions, modal: overlay.dialog, projects, chats, connections, navigation, front, now, toast, offers: accountProjects?.offers, projectAct: accountProjects?.request, clipboard: props.clipboard, hold, selectionDrag, resolveKey: keymap.resolve, hops })
  const projectsView = accountProjects && createTerminalProjectsView({ modal: overlay.dialog, projects: accountProjects, accountHome: props.directories.accountHome, navigation, addProject: () => { report(async () => (await drawer.load())?.openAddProject()) }, now, toast })
  /** Shows the tabs of a project that joined another one as those of that one. The
   *  person who connected them from the question then sees the earlier chats. */
  function followJoins(request: AccountProjects["request"]): AccountProjects["request"] {
    return async (act) => {
      const movePins = act.kind === "connect" || act.kind === "place"
        ? (await import("../../hooks/overlays/modals/session/create-session-pins.js")).createSessionPins({ userDataRoot: props.directories.userDataRoot, showToast: toast.show }).prepareJoin()
        : undefined
      const answer = await request(act)
      if (answer.kind !== "done" || answer.joined === undefined || answer.project === undefined) return answer
      await movePins?.(answer.joined, answer.project)
      hops.continueAs(answer.joined, answer.project)
      const shown = projects.find(answer.joined)
      if (shown === undefined) return answer
      projects.continueAs(answer.joined, answer.project)
      if (act.kind === "connect") void drawer.load().then((list) => list?.openSessionsModal())
      return answer
    }
  }
  // A dialog and a viewer belong to the project that opened them. The Sessions list and the Projects view belong to the terminal.
  places.onLeave(() => {
    overlay.viewer.clear()
    if (!drawer.isOpen() && !projectsView?.current()?.isOpen()) overlay.dialog.clear()
  })
  // The projects behind connect after the first frame, so they never delay it.
  const afterFrame = (): void => { renderer.off("frame", afterFrame); setDrawn(true); projects.connectHanded() }
  renderer.on("frame", afterFrame)
  onCleanup(() => renderer.off("frame", afterFrame))

  // An untitled session shows the base title until a real title arrives.
  createEffect(() => {
    const title = frontView()?.signals.foregroundSummary()?.title ?? ""
    if (!renderer.isDestroyed) renderer.setTerminalTitle(title && !isUntitledSession(title) ? title : TERMINAL_TITLE_BASE)
  })
  onCleanup(() => { if (!renderer.isDestroyed) renderer.setTerminalTitle("") })

  const { handleKey } = createKeyboardHandler({
    keymap, exit: exitTUI, overlay, questionInput, navigation,
    front: () => frontView()?.keys,
    chats: { pin: () => report(drawer.pinFront), last: hops.lastChat, nextNeedsYou: hops.nextNeedsYou },
    openingArrow: drawer.openingArrow,
    newChat: () => report(navigation.newChatInFront),
    openSessions: () => report(async () => { (await drawer.load())?.openSessionsModal() }),
  })
  useKeyboard((event) => { if (!hold.take(event)) handleKey(event) })
  // Bracketed paste is one event, not keys. It goes to the open overlay, such
  // as the field for an API key, then to a pending question, whose form hides
  // the prompt, then to the find bar while it holds the keys. A paste that no
  // one takes falls through to the prompt that holds the focus.
  usePaste((event) => {
    if (hold.take(event)) return
    const text = new TextDecoder().decode(event.bytes)
    if (overlay.paste(text, event) || questionInput.paste(text) || !overlay.isOpen() && frontView()?.pasteIntoFind(text)) event.preventDefault()
  })

  createTerminalPresence({
    renderer,
    clients: createMemo(() => projects.projects().map((project) => project.appService)),
    frontChat: () => {
      // What the person cannot see, they are not at.
      if (drawer.hidesFront()) return undefined
      const { project, target } = places.front()
      const client = projects.find(project)?.appService
      return client === undefined || target?.kind !== "session" ? undefined : { client, sessionId: target.sessionId }
    },
    multiplexed: Boolean(process.env.TMUX || process.env.STY),
  })
  // Another window that has a project open reports for it. The service counts
  // a connection of the Sessions list as a window, so this terminal reports
  // while its own connection is the only reason for that. One that the list
  // made beside another window leaves the reports to that window.
  const reportsFor = (id: string): boolean => projects.projects().some((project) => project.id === id) || connections.holdsAlone(id) || !chats.attended(id)
  const detectTerminalStatus = createTerminalReports({
    output: terminalWriter, renderer, tabs,
    desktopOnly: () => frontView()?.desktopOnly(),
    needsYou: (accepts) => reportedNeeds(chats.needing().filter(({ id }) => reportsFor(id)), accepts),
    // One entry for as long as a project pages from its own connection: a new
    // one would drop a page whose title is still being read.
    live: createMemo(mapArray(() => { const own = new Set(chats.unlisted()); return projects.projects().filter((project) => own.has(project.id)) }, (project) => {
      const signals = () => project.view()?.signals
      return { id: project.id, client: project.appService, name: project.name, inFront: project.place.isFront, listed: (id: string) => signals()?.listed(id) ?? false, row: (sessionId: string) => signals()?.sessionRow(sessionId), paging: createMemo(() => signals()?.desktopPaging() ?? false) }
    })),
    feed: {
      observe: chats.observe,
      pagedProject(id) {
        const changed = chats.find(id)
        if (changed === undefined || !reportsFor(id)) return undefined
        // A project with no view here has no settings here, so the ones of the project in front hold.
        return { id, name: changed.label, needing: changed.needing, inFront: () => places.frontProject() === id, paging: () => (projects.find(id)?.view() ?? frontView())?.signals.desktopPaging() ?? false }
      },
    },
  })

  startWhenReady(drawn, detectTerminalStatus)

  const configToasts = createToastPresenter(toast.show)
  // The fault that each project showed when it was in front. Only its repair
  // lets the same words show again for it, so a visit to another project does not.
  const shownFaults = new Map<string, string>()
  createEffect(() => {
    // `projects.config` holds the settings of the project before while this one loads its own.
    const project = projects.front()
    const status = project?.runtimeConfig.view()?.status
    if (project === undefined || status === undefined) return
    if (status.kind === "valid") {
      if (shownFaults.delete(project.id)) configToasts.reset("config.invalid")
      return
    }
    const message = configStatusText(status)
    if (shownFaults.get(project.id) === message) return
    shownFaults.set(project.id, message)
    configToasts.present("config.invalid", { message, dedupeKey: `${project.id}\0${message}`, variant: status.kind === "disposed" ? "error" : "warning", duration: 15000 })
  })
  // Rejected [keybindings] overrides are actionable config mistakes; surface
  // them rather than silently falling back to defaults.
  presentKeymapIssues(configToasts)

  setLaunchStateCapture(() => ({
    version: LAUNCH_STATE_VERSION,
    front: places.frontProject(),
    tabs: tabs().flatMap(({ project, target, title }) => target.kind === "session" ? [{ project, sessionId: target.sessionId, title }] : []),
    places: projects.capture(),
    modal: overlay.route(),
  }))
  onCleanup(() => setLaunchStateCapture(null))
  onMount(() => { traceShellMount(renderer) })

  const host: ProjectShellHost = {
    navigation, tabs, openTabs, needsYouCount, sessionList: drawer, projectsView, projectAct: accountProjects?.request, now, drawn, selectionDrag,
    directories: props.directories, appVersion: props.appVersion, launcher: props.launcher, clipboard: props.clipboard, settingsOperations: props.settingsOperations,
  }
  /* eslint-enable solid/reactivity */
  // The readings belong to the chat in front, so a preview shows without them.
  const readings = () => drawer.previews() ? undefined : frontView()
  // The header measures its readings again every second. Only a changed width lays the tabs out and draws them again.
  const tabsColumns = createMemo(() => readings()?.tabsColumns() ?? Math.max(0, drawer.chat().width - 2 * HEADER_MARGIN))

  return (
    <>
    <box width={dimensions().width} height={dimensions().height} overflow="hidden" backgroundColor={themeContext.baseBackground}
      // A press anywhere but the find bar hands the keys back to the prompt;
      // the bar stays open.
      onMouseDown={(event) => { frontView()?.blurFind(); selectionDrag.onMouseDown(event) }}
      onMouseDrag={selectionDrag.onMouseDrag}
      onMouseUp={() => { selectionDrag.onMouseUp(); return copySelection() }}>
      <TerminalSizeScope value={drawer.chat}>
      <box ref={drawer.setChatArea} position="absolute" top={0} left={drawer.chat().left} width={drawer.chat().width} height={dimensions().height} flexDirection="column">
        <ShellHeader tabs={headerTabs} tabsColumns={tabsColumns} onActivate={navigation.showTab} onNewTab={() => report(() => navigation.newChat(places.frontProject()))} onReorder={places.reorder}>
          <Show when={readings()} keyed>{(view) => <view.Readings />}</Show>
        </ShellHeader>
        <For each={projects.projects()}>{(project) => <ProjectArea project={project} host={host} />}</For>
        <ToastDisplay left={drawer.chat().left} headerHeight={overlay.isOpen() && !drawer.isOpen() ? 0 : HEADER_ROWS} />
      </box>
      </TerminalSizeScope>
      <drawer.Drawer />
    </box>
    <box position="absolute" top={0} left={drawer.chat().left} zIndex={3000}>
      <TerminalSizeScope value={drawer.chat}>
      <Show when={frontView()} keyed fallback={<OverlayHost clipboard={host.clipboard} />}>{(view) => <view.Overlays />}</Show>
      </TerminalSizeScope>
    </box>
    </>
  )
}
