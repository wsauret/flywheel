/** @jsxImportSource @opentui/solid */
import type { TerminalAttach } from "../terminal-attach.js"
import { cardProfileName } from "../../protocol/client/chat/new-chat-card.js"
import { providerSetupAction } from "../../protocol/client/providers/provider-summary.js"
import { providerSetup } from "../../protocol/client/providers/provider-setup.js"
import { usePaste, useRenderer } from "@opentui/solid"
import { useTerminalSize } from "@tui/context/terminal-size.js"
import { OverlayHost, useOverlay } from "@tui/components/modal/modal"
import { ToastDisplay } from "@tui/components/notices/toast-display"
import { NavigationProvider } from "@tui/context/navigation.js"
import { SubagentControlsProvider } from "@tui/context/agent-cards/subagent-controls.js"
import { ClientExtensionsProvider } from "@tui/context/agent-cards/client-extensions.js"
import { QuestionImagesProvider } from "@tui/context/attachment-images.js"
import { questionImageReads } from "../../protocol/client/chat/questions/question-images.js"
import { useTheme } from "@tui/context/theme"
import { useTickPool } from "@tui/context/tick-pool-context"
import { useToast } from "@tui/context/toast"
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { startupTrace, traceShellMount } from "../../infra/diagnostics/startup-trace.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { LaunchState } from "../../infra/update/distribution/launch-state.js"
import type { RequestedSession } from "../hooks/create-launch-state.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import { openExternalUrl } from "../../infra/substrate/output/notify/open-external-url.js"
import { HEADER_ROWS } from "../components/chrome/header-layout.js"
import type { AttachedRuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { BackgroundWorkTarget } from "../../protocol/session/background-index-protocol-types.js"
import type { RuntimeIdentity } from "../../protocol/client/runtime/runtime-identity.js"
import type { Clipboard } from "../terminal/clipboard.js"
import { TUI_MODULES, tuiFaultNotice } from "../modules.js"
import { StartupViewport } from "../components/startup/startup-viewport.js"
import { OutputWindow, type OutputWindowCommand, type OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import { createTranscriptLayoutCache } from "../transcript/output-window/output-window-scroll.js"
import { createTerminalBackground } from "../hooks/create-terminal-background.js"
import { createTerminalReports } from "../terminal/terminal-reports.js"
import type { NativeOutput } from "../terminal/terminal-writer.js"
import { createTranscriptSelectionDrag } from "../hooks/transcript/create-transcript-selection-drag.js"
import { createTerminalPresence } from "../hooks/foreground/create-terminal-presence.js"
import { createFindBar } from "../transcript/output-window/create-find-bar.js"
import { FindBar } from "../transcript/output-window/find-bar.js"
import { createSessionProcessControls } from "../hooks/sessions/create-session-process-controls.js"
import { confirmChildCancel } from "../modals/child-cancel-confirmation.js"
import { createHeaderDisplay } from "../hooks/state/create-header-display.js"
import { startWhenReady } from "../hooks/state/start-when-ready.js"
import type { SettingsOperations } from "../hooks/state/create-settings-store.js"
import { createLateBinding } from "../hooks/wiring/late-binding.js"
import { createConfirmEnded } from "../hooks/state/runtime/create-confirm-ended.js"
import { createFaultNotice } from "../hooks/state/runtime/create-fault-notice.js"
import { createShellState, ShellStateProvider, useShellState } from "../hooks/state/shell-state.js"
import type { RuntimeConfigCache } from "../hooks/state/runtime/create-runtime-config-cache.js"
import { useCopySelection } from "../components/use-copy-selection.js"
import { useReleaseNotice } from "../hooks/welcome/use-release-notice.js"
import { createShellCommands, ShellComposer } from "./shell-composer.js"
import { createShellComposer } from "./shell-composer-core.js"
import { HEADER_MARGIN, ShellHeader } from "./shell-header.js"
import { createShellNavigation } from "./shell-navigation.js"
import { createShellPlaces } from "./shell-places.js"
import { createShellOverlays } from "./shell-overlays.js"

interface FlywheelShellProps { appService: AttachedRuntimeClient; attach: TerminalAttach; runtimeConfig: RuntimeConfigCache; projectRoot: string; stateRoot: string; userDataRoot: string; accountHome: string; appVersion: string; launcher: LauncherScope; clipboard: Clipboard; settingsOperations: SettingsOperations; launchState: LaunchState | undefined; requestedSession?: RequestedSession; attachedIdentity: Promise<RuntimeIdentity | undefined>; registerForeground?: (read: () => string | undefined) => void; terminalWriter: NativeOutput }

/** The terminal shell: it creates the one shell state, and the layout below
 *  composes the owners that read it. */
export function FlywheelShell(props: FlywheelShellProps) {
  startupTrace("flywheel shell setup start")
  const toast = useToast()
  const renderer = useRenderer()
  // Terminal.app (or the Compatible rendering setting): transparent base
  // cells + OSC 11 render theme-colored with native-drawn connected borders.
  // Other terminals get the theme background painted per cell by the root
  // box below, and the hook restores their own default background.
  // eslint-disable-next-line solid/reactivity -- the ordered terminal writer belongs to this shell's lifetime
  createTerminalBackground(props.terminalWriter)
  const wallTick = useTickPool().createSharedTick(1000, () => true)
  const now = createMemo(() => { wallTick(); return Date.now() })
  /* eslint-disable solid/reactivity -- shell props are static for the session lifetime, set once from composition root */
  const shell = createShellState({
    appService: props.appService,
    runtimeConfig: props.runtimeConfig,
    projectRoot: props.projectRoot,
    now,
    attachedIdentity: props.attachedIdentity,
    setTerminalTitle: (title: string) => { if (!renderer.isDestroyed) renderer.setTerminalTitle(title) },
    showToast: (opts: { message: string; variant: "info" | "warning" | "error" | "success"; duration?: number }) => toast.show(opts),
  })
  props.registerForeground?.(shell.signals.foregroundId)
  /* eslint-enable solid/reactivity */
  startupTrace("shell state created")
  onCleanup(() => { if (!renderer.isDestroyed) renderer.setTerminalTitle("") })
  return <ShellStateProvider value={shell}><ShellLayout {...props} /></ShellStateProvider>
}

/** Builds the owners in the order they read each other: the composer, the
 *  places, the overlays, the navigation, then the commands. The owners form
 *  cycles, such as a modal that opens a session whose viewer opens the modal,
 *  and each cycle closes at a late binding. The code that builds the target
 *  of a call binds it: this layout for a call between owners, and an owner
 *  for a call inside it. */
function ShellLayout(props: FlywheelShellProps) {
  const { signals, services } = useShellState()
  const themeContext = useTheme()
  const renderer = useRenderer()
  const dimensions = useTerminalSize()
  const overlay = useOverlay()
  const toast = useToast()
  /* eslint-disable solid/reactivity -- shell props are static for the session lifetime, set once from composition root */
  const { appService, attach, runtimeConfig, clipboard, launcher, launchState, stateRoot, userDataRoot, accountHome, appVersion, settingsOperations } = props
  const directories = { userDataRoot, accountHome }
  const copySelection = useCopySelection(clipboard)
  const transcriptSelectionDrag = createTranscriptSelectionDrag(renderer)
  const findBar = createFindBar({
    client: appService,
    sessionId: signals.foregroundId,
    includeThinking: () => signals.display.showThinking,
    transcript: signals.outputTranscript,
    report: (message) => services.showToast({ message, variant: "error" }),
  })
  // The prompt is blurred while the find bar holds the keys, so a paste then
  // goes into the find field, unless a modal above both takes it.
  usePaste((event) => {
    if (!overlay.isOpen() && findBar.paste(new TextDecoder().decode(event.bytes))) event.preventDefault()
  })
  createTerminalPresence({ renderer, client: appService, frontChat: signals.foregroundId, multiplexed: Boolean(process.env.TMUX || process.env.STY) })
  // A press anywhere but the find bar hands the keys back to the prompt; the
  // bar stays open.
  const onShellMouseDown: typeof transcriptSelectionDrag.onMouseDown = (event) => {
    findBar.blur()
    transcriptSelectionDrag.onMouseDown(event)
  }
  const onShellMouseUp = (): boolean => {
    transcriptSelectionDrag.onMouseUp()
    return copySelection()
  }
  const [outputCommand, setOutputCommand] = createSignal<OutputWindowCommand | undefined>()
  let outputCommandId = 0
  const dispatchOutputCommand = (type: OutputWindowCommandType) => setOutputCommand({ id: ++outputCommandId, type })
  const navigateToProcess = (entryId: string) => setOutputCommand({ id: ++outputCommandId, type: "block", entryId })
  const releaseNotice = () => signals.updateStatus()?.releaseNotice
  const releaseNoticeActions = useReleaseNotice(releaseNotice, runtimeConfig, appService, services.showToast)
  /* eslint-enable solid/reactivity */
  const [firstFrame, setFirstFrame] = createSignal(false)
  const afterFrame = (): void => { setFirstFrame(true); renderer.off("frame", afterFrame) }
  renderer.on("frame", afterFrame)
  onCleanup(() => renderer.off("frame", afterFrame))
  const ready = () => firstFrame() && signals.startupStatus() === null
  // eslint-disable-next-line solid/reactivity -- the helper tracks readiness in its owned effect
  startWhenReady(ready, services.startDeferredReadings)
  const processControls = createSessionProcessControls({ appService, signals, showToast: services.showToast, confirmCancel: (name, options) => confirmChildCancel(overlay.dialog, name, options) })
  const transcriptLayout = createTranscriptLayoutCache(() => signals.sessionCatalogRows().filter((row) => row.lifecycleState === "active").length)
  const setup = createMemo(() => providerSetup(signals.auth()))

  const openSession = createLateBinding<[sessionId: string], Promise<void>>("session navigation")
  const openTarget = createLateBinding<[target: BackgroundWorkTarget], Promise<void>>("target navigation")
  const dispatchCommand = createLateBinding<[text: string], Promise<boolean>>("command dispatch")
  const composer = createShellComposer({ appService, stateRoot, launchState })
  const places = createShellPlaces({ appService, composer, firstFrame, ready })
  const header = createHeaderDisplay({ signals, settings: services.settings, columns: () => Math.max(0, dimensions().width - 2 * HEADER_MARGIN), openTabs: () => places.tabs().length, showToast: services.showToast })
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
  // eslint-disable-next-line solid/reactivity -- the ordered terminal writer belongs to this shell's lifetime
  const detectTerminalStatus = createTerminalReports({ output: props.terminalWriter, renderer, client: appService, row: signals.sessionRow, paging: signals.desktopPaging, desktopOnly, listed: signals.listed, needsYou: signals.needsYou, tabs: places.tabs })
  // eslint-disable-next-line solid/reactivity -- startWhenReady tracks the first frame in its owned effect
  startWhenReady(firstFrame, detectTerminalStatus)
  const overlays = createShellOverlays({
    appService, attach, runtimeConfig, directories, appVersion, launcher, clipboard, settingsOperations, composer, places, header, navigateToProcess, openFind: findBar.open,
    openSession: openSession.call, openTarget: openTarget.call, dispatchCommand: dispatchCommand.call,
  })
  const sessionIntro = {
    runtimeIdentity: signals.runtimeIdentity,
    showBuild: () => signals.display.showBuild,
    projectRoot: signals.projectRoot,
    userDataRoot,
    accountHome,
    onOpenProfile: () => { void dispatchCommand.call("/profile") },
    profileName: () => { const profile = signals.auth()?.profile; return cardProfileName(profile && { displayName: profile.displayName, count: profile.availableProfiles.length }) },
    moduleRows: overlays.slots.introRows,
    fontTipDismissed: () => signals.display.fontTipDismissed,
    onDismissFontTip: () => { void dispatchCommand.call("/font dismiss") },
  }
  const confirmEnded = createConfirmEnded({ attach, health: signals.runtimeHealth, showToast: services.showToast })
  const commands = createShellCommands({ appService, composer, places, overlays, providerSetup: setup, dispatchOutputCommand, findBar, faultAction: confirmEnded })
  dispatchCommand.bind(commands.dispatch.dispatch)
  const navigation = createShellNavigation({ appService, stateRoot, launchState, composer, places, header, overlays, processControls, transcriptLayout, sessionIntro, clipboard,
    dispatchCommand: commands.dispatch.dispatch, dispatchableNames: commands.dispatch.dispatchableNames })
  openSession.bind(navigation.activateSessionById)
  openTarget.bind(navigation.openTarget)

  onMount(() => {
    traceShellMount(renderer)
    const request = props.requestedSession
    if (request) {
      void navigation.place.restore(request.id).then(request.opened, (cause: unknown) => request.failed(errorMessage(cause)))
    } else {
      void navigation.place.restore().catch((cause: unknown) => services.showToast({ message: errorMessage(cause), variant: "error" }))
    }
  })
  const subagentControls = {
    details: services.sessionDetails,
    client: appService,
    report: (message: string, variant: "info" | "warning" | "error") => services.showToast({ message, variant }),
  }
  const showPrompt = createMemo(() => !overlay.isOpen())
  const runtimeFault = createFaultNotice({ attach, health: signals.runtimeHealth, action: confirmEnded,
    compose: (copy, health) => tuiFaultNotice(copy, health, { client: appService, clipboard, showToast: toast.show }) })

  const questionImages = questionImageReads(appService)

  return (
    <QuestionImagesProvider value={questionImages}>
    <SubagentControlsProvider value={subagentControls}><NavigationProvider value={navigation.navigateUri}>
    <ClientExtensionsProvider value={navigation.moduleClients}>{navigation.modules.provide(() => <>
    <box width={dimensions().width} height={dimensions().height} flexDirection="column" backgroundColor={themeContext.baseBackground}
      onMouseDown={onShellMouseDown} onMouseDrag={transcriptSelectionDrag.onMouseDrag} onMouseUp={onShellMouseUp}>
      <ShellHeader header={header} places={places} chat={composer.chat} activate={overlays.activateModuleRow} openLink={openLink} />

      {/* The transcript takes the rows the prompt area leaves. A tall pending
          question shrinks the prompt area instead of pushing its choices out of
          the frame, and the question dock scrolls inside the rows it gets. */}
      <box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" paddingLeft={2} paddingRight={1} paddingBottom={1} gap={1}>
        <StartupViewport
          foregroundKind={signals.foregroundTarget()?.kind}
          status={signals.startupStatus()}
          fault={runtimeFault()}
        />
        <Show when={signals.sessionState() !== null && signals.foregroundId()} keyed>
          {(id) => {
            // One controls object for the session this mount shows: a call in
            // the attribute would run again on every read of the prop.
            const controls = processControls(id)
            return <OutputWindow
              localSubmissions={composer.submissions.pending(id)}
              recalledSubmissions={composer.submissions.recalled()}
              layoutSlot={transcriptLayout(id)}
              transcript={signals.outputTranscript()} running={signals.agentState() === "active"}
              covered={overlay.isOpen()}
              showThinking={signals.display.showThinking}
              streamingToolText={signals.streamingToolText()}
              diffColors={() => signals.display.diffColors} command={outputCommand()}
              onNearEdge={services.pageForegroundOutput}
              registerSelectionAutoScroll={transcriptSelectionDrag.register}
              processControls={controls}
              roleView={signals.roleView}
              childStatus={(childSessionId) => signals.childStatus(childSessionId, id)}
              ensureChildViews={signals.ensureChildViews}
              find={findBar}
              findBar={<Show when={findBar.isOpen()}><FindBar bar={findBar} /></Show>}
              sessionIntro={{
                ...sessionIntro,
                branchName: () => signals.branch(id),
                sessionKind: () => "chat",
                modelLabel: signals.activeModelLabel,
                availableWidth: () => Math.max(1, dimensions().width - 4),
                noProviderReady: () => setup() === "none",
                setupAction: () => providerSetupAction(signals.auth()),
                releaseNotice: { notice: releaseNotice, dismiss: () => { void releaseNoticeActions.dismiss() }}
              }}
            />
          }}
        </Show>

      </box>
      <ShellComposer composer={composer} commands={commands} places={places} overlays={overlays} runtimeFault={runtimeFault} captureFocus={() => showPrompt() && !findBar.focused()} clipboard={clipboard} navigateToProcess={navigateToProcess} />
      <ToastDisplay headerHeight={showPrompt() ? HEADER_ROWS : 0} />
    </box>
    <OverlayHost clipboard={clipboard} />
    </>)}</ClientExtensionsProvider>
    </NavigationProvider></SubagentControlsProvider>
    </QuestionImagesProvider>
  )
}
