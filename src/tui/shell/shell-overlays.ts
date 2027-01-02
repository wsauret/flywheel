import type { Accessor } from "solid-js"
import { useModal, useOverlay } from "@tui/components/modal/modal"
import { useTheme } from "@tui/context/theme"
import { useToast } from "@tui/context/toast"
import { signInPage, type TerminalAttach } from "../terminal-attach.js"
import { createSurfaceOpener } from "../../protocol/client/commands/surface-presentation.js"
import type { AccountDirectories } from "../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { AttachedRuntimeClient } from "../../protocol/runtime/app-service-types.js"
import { subagentTitle } from "../../protocol/client/work/background-index.js"
import type { BackgroundWorkTarget } from "../../protocol/session/background-index-protocol-types.js"
import type { Clipboard } from "../terminal/clipboard.js"
import { createAsyncReporter } from "../context/toast-presenter.js"
import { TUI_MODULES } from "../modules.js"
import { closeChatSurface } from "../commands/close-chat-surface.js"
import { handleFontCommand, restartTerminal } from "../commands/command-definitions.js"
import { exitTUI } from "../terminal/exit.js"
import { mutateRuntimeConfig } from "../hooks/state/create-settings-store.js"
import { createSurfaceRouter, type KernelSurfaceTable, type OpenSurface, type TerminalRowAction } from "../commands/command-surfaces.js"
import type { SettingsDestination } from "../modals/settings/settings-destination.js"
import { useAutomaticAuth } from "../hooks/overlays/questions/automatic-dialogs.js"
import { createAttachFilesCommand } from "../hooks/composer/create-attach-files-command.js"
import { createModalModals } from "../hooks/overlays/create-modals.js"
import type { LazyController } from "../hooks/overlays/lazy-controller.js"
import type { ProjectsModalHook } from "../hooks/overlays/modals/projects/use-projects-modal-types.js"
import type { SessionModalHook } from "../hooks/overlays/modals/session/use-session-modal-types.js"
import { createModuleSlots } from "../hooks/overlays/create-module-slots.js"
import type { HeaderDisplay } from "../hooks/state/create-header-display.js"
import type { SettingsOperations } from "../hooks/state/create-settings-store.js"
import { createLateBinding } from "../hooks/wiring/late-binding.js"
import { useShellState } from "../hooks/state/shell-state.js"
import type { RuntimeConfigCache } from "../hooks/state/runtime/create-runtime-config-cache.js"
import { createTranscriptInView } from "../hooks/transcript/transcript-in-view.js"
import { useQuestionInput } from "./question/question-input.js"
import { useLoginQuestion } from "../hooks/overlays/questions/use-login-question.js"
import { usePaidUseQuestion } from "../hooks/overlays/questions/use-paid-use-question.js"
import { currentOf } from "../../protocol/runtime/reading.js"
import { copyAnswerSurface } from "./copy-answer-surface.js"
import type { ShellComposerCore } from "./shell-composer-core.js"
import type { ShellPlaces } from "./shell-places.js"

interface ShellOverlaysDeps {
  readonly appService: AttachedRuntimeClient
  readonly attach: TerminalAttach
  /** Whether a chat of this project is in front, which its modals and automatic questions wait for. */
  readonly inFront: Accessor<boolean>
  readonly runtimeConfig: RuntimeConfigCache
  readonly directories: AccountDirectories
  readonly appVersion: string
  readonly launcher: LauncherScope
  readonly clipboard: Clipboard
  readonly settingsOperations: SettingsOperations
  readonly composer: Pick<ShellComposerCore, "sessionControls" | "attachSlot" | "commandCatalog" | "agentCatalog">
  readonly places: ShellPlaces
  readonly header: HeaderDisplay
  readonly openLink: (url: string) => void
  readonly navigateToProcess: (toolUseId: string) => void
  /** Opens the find bar over the transcript, with the command's argument as the pattern. */
  readonly openFind: (pattern?: string) => void
  /** The terminal's Sessions list. */
  readonly sessionList: Pick<LazyController<SessionModalHook>, "load">
  /** The terminal's Projects view. Absent for a terminal on another machine. */
  readonly projectsView: Pick<LazyController<ProjectsModalHook>, "load"> | undefined
  /** The calls below reach owners that the shell builds after the overlays. */
  readonly openTarget: (target: BackgroundWorkTarget) => Promise<void>
  readonly dispatchCommand: (text: string) => Promise<boolean>
}

/** What opens over the shell: the module slot host and its surfaces, the
 *  kernel modals, the router that opens a surface by id, and the automatic
 *  questions. */
export function createShellOverlays(deps: ShellOverlaysDeps) {
  const { signals, services } = useShellState()
  const modal = useModal()
  const overlay = useOverlay()
  const toast = useToast()
  const theme = useTheme()
  const { places, composer } = deps
  // The modals list the module rows, a module surface opens Settings or
  // another module's surface, and a module row opens any surface, so the slot
  // host reaches the modals, its own surfaces, and the router below through
  // these bindings.
  const openSettings = createLateBinding<[destination: SettingsDestination], Promise<void>>("settings navigation")
  const openModuleSurface = createLateBinding<[id: string], void>("module surface navigation")
  const openSurface = createLateBinding<Parameters<OpenSurface>, ReturnType<OpenSurface>>("surface router")
  const slots = createModuleSlots({
    modules: TUI_MODULES, intakes: signals.modules, foregroundId: signals.foregroundId, modal, showToast: toast.show, client: deps.appService, enabled: () => signals.moduleSelection()?.moduleIds, auth: signals.auth,
    answering: () => signals.runtimeHealth().kind !== "faulted",
    sessionTitle: (id) => {
      const foreground = signals.foregroundId()
      return signals.sessionRow(id)?.title || (foreground && subagentTitle(signals.backgroundIndex.state(foreground), id)) || id
    },
    contextTokens: deps.header.contextTokens,
    projectRoot: signals.projectRoot,
    transcript: { openEntry: deps.navigateToProcess, openTarget: deps.openTarget },
    clipboard: deps.clipboard,
    runtimeOpensBrowser: signInPage(deps.attach).request.openBrowser === true,
    appVersion: deps.appVersion,
    settings: services.settings,
    navigate: { openSettings: openSettings.call, openSurface: openModuleSurface.call, navigateSession: places.focusSession },
  })
  // A module opens only module surfaces, and a surface of a disabled module is
  // absent without a notice.
  openModuleSurface.bind((id) => { void slots.surfaces.get(id)?.() })
  function activateModuleRow(action: TerminalRowAction): void {
    if (action.kind === "command") void deps.dispatchCommand(`/${action.id}`)
    else void openSurface.call(action.id, action.parent && { isCurrent: action.parent.isTop, push: modal.push })
  }
  const modals = createModalModals({
    directories: deps.directories, launcher: deps.launcher, clipboard: deps.clipboard, modal, inFront: deps.inFront, signals, services, appService: deps.appService,
    activeSessionCount: places.activeSessionCount, appVersion: deps.appVersion, currentThemeName: () => theme.themeName,
    sessionList: deps.sessionList, projectsView: deps.projectsView,
    settings: services.settings, header: deps.header, runtimeConfig: deps.runtimeConfig, settingsOperations: deps.settingsOperations,
    signInPage: signInPage(deps.attach),
    onPaletteActivate: (text) => { void deps.dispatchCommand(text) },
    commands: () => transcriptInView.agentInView() ? composer.agentCatalog() : composer.commandCatalog(),
    moduleSettingsRows: slots.settingsRows,
    moduleAgentRows: slots.agentRows,
    followModuleStatus: slots.followStatus,
    activateModuleRow,
    navigateToProcess: deps.navigateToProcess,
    openTarget: deps.openTarget,
    openLink: deps.openLink,
    revealQuestion: useQuestionInput().reveal,
  })
  openSettings.bind(modals.openSettingsDestination)
  const transcriptInView = createTranscriptInView(() => { void modals.openActiveModelPicker() })
  // Where this terminal opens every surface a command names: the kernel's own
  // by this table, and every module surface by its terminal home.
  const kernelSurfaces: KernelSurfaceTable = {
    ...modals.surfaces,
    theme: async () => { await modals.openThemeModal() },
    font: ({ argument }) => handleFontCommand({
      directories: deps.directories, launcher: deps.launcher, showToast: services.showToast,
      runtimeConfig: { view: deps.runtimeConfig.view, mutate: command => mutateRuntimeConfig(deps.runtimeConfig, deps.appService, command) },
    }, argument),
    clear: places.startClearedChat,
    restart: () => restartTerminal(deps.attach, services.showToast),
    exit: exitTUI,
    "find": ({ argument }) => deps.openFind(argument),
    "copy": copyAnswerSurface({ signals, services, transcriptInView, client: deps.appService, clipboard: deps.clipboard }),
    "models": ({ target, isCurrent }) => target?.kind === "transcript-in-view" ? transcriptInView.openModel() : modals.openSettingsDestination({ kind: "models" }, isCurrent),
    "new-chat": () => places.startNewChat(),
    "resume": () => composer.sessionControls.resume(),
    "attach-files": createAttachFilesCommand({ launcher: deps.launcher, showToast: services.showToast, slot: composer.attachSlot }),
    "close-chat": closeChatSurface({ agentInView: transcriptInView.agentInView, chatInFront: () => signals.sessionInputMode()?.kind === "chat" ? signals.foregroundId() : undefined, closeChat: places.closeChat, showToast: services.showToast }),
  }
  const router = createSurfaceRouter({ kernel: kernelSurfaces, modules: slots.surfaces, report: createAsyncReporter(services.showToast),
    missing: (surface) => services.showToast({ message: `This client has no "${surface}" surface`, variant: "warning" }) })
  openSurface.bind(router)
  const captureSurfaceOpener = createSurfaceOpener({
    sessionId: () => transcriptInView.currentAgent()?.sessionId ?? signals.foregroundId(),
    placement: signals.foregroundRevision,
    surfaces: () => [modal.stack, overlay.viewer.stack],
    openSurface: (surface, isCurrent, opening) => router(surface, { ...opening, isCurrent }),
  })
  // The automatic questions are the only eager triggers of the kernel modals;
  // a modal whose controller still loads occupies the screen like an open one.
  // A project behind asks when one of its chats comes to the front.
  const occupied = (): boolean => !deps.inFront() || overlay.isOpen() || modals.opening()
  // A question or a dialog that opens by itself is about the chat in front, never about the one that was.
  const currentAuth = () => currentOf(signals.auth())?.value
  useAutomaticAuth({ auth: currentAuth, overlayOpen: occupied, open: modals.openAuthModal })
  usePaidUseQuestion({ signals, overlayOpen: occupied, review: modals.reviewCachedActiveProfile })
  useLoginQuestion({ auth: currentAuth, overlayOpen: occupied, open: modals.openLoginQuestion })
  return { slots, modals, transcriptInView, occupied, openSurface: router, captureSurfaceOpener, activateModuleRow }
}

export type ShellOverlays = ReturnType<typeof createShellOverlays>
