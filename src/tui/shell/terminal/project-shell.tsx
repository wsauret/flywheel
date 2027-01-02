/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, ErrorBoundary, on, onCleanup, onMount, Show, untrack, type Accessor, type ParentProps } from "solid-js"
import { useTerminalSize } from "@tui/context/terminal-size.js"
import { OverlayHost, OverlayScope, useOverlay } from "@tui/components/modal/modal"
import { NavigationProvider } from "@tui/context/navigation.js"
import { createNestedAgents, NestedAgentsProvider } from "@tui/context/agent-cards/nested-agents.js"
import { LinkDirectoryProvider } from "../../transcript/output-blocks/markdown/link-directory.js"
import { SubagentControlsProvider } from "@tui/context/agent-cards/subagent-controls.js"
import { ClientExtensionsProvider } from "@tui/context/agent-cards/client-extensions.js"
import { QuestionImagesProvider } from "@tui/context/attachment-images.js"
import { createProjectToast, ToastScope, useToast } from "@tui/context/toast"

import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { startupTrace } from "../../../infra/diagnostics/startup-trace.js"
import type { AccountDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../../infra/process-supervisor.js"
import { openExternalUrl } from "../../../infra/substrate/output/notify/open-external-url.js"
import { cardProfileName } from "../../../protocol/client/chat/new-chat-card.js"
import { questionExplanation } from "../../../protocol/client/chat/questions/question-explanation.js"
import { questionImageReads } from "../../../protocol/client/chat/questions/question-images.js"
import { providerSetupAction } from "../../../protocol/client/providers/provider-summary.js"
import { providerSetup } from "../../../protocol/client/providers/provider-setup.js"
import { currentOf, shownOf } from "../../../protocol/runtime/reading.js"
import type { AccountProjects } from "../../../protocol/client/projects/account-projects-reader.js"
import type { BackgroundWorkTarget } from "../../../protocol/session/background-index-protocol-types.js"
import { ErrorComponent } from "../../components/error-boundary.js"
import { createProjectLayers } from "../../components/modal-stack.js"
import { StartupViewport } from "../../components/startup/startup-viewport.js"
import type { TerminalTab } from "../../hooks/create-tabs.js"
import { samePlace } from "../../terminal/terminal-places.js"
import type { LazyController } from "../../hooks/overlays/lazy-controller.js"
import type { ProjectsModalHook } from "../../hooks/overlays/modals/projects/use-projects-modal-types.js"
import type { SessionModalHook } from "../../hooks/overlays/modals/session/use-session-modal-types.js"
import { useFolderQuestion } from "../../hooks/overlays/questions/use-folder-question.js"
import { createSessionProcessControls } from "../../hooks/sessions/create-session-process-controls.js"
import { createConfirmEnded } from "../../hooks/state/runtime/create-confirm-ended.js"
import { createFaultNotice } from "../../hooks/state/runtime/create-fault-notice.js"
import { createHeaderDisplay } from "../../hooks/state/create-header-display.js"
import type { SettingsOperations } from "../../hooks/state/create-settings-store.js"
import { createShellState, ShellStateProvider, useShellState } from "../../hooks/state/shell-state.js"
import { hasStartedChat } from "../../hooks/state/session-empty-state.js"
import { startWhenReady } from "../../hooks/state/start-when-ready.js"
import type { TranscriptSelectionDrag } from "../../hooks/transcript/create-transcript-selection-drag.js"
import { useReleaseNotice } from "../../hooks/welcome/use-release-notice.js"
import { onceWhen } from "../../hooks/wiring/once-when.js"
import { createLateBinding } from "../../hooks/wiring/late-binding.js"
import { confirmChildCancel } from "../../modals/child-cancel-confirmation.js"
import { createTuiErrorReports, TUI_MODULES, tuiFaultNotice } from "../../modules.js"
import type { Clipboard } from "../../terminal/clipboard.js"
import { exitTUI } from "../../terminal/exit.js"
import { createFindBar } from "../../transcript/output-window/create-find-bar.js"
import { FindBar } from "../../transcript/output-window/find-bar.js"
import { createTranscriptLayoutCache } from "../../transcript/output-window/output-window-scroll.js"
import { snapshotSeeded } from "../../transcript/transcript-store/output-transcript-cache-types.js"
import { OutputWindow, type OutputWindowCommand, type OutputWindowCommandType } from "../../transcript/output-window/output-window.js"
import { createShellComposer } from "../shell-composer-core.js"
import { createShellCommands, ShellComposer } from "../shell-composer.js"
import { HEADER_MARGIN, ShellReadings } from "../shell-header.js"
import { createShellNavigation } from "../shell-navigation.js"
import { createShellOverlays } from "../shell-overlays.js"
import { createShellPlaces } from "../shell-places.js"
import type { TerminalNavigation } from "./terminal-navigation.js"
import type { TerminalProject } from "./terminal-projects.js"

const log = Log.create({ service: "project-shell" })

/** What the terminal gives the view of each of its projects. */
export interface ProjectShellHost {
  readonly navigation: TerminalNavigation
  /** The tabs and their number, over every project. */
  readonly tabs: Accessor<readonly TerminalTab[]>
  readonly openTabs: Accessor<number>
  /** How many chats of every project need the person, without the one in front. */
  readonly needsYouCount: Accessor<number>
  readonly sessionList: Pick<LazyController<SessionModalHook>, "load"> & {
    /** Whether the list or a preview lies over the chat in front. */
    readonly coversFront: Accessor<boolean>
    readonly questionAt: Accessor<number | undefined>
    readonly questionSubmitted: (openedAt: number) => () => void
  }
  /** The Projects view, which a terminal on another machine does not have. */
  readonly projectsView: Pick<LazyController<ProjectsModalHook>, "load"> | undefined
  /** Does an act on a project of this machine. Absent for a terminal on another machine. */
  readonly projectAct: AccountProjects["request"] | undefined
  readonly now: Accessor<number>
  /** True once the terminal drew its first frame. */
  readonly drawn: Accessor<boolean>
  readonly selectionDrag: TranscriptSelectionDrag
  readonly directories: AccountDirectories
  readonly appVersion: string
  readonly launcher: LauncherScope
  readonly clipboard: Clipboard
  readonly settingsOperations: SettingsOperations
}

interface ProjectShellProps {
  readonly project: TerminalProject
  readonly host: ProjectShellHost
}

/** One project's area of the terminal. It stays mounted and hidden while a
 *  chat of another project is in front (ARCH-PROTOCOL-082). A view that fails
 *  shows its failure here, and opens again from the place that it had. */
export function ProjectArea(props: ProjectShellProps) {
  /* eslint-disable solid/reactivity -- a project and its host are static for the area's lifetime */
  const { project, host } = props
  const toast = createProjectToast(useToast(), { name: project.name, inFront: project.place.isFront })
  const layers = createProjectLayers(useOverlay(), project.place.isFront)
  /* eslint-enable solid/reactivity */
  return (
    <box visible={project.place.isFront()} flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column">
      <ErrorBoundary fallback={(error: Error, reset) => {
        log.error("the view of a project failed", { projectId: project.id, error: errorMessage(error), errorDetail: errorDetail(error) })
        return <ErrorComponent error={error} onExit={exitTUI} project={{ name: project.name, reopen: reset, othersWork: () => host.tabs().some((tab) => tab.project !== project.id) }}
          clipboard={host.clipboard} appService={project.appService} appVersion={host.appVersion} sessionId={project.handed().place?.foreground ?? undefined} createReports={createTuiErrorReports} />
      }}>
        <ToastScope value={toast}><OverlayScope layers={layers} covered={host.sessionList.coversFront}>
          <ProjectShell project={project} host={host} />
        </OverlayScope></ToastScope>
      </ErrorBoundary>
    </box>
  )
}

function ProjectShell(props: ProjectShellProps) {
  const toast = useToast()
  /* eslint-disable solid/reactivity -- the props are static for the view's lifetime */
  const { project, host } = props
  const state = createShellState({
    appService: project.appService,
    runtimeConfig: project.runtimeConfig,
    projectRoot: project.projectRoot,
    now: host.now,
    attachedIdentity: project.attachedIdentity,
    place: project.place,
    showToast: toast.show,
  })
  /* eslint-enable solid/reactivity */
  startupTrace("shell state created")
  return <ShellStateProvider value={state}><ProjectLayout {...props} /></ShellStateProvider>
}

/** Builds the owners in the order they read each other: the composer, the
 *  places, the overlays, the commands, then the navigation. The owners form
 *  cycles, such as a modal that opens a session whose viewer opens the modal,
 *  and each cycle closes at a late binding. The code that builds the target
 *  of a call binds it: this layout for a call between owners, and an owner
 *  for a call inside it. */
function ProjectLayout(props: ProjectShellProps) {
  const state = useShellState()
  const { signals, services } = state
  const dimensions = useTerminalSize()
  const overlay = useOverlay()
  const toast = useToast()
  /* eslint-disable solid/reactivity -- the props are static for the view's lifetime */
  const { project, host } = props
  const { appService, attach, runtimeConfig, promptHistoryPath, place } = project
  const { navigation: terminal, clipboard, launcher, directories, appVersion, settingsOperations } = host
  const handed = project.handed()
  const [failure, setFailure] = createSignal<{ readonly error: Error } | undefined>()
  // The readings and the overlays render outside this view, so a failure
  // there comes back here, where the project's boundary takes it.
  createEffect(() => { const failed = failure(); if (failed) throw failed.error })
  const findBar = createFindBar({
    client: appService,
    sessionId: signals.foregroundId,
    includeThinking: () => signals.display.showThinking,
    transcript: signals.outputTranscript,
  })
  let scrollbox: ScrollBoxRenderable | undefined
  const [outputCommand, setOutputCommand] = createSignal<OutputWindowCommand | undefined>()
  let outputCommandId = 0
  const dispatchOutputCommand = (type: OutputWindowCommandType) => setOutputCommand({ id: ++outputCommandId, type })
  const navigateToProcess = (entryId: string) => setOutputCommand({ id: ++outputCommandId, type: "block", entryId })
  const transcriptLayout = createTranscriptLayoutCache(() => signals.sessionCatalogRows().filter((row) => row.lifecycleState === "active").length)
  const frontSession = createMemo(() => place.isFront() && !host.sessionList.coversFront() ? signals.foregroundId() : undefined)
  createEffect(on(frontSession, id => {
    if (id === undefined) return
    const slot = transcriptLayout(id)
    const requested = host.sessionList.questionAt()
    if (requested !== undefined && slot.shownQuestionAt !== requested) {
      slot.questionLanding = new AbortController()
      onCleanup(() => { slot.questionLanding?.abort(); Reflect.deleteProperty(slot, "questionLanding") })
    }
    const displayed = createMemo(() => signals.pendingQuestion()?.timestamp)
    createEffect(on(displayed, timestamp => {
      if (timestamp === undefined || slot.shownQuestionAt === timestamp) return
      slot.shownQuestionAt = timestamp
      const controller = slot.questionLanding
      if (timestamp !== requested || !controller) return
      onCleanup(() => controller.abort())
      const showExplanation = () => {
        const store = services.transcripts.residentStore(id)
        const question = signals.pendingQuestion()
        if (!store || question?.timestamp !== timestamp || controller.signal.aborted) return
        const text = questionExplanation(store, question, controller.signal)
        const land = (block: Awaited<typeof text>) => {
          if (block && !controller.signal.aborted && frontSession() === id && displayed() === timestamp) {
            setOutputCommand({ id: ++outputCommandId, type: "block", entryId: block.id, question: controller.signal })
          }
        }
        if (text instanceof Promise) void text.then(land)
        else land(text)
      }
      onceWhen(() => snapshotSeeded(services.transcripts.visibleRange(id)), () => untrack(showExplanation))
    }))
  }))
  const releaseNotice = () => signals.updateStatus()?.releaseNotice
  const releaseNoticeActions = useReleaseNotice(releaseNotice, runtimeConfig, appService, services.showToast)
  const ready = () => host.drawn() && signals.startupStatus() === null
  startWhenReady(ready, services.startDeferredReadings)
  const processControls = createSessionProcessControls({ appService, signals, showToast: services.showToast, confirmCancel: (name, options) => confirmChildCancel(overlay.dialog, name, options) })
  // A send waits for the auth of the chat in front. The card draws the last auth meanwhile.
  const setup = createMemo(() => providerSetup(currentOf(signals.auth())?.value))
  const shownAuth = createMemo(() => shownOf(signals.auth()))

  const openTarget = createLateBinding<[target: BackgroundWorkTarget], Promise<void>>("target navigation")
  const dispatchCommand = createLateBinding<[text: string], Promise<boolean>>("command dispatch")
  const composer = createShellComposer({ appService, promptHistoryPath, handed: handed.place })
  const places = createShellPlaces({ appService, project: project.id, place, tabs: host.tabs, navigation: terminal, composer, firstFrame: host.drawn, ready })
  const header = createHeaderDisplay({ signals, settings: services.settings, columns: () => Math.max(0, dimensions().width - 2 * HEADER_MARGIN), openTabs: host.openTabs, showToast: services.showToast })
  const desktopOnly = createMemo(() => {
    const selection = signals.moduleSelection()
    if (!selection) return undefined
    for (const module of TUI_MODULES) {
      if ("desktopOnly" in module && module.desktopOnly && selection.modules.some((row) => row.id === module.id && row.effective)) {
        return services.settings.configBoolean(module.desktopOnly)
      }
    }
    return false
  })
  const openLink = (url: string): void => {
    const failed = () => services.showToast({ message: "Could not open the page in your browser", variant: "warning" })
    void openExternalUrl(launcher, url).then((opened) => { if (!opened) failed() }, failed)
  }
  const overlays = createShellOverlays({
    appService, attach, inFront: place.isFront, runtimeConfig, directories, appVersion, launcher, clipboard, settingsOperations, composer, places, header, navigateToProcess, openLink, openFind: findBar.open,
    sessionList: host.sessionList, projectsView: host.projectsView, openTarget: openTarget.call, dispatchCommand: dispatchCommand.call,
  })
  const folderQuestion = useFolderQuestion({
    project: project.id, root: signals.projectRoot, request: host.projectAct, ready: () => ready() && signals.catalogReady(), dialog: overlay.dialog,
    hasChats: () => hasStartedChat(signals.listedSessions(), signals.outputView, signals.chatTurns()),
    occupied: overlays.occupied, promptEmpty: () => composer.handle().isEmpty(),
    newChat: () => { const id = signals.foregroundId(); return id !== undefined && signals.hiddenSessions().has(id) ? id : undefined },
  })
  const sessionIntro = {
    runtimeIdentity: signals.runtimeIdentity,
    showBuild: () => signals.display.showBuild,
    projectRoot: signals.projectRoot,
    ...directories,
    profileName: () => { const profile = shownAuth()?.profile; return cardProfileName(profile && { displayName: profile.displayName, count: profile.availableProfiles.length }) },
    moduleRows: overlays.slots.introRows,
    fontTipDismissed: () => signals.display.fontTipDismissed,
    onDismissFontTip: () => { void dispatchCommand.call("/font dismiss") },
    onOpenProfile: () => { void dispatchCommand.call("/profile") },
  }
  const confirmEnded = createConfirmEnded({ attach, health: signals.runtimeHealth, showToast: services.showToast })
  const commands = createShellCommands({ appService, composer, places, overlays, providerSetup: setup, dispatchOutputCommand, findBar, faultAction: confirmEnded })
  dispatchCommand.bind(commands.dispatch.dispatch)
  const navigation = createShellNavigation({ appService, project: project.id, place, handed: handed.place, modal: handed.modal, composer, places, header, overlays, processControls, transcriptLayout, sessionIntro, clipboard,
    dispatchCommand: commands.dispatch.dispatch, dispatchableNames: commands.dispatch.dispatchableNames })
  openTarget.bind(navigation.openTarget)

  const subagentControls = {
    roleView: signals.roleView,
    details: services.sessionDetails,
    client: appService,
    report: (message: string, variant: "info" | "warning" | "error") => services.showToast({ message, variant }),
  }
  const runtimeFault = createFaultNotice({ attach, health: signals.runtimeHealth, action: confirmEnded,
    compose: (copy, health) => tuiFaultNotice(copy, health, { client: appService, clipboard, showToast: toast.show }) })
  const questionImages = questionImageReads(appService)

  /** What this project gives a tree that the terminal mounts outside the view. */
  function Scope(scope: ParentProps) {
    return (
      <ErrorBoundary fallback={(error: Error) => { queueMicrotask(() => setFailure({ error })); return undefined }}>
        <ToastScope value={toast}><OverlayScope layers={overlay}><ShellStateProvider value={state}><Providers>{scope.children}</Providers></ShellStateProvider></OverlayScope></ToastScope>
      </ErrorBoundary>
    )
  }
  function Providers(tree: ParentProps) {
    return (
      <QuestionImagesProvider value={questionImages}>
      <SubagentControlsProvider value={subagentControls}><NavigationProvider value={navigation.navigateUri}>
      <ClientExtensionsProvider value={navigation.moduleClients}>{navigation.modules.provide(() => tree.children)}</ClientExtensionsProvider>
      </NavigationProvider></SubagentControlsProvider>
      </QuestionImagesProvider>
    )
  }

  /** Tries the chat again on the next connection when its start failed. */
  async function orOnNextLane(starting: ReturnType<typeof places.openNew>): Promise<void> {
    if ((await starting)?.kind === "failed") void navigation.place.openOnNextLane()
  }
  async function openChat(sessionId: string, title: string | undefined): Promise<void> {
    if (signals.catalogReady()) {
      await navigation.activateSessionById(sessionId)
      return
    }
    const previous = terminal.front.current()
    await navigation.place.openNamed(sessionId, title)
    // An empty chat goes only now, because a refused open returns to it.
    const current = terminal.front.current()
    if (previous && !(current && samePlace(previous, current)) && terminal.front.isTransient(previous)) void terminal.front.retire(previous)
  }

  // Registered before the prompt mounts, so it runs after the prompt saved
  // its draft on the way out.
  onCleanup(() => {
    project.hand({ place: navigation.place.kept() })
    overlay.clear()
    // No one is left to settle a chat that was opening.
    for (const target of place.targets()) if (target.kind === "pending") place.close(target.key)
    if (place.target()?.kind === "pending") place.setTarget(undefined)
  })
  onCleanup(project.present({
    signals, desktopOnly,
    tabs: places.tabs,
    unsettled: composer.unsettled,
    tabsColumns: () => header.layout().tabsColumns,
    Readings: () => <Scope><ShellReadings header={header} chat={composer.chat} activate={overlays.activateModuleRow} openLink={openLink} /></Scope>,
    Overlays: () => <Scope><OverlayHost clipboard={clipboard} /></Scope>,
    keys: commands.keys,
    pasteIntoFind: findBar.paste,
    blurFind: findBar.blur,
    startChat: () => orOnNextLane(places.startChat()),
    openNew: () => orOnNextLane(places.openNew()),
    startNewChat: places.startNewChat,
    openChat,
    openById: navigation.activateSessionById,
    followLink: navigation.navigateUri,
    drawable: () => {
      const id = signals.foregroundId()
      if (id === undefined || signals.startupStatus() !== null || signals.runtimeHealth().kind === "faulted" || services.transcripts.isCurrent(id)) return true
      const status = services.transcripts.visibleRange(id)?.status.kind
      return status === "unavailable" || status === "recovery-failed"
    },
    transcriptExtent: () => scrollbox === undefined || scrollbox.isDestroyed ? undefined : `${scrollbox.scrollHeight} ${scrollbox.scrollTop}`,
    landOnEntry: navigateToProcess,
    isTransient: places.isTransientSessionTab,
    retire: places.retire,
    clearDraft: composer.draftCache.clear,
    seedSessionCatalogRow: services.seedSessionCatalogRow,
    capture: navigation.place.capture,
  }))
  /* eslint-enable solid/reactivity */

  onMount(() => {
    const request = handed.requested
    if (request) {
      void navigation.place.restore(request.id).then(request.opened, (cause: unknown) => request.failed(errorMessage(cause)))
    } else {
      void navigation.place.restore().catch((cause: unknown) => services.showToast({ message: errorMessage(cause), variant: "error" }))
    }
  })

  /** A chat that the catalog does not name yet shows the load screen. The
   *  fault notice goes there too, and above the prompt once the chat shows. */
  const foregroundKind = () => {
    const target = signals.foregroundTarget()
    return target?.kind === "session" && !signals.catalogReady() && signals.sessionRow(target.sessionId) === undefined ? "pending" : target?.kind
  }

  return (
    <Providers>
      {/* The transcript takes the rows the prompt area leaves. A tall pending
          question shrinks the prompt area instead of pushing its choices out of
          the frame, and the question dock scrolls inside the rows it gets. */}
      <box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" paddingLeft={2} paddingRight={1} paddingBottom={1} gap={1}>
        <StartupViewport
          project={project.name}
          foregroundKind={foregroundKind()}
          status={signals.startupStatus()}
          fault={runtimeFault()}
        />
        <Show when={signals.sessionState() !== null && signals.foregroundId()} keyed>
          {(id) => {
            // One controls object for the session this mount shows: a call in
            // the attribute would run again on every read of the prop.
            const controls = processControls(id)
            return <LinkDirectoryProvider value={() => signals.sessionRow(id)?.executionCwd}><NestedAgentsProvider value={createNestedAgents(() => signals.backgroundIndex.state(id))}><OutputWindow
              localSubmissions={composer.submissions.pending(id)}
              recalledSubmissions={composer.submissions.recalled()}
              layoutSlot={transcriptLayout(id)}
              captureScrollbox={(element) => { scrollbox = element }}
              transcript={signals.outputTranscript()} running={signals.agentState() === "active"}
              covered={overlay.isOpen()}
              inset={overlays.slots.transcriptInset}
              showThinking={signals.display.showThinking}
              streamingToolText={signals.streamingToolText()}
              diffColors={() => signals.display.diffColors} command={outputCommand()}
              onNearEdge={services.pageForegroundOutput}
              registerSelectionAutoScroll={host.selectionDrag.register}
              processControls={controls}
              childStatus={(childSessionId) => signals.childStatus(childSessionId, id)}
              ensureChildViews={signals.ensureChildViews}
              find={findBar}
              findBar={<Show when={findBar.isOpen()}><FindBar bar={findBar} /></Show>}
              sessionIntro={{
                ...sessionIntro,
                branchName: () => signals.branch(id),
                branchUpdating: () => signals.branchUpdating(id),
                sessionKind: () => "chat",
                modelLabel: signals.activeModelLabel,
                availableWidth: () => Math.max(1, dimensions().width - 4),
                setupAction: () => providerSetupAction(shownAuth()),
                noProviderReady: () => providerSetup(shownAuth()) === "none",
                earlierChats: () => folderQuestion.earlierChats(id),
                releaseNotice: { notice: releaseNotice, dismiss: () => { void releaseNoticeActions.dismiss() }}
              }}
            /></NestedAgentsProvider></LinkDirectoryProvider>
          }}
        </Show>

      </box>
      <ShellComposer composer={composer} commands={commands} places={places} overlays={overlays} runtimeFault={() => foregroundKind() === "session" ? runtimeFault() : null} captureFocus={() => place.isFront() && !overlay.isOpen() && !findBar.focused()}
        clipboard={clipboard} navigateToProcess={navigateToProcess} navigation={terminal} openTabs={host.openTabs} needsYouCount={host.needsYouCount} questionSubmitted={host.sessionList.questionSubmitted} />
    </Providers>
  )
}
