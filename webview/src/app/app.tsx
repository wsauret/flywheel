import { currentOf } from "../../../src/protocol/runtime/reading.js"
import { batch, createEffect, createMemo, createSignal, ErrorBoundary, For, mergeProps, on, onCleanup, onMount, Show, type Component, type JSX } from "solid-js"

import { Dynamic } from "solid-js/web"
import { webModuleEnabled, type WebModule } from "../web-module.js"

import { PROJECT_OPEN_MUTATIONS } from "../../../src/protocol/modules.js"
import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import { createSurfaceOpener, type CaptureSurfaceOpener, type SurfaceOpening } from "../../../src/protocol/client/commands/surface-presentation.js"
import type { ClientActions } from "../client/actions.js"
import { actionKey } from "../client/action-key.js"
import type { ReadingPlaces } from "../client/reading/reading-place.js"
import type { SessionView, Workspace } from "../client/session/session-state.js"
import { summaryOf } from "../client/session/view-state.js"
import { followPresence } from "../client/session/navigation/presence.js"
import { createDesktopPager } from "../client/notifications/desktop-pager.js"
import type { ClientCommand, ClientSheetId } from "../../../src/protocol/client/host/host-contract.js"
import { KERNEL_COMMAND_NAMES } from "../../../src/protocol/commands/command-names.js"
import { SheetOrigin } from "./sheets/sheet.js"
import { createWebSurfaces } from "./sheets/commands/surfaces.js"
import type { ClientHost } from "../host.js"
import type { ModuleId } from "../../../src/protocol/runtime/module-ids.js"
import { describeFailure } from "../client/format/failure-message.js"
import { ClientContext, ClientExtensionsProvider, type ClientContextValue, type PromptRequest } from "./client-context.js"
import { createConfirmationQueue } from "./dialogs/confirmation-queue.js"
import { observeLoginQuestions } from "./dialogs/login-question.js"
import type { ComposerHandle } from "./composer/composer.js"
import { ConversationBody } from "./composer/conversation-body.js"
import { BackgroundNotice, RuntimeFaultNotice } from "./toolbar/runtime-notices.js"
import { FileViewer } from "./files/file-viewer.js"
import type { FileLink } from "./files/linked-file.js"
import { FindBar } from "./transcript/reading/find-bar.js"
import { FindProvider } from "./transcript/reading/find-target.js"
import { createShownTheme } from "../client/reading/shown-theme.js"
import { createThemeStyle } from "./sheets/settings/theme-style.js"
import { ConfirmDialog, PromptDialog, Toasts, type Toast } from "./dialogs/dialogs.js"
import { PersistentPane } from "./screens/persistent-pane.js"
import { createRailArrangement } from "./screens/rail-layout.js"
import { agentMoveFor, chordFor } from "./sheets/shortcuts/shortcuts.js"
import { createModuleHostPresence } from "./screens/module-host-presence.js"
import { SessionRail } from "./sessions/session-rail.js"
import { AccountArrival } from "./sessions/placement/account-arrival.js"
import { createAccountSessions } from "../client/session/account/account-sessions.js"
import { createWorkspaceNavigation } from "./screens/workspace-navigation.js"
import type { ChildPanel } from "./child-panel/child-panel.js"
import { ChildPanelSurface, type ViewSurfaces } from "./child-panel/child-panel-surface.js"
import { keepRowFocus } from "./controls/row-focus.js"
import { dismissKeyboardOutside } from "./controls/keyboard-dismissal.js"
import { createPaintedFrame } from "../client/reading/painted-frame.js"
import { SessionNotices } from "./sessions/session-notices.js"
import { SessionsScreen } from "./sessions/sessions-screen.js"
import { createAgentsTab } from "../client/reading/agents-tab.js"
import { BackgroundSheet } from "./sheets/workspace/background-sheet.js"
import { CapabilitiesSheet } from "./sheets/settings/capabilities-sheet.js"
import { CommandsSheet } from "./sheets/commands/commands-sheet.js"
import { ModelSheet } from "./sheets/models/model-sheet.js"
import { ModelsSheet } from "./sheets/models/models-sheet.js"
import { ProfilesSheet } from "./sheets/providers/profiles-sheet.js"
import { ProviderModelsSheet } from "./sheets/providers/provider-models-sheet.js"
import { ProvidersSheet } from "./sheets/providers/providers-sheet.js"
import { SessionsSheet } from "./sessions/sessions-sheet.js"
import { SettingsSheet } from "./sheets/settings/settings-sheet.js"
import { ShortcutsSheet } from "./sheets/shortcuts/shortcuts-sheet.js"
import { StatusSheet } from "./sheets/workspace/status-sheet.js"
import { NeedsProviderStage, StartingStage } from "./screens/stages.js"
import { createHeaderRows } from "./toolbar/readings/header-rows.js"
import { Toolbar } from "./toolbar/toolbar.js"
import { ModuleStrips } from "./screens/module-strips.js"
import "../styles/tokens.css"
import "../styles/base.css"
import "../styles/app.css"
import type { PromptOwner } from "./composer/prompt-owner.js"
import { createComposerReturns } from "../../../src/protocol/client/chat/composer-returns.js"

/** The width at which the session list stops being a screen and becomes a
 *  rail. The same threshold the stylesheet's container query uses; the script
 *  needs it too, because which surface opens the list is a decision, not a
 *  style. */
const WIDE_PX = 640

/** How long a transient message stays up. Long enough to read a sentence, short
 *  enough that a burst of them does not wall off the transcript. */
const TOAST_MS = 6_000

/** Whether keys pressed at `target` type into a text field. */
function typingTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("input, textarea, select, [contenteditable]") !== null
}

export interface AppProps {
  readonly exit: () => void
  readonly leaveProject?: (commit: () => void, cancelled?: AbortSignal) => Promise<void>
  readonly prompts: PromptOwner
  /** The subagent that stands beside its parent session. */
  readonly panel: ChildPanel
  /** The center's composer is on the page, so the page can show the input it took over. */
  readonly onComposer?: () => void
  readonly host: ClientHost
  readonly session: SessionView
  readonly connection: RuntimeConnection
  readonly connectPreview?: ClientContextValue["connectPreview"]
  readonly actions: ClientActions
  readonly readingPlaces: ReadingPlaces
  /** Hears the chat on screen where the client has screens, or undefined for
   *  the list. */
  readonly onShownChat?: (sessionId: string | undefined) => void
  readonly onCommand: (listener: (command: ClientCommand) => void) => () => void
  readonly onReport: (listener: (severity: "info" | "warning", message: string) => void) => () => void
  readonly onCaptureSurfaceOpener: (listener: CaptureSurfaceOpener) => () => void
  /** The modules this client renders, from the registry the entry composes. */
  readonly modules: readonly WebModule[]
}

/** The client's root.
 *
 *  It owns the one reactive frame the components read, the overlays (sheets,
 *  dialogs, toasts), the container-width decision, and the host command
 *  routing. It renders what the session view settled and nothing it derived on
 *  its own: ordering, recovery, and session state arrive settled. */
export function App(props: AppProps) {
  const lifetime = new AbortController()
  const { prompts, panel } = props
  const composerReturns = createComposerReturns({
    client: props.connection,
    submissions: () => props.session.workspace.submissions,
    append: (sessionId, item) => { props.session.workspace.drafts.append(sessionId, item.input, "\n\n"); report("info", `${item.sourceName} finished. Its unread message is in the transcript and composer of the session that started it.`) },
    report: (message) => report("warning", message),
  })
  onCleanup(composerReturns.dispose)
  onCleanup(props.session.workspace.onTranscriptChange(composerReturns.observe))
  onMount(() => {
    createEffect(() => { const id = state().rootSessionId; composerReturns.own(id ? [id] : []) })
  })
  const [attention, setAttention] = createSignal<{ readonly sessionId: string; readonly sequence: number } | undefined>(props.host.initialAtNewest && props.host.initialSessionId ? { sessionId: props.host.initialSessionId, sequence: 1 } : undefined)
  const keyboardDismissal = dismissKeyboardOutside()
  onCleanup(() => lifetime.abort())
  const state = createPaintedFrame(props.session, () => { publishSummary() })
  const accountHost = props.host.capabilities.account
  const account = accountHost && createAccountSessions(accountHost, props.host.initialAccountTarget)
  if (account) onCleanup(props.actions.onPlaceChosen(account.stay))
  const themeStyle = createThemeStyle(createShownTheme(() => state().settings), !!account)
  // The host paints a status bar or a title from this. Published from the same
  // frame the components render, never diffed and never from a separate
  // listener, because the host's own state is a projection of the client's and
  // must never lag it or run ahead of it.
  function publishSummary(): void {
    const frame = state()
    props.host.onSummary?.({
      health: frame.health,
      ready: frame.stage !== "starting",
      sessionId: frame.sessionId,
      rootSessionId: frame.rootSessionId,
      sessionTitle: summaryOf(frame, frame.sessionId)?.title,
      executionCwd: frame.executionCwd,
      activity: frame.activity,
      busy: frame.busy,
      budget: frame.budget,
      hasUsableProvider: frame.stage !== "needs_provider",
      providers: frame.providers,
      ...(frame.settings?.moduleIds === undefined ? {} : { moduleIds: frame.settings.moduleIds }),
      needsYou: account?.needsYou() ?? frame.needsYou.count,
    })
  }
  publishSummary()
  if (account) createEffect(on(account.needsYou, publishSummary, { defer: true }))

  // Find is a pane-level surface: one bar, opened by chord or command, and
  // the one block it last landed on for the transcript to light. An opening
  // with a query starts a new search; one without keeps the bar as it is.
  const [finding, setFinding] = createSignal<{ readonly query: string } | undefined>()
  const openFind = (query?: string): void => { setFinding((current) => (query === undefined ? current ?? { query: "" } : { query })) }
  const [fileLink, setFileLink] = createSignal<FileLink | undefined>()
  // A second tap on the same hit must land again after scrolling or folding.
  const [markedBlock, setMarkedBlock] = createSignal<string | undefined>(undefined, { equals: false })
  let composer: ComposerHandle | undefined
  const closeFind = (): void => { setFinding(undefined); composer?.focus() }

  const [wide, setWide] = createSignal(false)
  const [workspaceFits, setWorkspaceFits] = createSignal(false)
  let root: HTMLDivElement | undefined
  let pane: HTMLDivElement | undefined
  let workspaceFit: HTMLDivElement | undefined
  onMount(() => {
    if (!root || !pane || !workspaceFit) return
    const observer = new ResizeObserver(() => {
      setWide(root!.clientWidth >= WIDE_PX)
      // Sum both columns so opening the panel cannot change its own admission.
      const available = pane!.getBoundingClientRect().width + (root!.querySelector(".workspace-panel")?.getBoundingClientRect().width ?? 0)
      setWorkspaceFits(available >= workspaceFit!.getBoundingClientRect().width)
    })
    observer.observe(root)
    observer.observe(pane)
    observer.observe(workspaceFit)
    onCleanup(() => observer.disconnect())
  })

  const { layout: rail, arrange: arrangeRail, toggle: toggleRail, resize: resizeRail } = createRailArrangement(() => root)
  // The chords the shell answers from anywhere, read off the one table the
  // shortcuts sheet lists. A chord lands wherever the keyboard is, sheet or
  // composer included, because none of them types a character.
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const shortcut = chordFor(event, navigator.platform)
      if (shortcut === undefined || (shortcut.wide && !wide())) return
      event.preventDefault()
      // VS Code forwards each key that reaches the window of its webview to its own keybindings, also a prevented one.
      event.stopPropagation()
      if (shortcut.chord === "b") toggleRail()
      else if (shortcut.chord === "k") openSheet("sessions")
      else if (shortcut.chord === "/") openSheet("shortcuts")
      else if (shortcut.chord === "f") prompts.view()?.openFind()
    }
    document.addEventListener("keydown", onKeyDown)
    onCleanup(() => document.removeEventListener("keydown", onKeyDown))
  })

  const { stage: hostStage, placement, reach, stack } = createModuleHostPresence(
    props.modules, props.host, () => state().settings?.moduleIds,
    (module, error) => report("warning", `The ${module.id} module could not show its host: ${describeFailure(error)}`),
    {
      selection: {
        addressed: props.host.initialSessionId,
        selectedSessionId: () => state().sessionId,
        selectSession: props.actions.selectSession,
        // Back returns to the view that the open session was opened from.
        parentSessionId: (sessionId) => sessionId === state().sessionId ? state().parentSessionId : summaryOf(state(), sessionId)?.parentSessionId,
        shown: props.onShownChat,
      },
      appeared: () => { props.connection.appeared() },
    },
  )
  createEffect(() => {
    const current = stack()
    if (current && root) onCleanup(current.bindSwipe(root))
  })

  const canDock = () => wide() && workspaceFits() && stack() === undefined
  const navigation = createWorkspaceNavigation(canDock)
  onCleanup(panel.onGone(navigation.closePanel))
  const sheet = navigation.sheet
  let surfaceIntent = 0
  /** The client of the view that opened the page's sheets, whose session they act on. */
  let sheetClient = (): ClientContextValue => context
  const closeSheet = () => {
    // The top trap restores its origin's inert state before the origin
    // returns focus to the composer.
    const closeOrigin = !moduleSheet() || sheet() === "settings"
    setModuleSheet(undefined)
    if (closeOrigin) navigation.closeSheet()
  }
  const confirmations = createConfirmationQueue()
  const confirmRequest = confirmations.current
  const [promptRequest, setPromptRequest] = createSignal<{ readonly request: PromptRequest; readonly settle: (value: string | undefined) => void } | undefined>(undefined)
  const [toasts, setToasts] = createSignal<readonly Toast[]>([])
  let nextToast = 1
  const dismissToast = (id: number) => setToasts((current) => current.filter((toast) => toast.id !== id))
  const report: ClientContextValue["report"] = (severity, message, replaceKey) => {
    const id = nextToast++
    setToasts((current) => {
      const kept = replaceKey === undefined ? current : current.filter(toast => toast.replaceKey !== replaceKey)
      return [...kept, { id, severity, message, replaceKey }]
    })
    setTimeout(() => dismissToast(id), TOAST_MS)
  }
  onCleanup(props.onReport(report))

  // The surfaces a runtime command outcome can open, by the id the runtime
  // names: the client's own sheets plus every registered module surface. A
  // module sheet mounts where the kernel sheets do; a module focus is the
  // module's own to open.
  const [moduleSheet, setModuleSheet] = createSignal<{ readonly client: () => ClientContextValue; readonly moduleId?: ModuleId; readonly sheet: Component<{ readonly argument?: string }>; readonly argument?: string }>()
  /** The sheets and surfaces as the view of `session` opens them, which `client` belongs to.
   *  Every surface a command names opens through the one table, whether a
   *  menu entry, a typed token, a host palette command, or a runtime outcome
   *  asked for it. */
  const surfacesOf = (client: () => ClientContextValue, session: SessionView): ViewSurfaces => {
    const openSheet: ClientContextValue["openSheet"] = (next, focus) => {
      surfaceIntent++
      // On the phone the list is a screen, not a sheet.
      if (next === "sessions" && stack() && !(wide() && rail().collapsed)) { closeSheet(); stack()?.showSessions(); return }
      setModuleSheet(undefined)
      sheetClient = client
      navigation.open(next, focus)
      if (next === "background" || next === "status") panel.close()
    }
    const openLocalSheet = (component: Component<{ readonly argument?: string }>, moduleId?: ModuleId, argument?: string) => {
      surfaceIntent++
      if (sheet() !== "settings") navigation.clearModal()
      setModuleSheet({ client, moduleId, sheet: component, argument })
    }
    const surface = createWebSurfaces(client, new Map(props.modules.flatMap((module: WebModule) => (module.surfaces ?? []).map(entry => {
      const workspace = "workspace" in entry ? { moduleId: module.id, workspace: entry.workspace } : undefined
      return [entry.id, {
        refusal: "refusal" in entry ? entry.refusal : undefined,
        open: (opening?: SurfaceOpening) => {
          if (!webModuleEnabled(module.id, state().settings?.moduleIds)) return
          if ("sheet" in entry) openLocalSheet(entry.sheet, module.id, opening?.argument)
          else if ("open" in entry) { surfaceIntent++; entry.open() }
          else if (workspace) {
            surfaceIntent++
            setModuleSheet(undefined)
            navigation.open(workspace)
            panel.close()
          }
        },
      }] as const
    }))))
    const openSurface = (id: string, opening?: SurfaceOpening) => surface(id)?.open(opening)
    return {
      openSheet, openLocalSheet, surface, openSurface,
      captureSurfaceOpener: createSurfaceOpener({
        sessionId: () => session.sessionId,
        placement: () => session.navigationVersion,
        surfaces: () => [sheet(), moduleSheet(), navigation.workspace(), surfaceIntent],
        openSurface: (id, _isCurrent, opening) => openSurface(id, opening),
      }),
    }
  }
  createEffect(on(() => state().settings?.moduleIds, (moduleIds) => {
    const workspace = navigation.workspace()
    if (typeof workspace === "object" && !webModuleEnabled(workspace.moduleId, moduleIds)) navigation.closePanel()
    const current = moduleSheet()
    if (current?.moduleId !== undefined && !webModuleEnabled(current.moduleId, moduleIds)) setModuleSheet(undefined)
  }))
  const { captureSurfaceOpener, ...surfaces } = surfacesOf(() => context, props.session)
  const { openSheet, openSurface } = surfaces
  onCleanup(props.onCaptureSurfaceOpener(captureSurfaceOpener))

  const clients = props.modules.flatMap((module: WebModule) => module.createClient ? [module.createClient({
    state, connection: props.connection, actions: props.actions, session: props.session, report, confirm: confirmations.confirm,
    selectSession: props.actions.selectSession,
    openSheet: (component) => { navigation.clearModal(); setModuleSheet({ client: () => context, moduleId: module.id, sheet: component }) },
    closeSheet,
  })] : [])
  const coversConversation = () => clients.some(client => client.coversConversation())
  const conversationInput = () => clients.map(client => client.input()).find(input => input !== undefined)
  const provide = (index: number, children: () => import("solid-js").JSX.Element): import("solid-js").JSX.Element =>
    index === clients.length ? children() : clients[index]!.provide(() => provide(index + 1, children))
  // `[` and `]` move the agent view to the previous or next row while no
  // text field has focus, so they never take a typed bracket.
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const direction = agentMoveFor(event)
      if (direction === undefined || typingTarget(event.target) || !clients.some(client => client.move(direction))) return
      event.preventDefault()
    }
    document.addEventListener("keydown", onKeyDown)
    onCleanup(() => document.removeEventListener("keydown", onKeyDown))
  })

  const openLinked: ClientContextValue["openLinked"] = (sessionId, link) => {
    const current = stack()
    const kind = summaryOf(state(), sessionId)?.kind
    if (current) current.openChat(sessionId, link)
    // Only a child is in no list, so an unknown session is one. A link of the panel's own transcript stays in the panel.
    else if ((kind === undefined || kind === "subagent") && (canDock() || (link.parentSessionId !== undefined && link.parentSessionId === panel.child()))) panel.open(sessionId, link)
    else props.actions.selectSession(sessionId, link)
  }

  /** Shows the conversation of `sessionId` where a module place covers it. */
  const revealConversation = (sessionId: string): void => { for (const client of clients) client.reveal?.(sessionId) }

  const context: ClientContextValue = {
    signal: lifetime.signal,
    exit: props.exit,
    leaveProject: props.leaveProject,
    host: props.host,
    account,
    connection: props.connection,
    connectPreview: props.connectPreview,
    // Not a spread, which would freeze the getters of the actions.
    actions: mergeProps(props.actions, {
      openAround: (...[sessionId, target, mode]: Parameters<ClientActions["openAround"]>) => {
        // A hidden transcript has no layout to land in, so what covers it leaves before the landing.
        revealConversation(sessionId)
        return props.actions.openAround(sessionId, target, mode)
      },
    }),
    state,
    // Once the project is loaded, its outbox accepts messages even when
    // the relay stops listing the machine (PI-INTERACTION-024).
    submissionHeld: () => state().stage !== "ready",
    report,
    ...surfaces,
    closeSheet,
    agentsTab: createAgentsTab(),
    header: createHeaderRows({ state, actions: props.actions }),
    retryLoginQuestion: (questionId) => { loginQuestions.release(questionId) },
    sheetFocus: () => undefined,
    confirm: confirmations.confirm,
    prompt: (request, signal) => new Promise((settle) => {
      if (signal?.aborted) { settle(undefined); return }
      const finish = (value: string | undefined) => {
        signal?.removeEventListener("abort", cancel)
        setPromptRequest((current) => current?.settle === finish ? undefined : current)
        settle(value)
      }
      const cancel = () => finish(undefined)
      signal?.addEventListener("abort", cancel, { once: true })
      setPromptRequest({ request, settle: finish })
    }),
    focusComposer: () => prompts.prompt()?.focus(),
    insertText: (text) => prompts.prompt()?.insertText(text),
    recallLocal: (sessionId, entryId) => prompts.of(sessionId)?.recallLocal(entryId),
    openFind: (query) => prompts.view()?.openFind(query),
    openFileLink: setFileLink,
    openMentions: () => prompts.prompt()?.openMentions(),
    pickFiles: () => prompts.prompt()?.pickFiles(),
    modules: props.modules,
    openLinked,
    openChild: panel.child,
    markedBlock,
    markBlock: setMarkedBlock,
    readingPlaces: props.readingPlaces,
    session: props.session,
    attention,
    attendQuestion,
    get stack() { return stack() },
  }

  const loginQuestions = observeLoginQuestions({
    auth: () => currentOf(state().authStatus)?.value.auth,
    confirm: context.confirm,
    open: (question) => openSheet("providers", { kind: "reconnect-account", question }),
    decline: async (question) => { await props.connection.dispatch({ type: "auth.login.decline", providerId: question.providerId, loginQuestionId: question.questionId }) },
    failed: (cause) => report("warning", `Flywheel could not answer the login question: ${describeFailure(cause)}`),
  })

  /** Shows a session that something outside the page named, such as a host
   *  or a clicked notification: on the phone as the chat screen, elsewhere
   *  in the pane. A workflow shows its full-size card over its chat. */
  const openSession = (sessionId: string) => {
    const current = stack()
    if (current) current.openChat(sessionId)
    else props.actions.selectSession(sessionId)
  }
  /** Opens a session at its newest output, over the reader's place. The place
   *  moves first, so the open already reads the live end, and a chat that is
   *  on screen jumps there. */
  const openAtNewest = (sessionId: string) => {
    props.readingPlaces.keep(sessionId, { following: true })
    openSession(sessionId)
    setAttention((previous) => ({ sessionId, sequence: (previous?.sequence ?? 0) + 1 }))
  }
  /** Opens the session that asks and brings its question into view, over
   *  any module place that covers its conversation. */
  function attendQuestion(sessionId: string) {
    closeSheet()
    // As a sheet, the panel lies over the question.
    if (!canDock()) panel.close()
    setFinding(undefined)
    revealConversation(sessionId)
    openAtNewest(sessionId)
  }
  createDesktopPager({ state, notifier: props.session.workspace.desktopNotifier, row: props.session.workspace.row, connection: props.connection, attend: attendQuestion })
  onCleanup(props.onCommand((command) => {
    if (clients.some(client => client.command?.(command))) return
    switch (command.type) {
      case "focusComposer": prompts.prompt()?.focus(); return
      case "insertText": prompts.prompt()?.insertText(command.text); return
      case "openCommands": prompts.prompt()?.openCommands(); return
      case "send": props.actions.send(command.text); return
      case "newSession": props.actions.newSession(); return
      // A host names a session by id, from an address or a palette; one the
      // runtime does not list is nothing to select, not a transcript to open.
      case "selectSession":
        if (command.atNewest) openAtNewest(command.sessionId)
        else openSession(command.sessionId)
        return
      case "attendQuestion": attendQuestion(command.sessionId); return
      case "compact": props.actions.compact(); return
      case "interrupt": props.actions.interrupt(); return
      case "invokeCommand": props.actions.invokeCommand(command.id); return
      case "reconnect": props.actions.reconnect(); return
      case "openSheet": openSheet(command.sheet, command.focus); return
      case "openSurface": openSurface(command.surface); return
    }
  }))

  const hasProject = () => state().projectRoot !== undefined
  // On reattach, neither the displayed settings nor a pending paint belongs
  // to the new lane. Wait for its workspace read before acting on either.
  const [staleSettings, setStaleSettings] = createSignal<readonly Workspace["settings"][]>()
  onCleanup(props.connection.onLane(() => {
    setStaleSettings(previous => previous ? [state().settings, props.session.workspace.settings] : [])
  }))
  for (const { id, projectOpen } of PROJECT_OPEN_MUTATIONS) {
    const active = createMemo(() => {
      const settings = state().settings
      return hasProject() && staleSettings()?.includes(settings) === false && settings?.moduleIds.includes(id) === true
    })
    createEffect(on(active, enabled => {
      if (enabled) void props.connection.dispatch(projectOpen).catch(() => undefined)
    }))
  }

  /** The host's stage, when the pane shows it. With a known project it is
   *  advice for a runtime that does not answer, so it comes with the
   *  connection's fault notice: a presence report alone, such as during a
   *  short freeze of the machine, leaves the chat as it is. */
  const shownHostStage = () => hasProject() && state().health.kind === "healthy" ? undefined : hostStage()
  /** Restored waiting messages show their chat even before the first project snapshot. */
  const showConversation = () => hasProject() || (!shownHostStage() && state().localSubmissions.length > 0)

  // Do not replace an open sheet, or reopen setup after the person dismissed it.
  let offeredSetup = false
  createEffect(() => {
    if (offeredSetup || !hasProject() || state().stage !== "needs_provider") return
    if (moduleSheet() || (sheet() && sheet() !== "providers")) return
    offeredSetup = true
    if (!sheet()) openSheet("providers")
  })
  const viewError = () => {
    const module: WebModule | undefined = props.modules.find((entry: WebModule) => entry.viewError && webModuleEnabled(entry.id, state().settings?.moduleIds))
    return module?.viewError?.component
  }
  const HostStage = () => <ErrorBoundary fallback={(error: unknown) => {
    report("warning", `A module could not show its host: ${describeFailure(error)}`)
    return <Show when={viewError()} fallback={<div class="sheet-problem">This view is unavailable.</div>}>{(Fallback) => <Dynamic component={Fallback()} error={error} />}</Show>
  }}><Dynamic component={shownHostStage()} /></ErrorBoundary>
  const hasSessions = () => hasProject() || (account?.projects().length ?? 0) > 0
  const stacked = () => stack() !== undefined && !wide() && hasSessions()
  const listInFront = () => stacked() && stack()?.screen() === "sessions"
  const onThemeBackground = props.host.onThemeBackground
  if (onThemeBackground) {
    const background = createMemo(() => {
      const theme = themeStyle()
      return listInFront() ? theme?.["--fw-list-ground"] ?? "var(--fw-list-ground)" : theme?.["--fw-bg"]
    })
    createEffect(on(background, (value) => onThemeBackground(value)))
  }
  // The phone's list in front hides the chat it last showed, and a full
  // workflow card hides the transcript of the chat under it.
  followPresence({
    host: props.host,
    connection: props.connection,
    selected: () => state().sessionId,
    covered: () => coversConversation() || listInFront(),
    onDiagnostic: props.host.onDiagnostic ?? (() => {}),
  })
  const stackX = () => {
    const current = stack()
    if (!current) return undefined
    const drag = current.dragX()
    if (drag !== undefined) return `${drag}px`
    return current.screen() === "chat" ? "0px" : "100%"
  }

  const sheets = {
    sessions: SessionsSheet, capabilities: CapabilitiesSheet,
    model: ModelSheet, providers: ProvidersSheet, profiles: ProfilesSheet,
    models: ModelsSheet, "provider-models": ProviderModelsSheet, settings: () => <SettingsSheet suspended={navigation.dockedFromSettings()} />,
    commands: CommandsSheet, shortcuts: ShortcutsSheet,
  } satisfies { readonly [Id in Exclude<ClientSheetId, "status" | "background">]: Component }
  const workspacePlace = navigation.place(() => moduleSheet() !== undefined, { covers: () => panel.view() !== undefined, takesFocus: panel.takesFocus }, closeSheet)
  const childPlace = navigation.childPlace(() => moduleSheet() !== undefined, panel)
  /** Returns to what the panel showed before the child, and to the agents list when it was closed. */
  const leaveChild = () => batch(() => {
    if (panel.back()) return
    if (navigation.workspace() === undefined) navigation.open("background")
    panel.close()
  })
  /** The sheets that a view opened leave with it. */
  const endView = (client: ClientContextValue) => {
    if ((moduleSheet()?.client ?? sheetClient)() !== client) return
    setModuleSheet(undefined)
    navigation.clearModal()
    sheetClient = () => context
  }
  const origins = new Map<ClientSheetId, string>([
    ["settings", KERNEL_COMMAND_NAMES.settings], ["models", KERNEL_COMMAND_NAMES.model],
    ["model", KERNEL_COMMAND_NAMES.effort], ["providers", KERNEL_COMMAND_NAMES.auth],
    ["provider-models", KERNEL_COMMAND_NAMES.available],
  ])
  // Nested owners release the top focus trap first, even on Close (all pages).
  const sheetAt = (depth: number, parent?: ClientSheetId): JSX.Element => (
    <Show when={navigation.sheets()[depth]} keyed>{id => {
      const Surface = sheets[id]
      const client = sheetClient()
      const label = parent && origins.get(parent)
      const sheetFocus = createMemo(() => navigation.focus(id))
      return <>
        <ClientContext.Provider value={{ ...client, get stack() { return stack() }, sheetFocus }}>
          <SheetOrigin.Provider value={label ? { label, back: navigation.back } : undefined}>
            <Surface />
          </SheetOrigin.Provider>
        </ClientContext.Provider>
        {sheetAt(depth + 1, id)}
      </>
    }}</Show>
  )

  return (
    <ClientContext.Provider value={context}>
      <AccountArrival />
      <ClientExtensionsProvider value={clients}>
      {provide(0, () =>
      <div
        class="client"
        ref={(el) => { root = el; keepRowFocus(el) }}
        classList={{ wide: wide(), stack: stacked(), "list-in-front": listInFront(), dragging: stack()?.dragX() !== undefined, "standard-diffs": state().settings?.diffColors === "standard" }}
        data-theme={themeStyle()?.["--fw-bg"] ? "named" : undefined}
        style={{ ...themeStyle(), "--fw-stack-x": stackX(), "--fw-rail-width": rail().width === undefined ? undefined : `${rail().width}px` }}
        onPointerDown={keyboardDismissal.onPointerDown}
        onPointerUp={keyboardDismissal.onPointerUp}
        onPointerCancel={keyboardDismissal.onPointerCancel}
      >
        <For each={props.modules}>
          {(module: WebModule) => <Show when={webModuleEnabled(module.id, state().settings?.moduleIds) && module.notice}>{(Notice) =>
            <ErrorBoundary fallback={(error: unknown) => { report("warning", `A module could not show its host: ${describeFailure(error)}`); return null }}><Dynamic component={Notice()} visible={hasProject() && !moduleSheet()} /></ErrorBoundary>
          }</Show>}
        </For>
        <div class="client-content">
        <Show when={wide() && hasSessions() && !rail().collapsed}>
          <SessionRail />
          <div
            class="rail-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the session list"
            title="Drag to resize. Double-click to reset."
            onPointerDown={resizeRail}
            onDblClick={() => arrangeRail({ width: undefined })}
          />
        </Show>
        <Show when={stacked()}>
          <SessionsScreen />
        </Show>
        <div class="workspace-fit" ref={element => { workspaceFit = element }} aria-hidden="true" />
        <div class="pane" ref={element => { pane = element }} inert={listInFront() && stack()?.dragX() === undefined}>
          <PersistentPane
            active={showConversation()}
            takeover={
              <Show when={shownHostStage()} fallback={
                <Show when={state().stage === "needs_provider"} fallback={<StartingStage placement={placement()} />}>
                  <NeedsProviderStage />
                </Show>
              }><HostStage /></Show>
            }
          >
            <FindProvider>
              <ConversationBody
                register={(handle) => { composer = handle; prompts.register({ composer: handle, openFind, root: () => pane }); props.onComposer?.() }}
                input={conversationInput}
                transcriptHidden={coversConversation()}
                composerHidden={coversConversation() || conversationInput()?.hidden}
                phoneSelection={stack() !== undefined && (!stacked() || stack()?.screen() === "chat")}
                header={<>
                  <Toolbar nested={coversConversation() || conversationInput() !== undefined} wide={wide() && !rail().collapsed} rail={wide() ? { collapsed: rail().collapsed, toggle: toggleRail } : undefined} />
                  <RuntimeFaultNotice reach={reach()} modules={props.modules} />
                  <Show when={hasProject() && shownHostStage()}>
                    <div class="pane-advisory"><HostStage /></div>
                  </Show>

                  {/* What the runtime wants the user to know about this session.
                      Above the transcript because it is about the session as a whole. */}
                  <SessionNotices
                    notices={state().notices}
                    invokeCommand={props.actions.invokeCommand}
                    dismiss={props.actions.dismissNotice}
                    dismissing={(scope) => props.actions.working(actionKey("dismiss-notice", state().sessionId, scope))}
                  />

                  {/* Module strips belong to the open session and remount with it. */}
                  <Show when={state().sessionId} keyed>
                    {(sessionId) => <ModuleStrips slot="strip" modules={props.modules} enabled={state().settings?.moduleIds} sessionId={sessionId} report={(module, error) => report("warning", `The ${module.id} module could not draw its strip: ${describeFailure(error)}`)} />}
                  </Show>

                  <Show when={finding()} keyed>{(find) => <FindBar query={find.query} onClose={closeFind} onTranscriptChange={props.session.workspace.onTranscriptChange} />}</Show>
                  <For each={clients}>{client => client.header()}</For>
                  <BackgroundNotice />
                  <For each={clients}>{client => client.surface()}</For>
                </>}
              />
            </FindProvider>
          </PersistentPane>
        </div>

        </div>
        <Toasts toasts={toasts()} onDismiss={dismissToast} />
        <Show when={!moduleSheet() || sheet() === "settings"}>{sheetAt(0)}</Show>
        <Show when={hasProject() || !navigation.docked() ? navigation.workspace() : undefined} keyed>
          {id => <Dynamic component={typeof id === "string" ? { background: BackgroundSheet, status: StatusSheet }[id] : id.workspace} place={workspacePlace} />}
        </Show>
        <Show when={hasProject() ? panel.view() : undefined} keyed>
          {view => <ChildPanelSurface session={view} place={childPlace} prompts={prompts} takesInput={panel.takesInput} surfacesOf={surfacesOf} onEnd={endView} onBack={leaveChild} />}
        </Show>
        <Show when={moduleSheet()} keyed>{surface =>
          <ClientContext.Provider value={surface.client()}><SheetOrigin.Provider value={sheet() === "settings" ? { label: KERNEL_COMMAND_NAMES.settings, back: () => setModuleSheet(undefined) } : undefined}>
            <surface.sheet argument={surface.argument} />
          </SheetOrigin.Provider></ClientContext.Provider>
        }</Show>
        <Show when={fileLink()} keyed>{(link) => <FileViewer link={link} onClose={() => setFileLink(undefined)} />}</Show>
        <Show when={confirmRequest()} keyed>{(request) => <ConfirmDialog request={request.request} onSettle={request.settle} />}</Show>
        <Show when={promptRequest()}>{(request) => <PromptDialog request={request().request} onSettle={request().settle} />}</Show>
      </div>
      )}
      </ClientExtensionsProvider>
    </ClientContext.Provider>
  )
}
