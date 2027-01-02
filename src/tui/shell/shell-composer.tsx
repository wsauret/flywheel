/** @jsxImportSource @opentui/solid */
import { useTerminalSize } from "@tui/context/terminal-size.js"
import { createMemo, Show, type Accessor } from "solid-js"
import { useKeymap } from "@tui/context/keymap"
import { startupTrace } from "../../infra/diagnostics/startup-trace.js"
import type { AttachedRuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { ProviderSetup } from "../../protocol/client/providers/provider-setup.js"
import type { Clipboard } from "../terminal/clipboard.js"
import type { TuiFaultAction, TuiFaultNotice } from "../tui-module.js"
import { createAsyncReporter } from "../context/toast-presenter.js"
import { createCommandDispatch, createCommandUsageRecorder } from "../commands/command-dispatch.js"
import { Composer } from "../components/composer/composer.js"
import { CapacityWaitNotice } from "../components/notices/capacity-wait-notice.js"
import { RuntimeNotice } from "../components/notices/runtime-notice.js"
import { QuestionDock } from "./question/question-dock.js"
import type { OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import { createComposerBorderLayout } from "../hooks/composer/create-composer-border-layout.js"
import type { ProjectKeys } from "./create-keyboard-handler.js"
import { onceWhen } from "../hooks/wiring/once-when.js"
import { useShellState } from "../hooks/state/shell-state.js"
import { projectShellPrompt, useCommands } from "../hooks/composer/use-commands.js"
import type { ShellComposerCore } from "./shell-composer-core.js"
import type { ShellPlaces } from "./shell-places.js"
import type { ShellOverlays } from "./shell-overlays.js"
import type { FindBar } from "../transcript/output-window/create-find-bar.js"

interface ShellCommandsDeps {
  readonly appService: AttachedRuntimeClient
  readonly composer: ShellComposerCore
  readonly places: ShellPlaces
  readonly overlays: ShellOverlays
  readonly providerSetup: Accessor<ProviderSetup>
  readonly dispatchOutputCommand: (type: OutputWindowCommandType) => void
  readonly findBar: FindBar
  readonly faultAction: Accessor<TuiFaultAction | undefined>
}

/** The composer's command line and the project's keys: slash command dispatch,
 *  composer submission, and what the terminal's key handler reaches here. */
export function createShellCommands(deps: ShellCommandsDeps) {
  const { signals, services } = useShellState()
  const { composer, places, overlays } = deps
  const { modals } = overlays
  const dispatch = createCommandDispatch({
    definitions: composer.commandDefinitions,
    context: Object.freeze({
      signals, appService: deps.appService,
      showToast: services.showToast,
      openSurface: overlays.openSurface,
      captureSurfaceOpener: overlays.captureSurfaceOpener,
      focusSession: places.focusSession,
      refreshCommandCatalog: services.refreshCommandCatalog,
      agentInView: overlays.transcriptInView.agentInView,
      editableAgentId: overlays.transcriptInView.editableAgentId,
    }),
    showToast: services.showToast,
    offCommands: signals.offCommands,
    catalog: services.commandCatalogReadiness,
    agentInView: overlays.transcriptInView.currentAgent,
    // Only the dispatcher knows when a client-side command ran.
    recordUsage: createCommandUsageRecorder(deps.appService),
  })
  const commands = useCommands({
    signals,
    showToast: services.showToast,
    openSettingsDestination: modals.openSettingsDestination,
    dispatch,
    sendMessage: composer.submissions.send,
    startChat: places.startChat,
    providerSetup: deps.providerSetup,
    openSubscriptionSpendReview: modals.openSubscriptionSpendReview,
  })
  const keys: ProjectKeys = {
    signals,
    chat: composer.chat,
    openSessionsModal: modals.openSessionsModal,
    openCommandPalette: modals.openCommandPalette,
    sessionControls: composer.sessionControls,
    faultAction: deps.faultAction,
    promptPopup: composer.popupKeySlot,
    messageBoxEmpty: () => composer.handle().isEmpty(),
    findBar: deps.findBar,
    dispatchOutputCommand: deps.dispatchOutputCommand,
    dismissInset: overlays.slots.transcriptInset.dismiss,
  }
  return { dispatch, handleComposerSubmit: commands.handleComposerSubmit, keys }
}

type ShellCommands = ReturnType<typeof createShellCommands>

/** What the prompt's buttons do with the tabs of the terminal. */
interface PromptTabMoves {
  readonly newChatInFront: () => Promise<void>
  readonly closeFront: () => void
  readonly next: () => void
}

/** The prompt area: the runtime fault notice, the module strips, the capacity
 *  wait, and the composer with its border. */
export function ShellComposer(props: {
  readonly navigateToProcess: (entryId: string) => void
  readonly composer: ShellComposerCore
  readonly commands: ShellCommands
  readonly places: ShellPlaces
  readonly overlays: ShellOverlays
  /** The fault notice, while it belongs above the prompt. */
  readonly runtimeFault: Accessor<TuiFaultNotice | null>
  readonly captureFocus: Accessor<boolean>
  readonly clipboard: Clipboard
  readonly navigation: PromptTabMoves
  /** How many tabs, and how many chats other than the one in front that need the person, over every project. */
  readonly openTabs: Accessor<number>
  readonly needsYouCount: Accessor<number>
  readonly questionSubmitted: (openedAt: number) => () => void
}) {
  /* eslint-disable solid/reactivity -- the shell's owners are static for the shell's lifetime */
  const { composer, commands, places, overlays, runtimeFault, navigation } = props
  /* eslint-enable solid/reactivity */
  async function settleQuestion(send: () => Promise<boolean>): Promise<boolean> {
    const question = signals.pendingQuestion()
    const undo = question && props.questionSubmitted(question.timestamp)
    const accepted = await send()
    if (!accepted) undo?.()
    return accepted
  }
  const { modals, slots } = overlays
  const { signals, services } = useShellState()
  const { keymap } = useKeymap()
  const dimensions = useTerminalSize()
  const lineWidth = createMemo(() => dimensions().width)
  const reportAsync = createAsyncReporter(services.showToast)
  const inChat = createMemo(() => signals.sessionKind() === "chat")
  // eslint-disable-next-line solid/reactivity -- onceWhen evaluates this condition inside its createEffect scope
  onceWhen(() => Boolean(signals.foregroundId()) && inChat(), () => startupTrace("chat input mode ready"))
  const draftKey = () => {
    const target = signals.foregroundTarget()
    return target?.kind === "pending" ? target.key : target?.sessionId
  }
  const hasModuleAgentRows = createMemo(() => {
    const id = signals.foregroundId()
    return id !== undefined && slots.agentRows(id).length > 0
  })
  const { layout: promptBorderLayout, dismissUpdate: dismissUpdateStatus } = createComposerBorderLayout({
    signals,
    terminalWidth: lineWidth,
    composerStatus: slots.composerStatus,
    hasModuleAgentRows,
    chordFor: keymap.chordFor,
    resumeOffered: () => composer.sessionControls.offered().primary === "resume",
    // eslint-disable-next-line solid/reactivity -- the terminal's accessors are static for the shell's lifetime
    openTabs: props.openTabs,
    // eslint-disable-next-line solid/reactivity -- the terminal's accessors are static for the shell's lifetime
    needsYouCount: props.needsYouCount,
  })
  const ModuleStrips = slots.Strips
  return (
    <box flexShrink={1} minHeight={0}>
      <Show when={runtimeFault()}>
        {(fault) => <RuntimeNotice notice={fault()} placement="composer" />}
      </Show>
      <Show when={signals.sessionState() !== null && signals.foregroundId()} keyed>
        {(id) => (
          // On a short screen the strips give up their rows, the lowest first, before the prompt gives up any.
          <box flexShrink={1000} minHeight={0} overflow="hidden">
            <ModuleStrips sessionId={id} width={lineWidth} />
          </box>
        )}
      </Show>
      <CapacityWaitNotice notices={signals.sessionNotices()} own={inChat()} width={lineWidth()} />
      <Composer
        ref={composer.mount}
        foregroundId={draftKey}
        agentState={signals.agentState}
        interruptible={signals.interruptible}
        pendingQuestion={signals.pendingQuestion}
        inChat={inChat}
        projectShell={() => projectShellPrompt({ signals, services, startChat: places.startChat, runShell: slots.runShell, drafts: composer.draftCache })}
        lineWidth={lineWidth}
        completableNames={commands.dispatch.completableNames}
        dispatchableNames={commands.dispatch.dispatchableNames}
        slashCatalog={composer.slashCatalog()}
        projectFiles={composer.projectFiles}
        promptPopupKeySlot={composer.popupKeySlot}
        promptAttachSlot={composer.attachSlot}
        spinnerSource={signals.spinnerStatusSource}
        promptBorderLayout={promptBorderLayout}
        needsYouCount={props.needsYouCount}
        onDismissUpdate={dismissUpdateStatus}
        history={composer.promptHistory}
        commandFrequency={composer.commandUses}
        clipboard={props.clipboard}
        onAttachmentWarning={(message) => services.showToast({ message, variant: "warning" })}
        onSubmit={commands.handleComposerSubmit}
        onRecallLocal={() => {
          const sessionId = signals.foregroundId()
          const local = sessionId ? composer.submissions.recallLocal(sessionId) : null
          const failedChat = local ? null : places.recallFailedChat()
          return local ?? (failedChat ? { kind: "input", input: failedChat } : null)
        }}
        onRecallQueued={() => {
          const sessionId = signals.foregroundId()
          return sessionId ? composer.submissions.recallQueued(sessionId, () => services.appService.query({ type: "recallQueuedMessage", sessionId })) : { kind: "history" }
        }}
        onAnswerQuestion={(toolUseId, answers) => settleQuestion(() => composer.chat.answerQuestion(toolUseId, answers))}
        onCancelQuestion={(toolUseId) => settleQuestion(() => composer.chat.cancelQuestion(toolUseId))}
        questionDock={QuestionDock}
        draftCache={composer.draftCache}
        onOpenSessions={modals.openSessionsModal}
        onModuleAction={overlays.activateModuleRow}
        onOpenModel={() => { void modals.openActiveModelPicker() }}
        onNew={() => { reportAsync(navigation.newChatInFront) }}
        onClose={navigation.closeFront}
        onNextTab={navigation.next}
        onOpenAgents={() => modals.openBackgroundModal({ tab: "agents" })}
        onOpenBackground={() => modals.openBackgroundModal({ tab: "commands" })}
        onRevealWatch={() => {
          const watch = signals.outputTranscript().unreadWatch?.()
          if (watch) props.navigateToProcess(watch.toolUseId)
        }}
        onResume={composer.sessionControls.resume}
        captureFocus={props.captureFocus}
      />
    </box>
  )
}
