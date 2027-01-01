/** @jsxImportSource @opentui/solid */

import { createEffect, createMemo, createRenderEffect, createSignal, on, onCleanup, Show, untrack, type Accessor, type JSX } from "solid-js"
import type { TextareaRenderable } from "@opentui/core"
import { selectPrimarySessionNotice, sessionNoticeChannel } from "../../infra/substrate/events/session-notice.js"
import type { Held } from "../../protocol/runtime/reading.js"
import type { RoleAssignmentView } from "../../protocol/auth/role-protocol-types.js"
import { agentsHeader, runningCommandCount, type AgentsHeader, type BackgroundTab } from "../../protocol/client/work/background-index.js"
import { AgentsCount } from "../components/chrome/agents-count.js"
import { subagentOutcomeNotice } from "../../protocol/client/work/session-controls.js"
import type { OutputWindowCommand, OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import type { SessionSurface } from "../hooks/state/sessions/create-session-surface.js"
import type { BackgroundModalTarget } from "../hooks/overlays/modals/use-background-modal.js"
import type { TranscriptInView } from "../hooks/transcript/transcript-in-view.js"
import { useTheme } from "../context/theme.js"
import { useTickPool } from "../context/tick-pool-context.js"
import { createSpinnerStatus, spinnerAnimates } from "../components/activity/create-spinner-status.js"
import { Button } from "../components/controls/button.js"
import type { ComposerEditor } from "../components/composer/suggestions/composer-editor.js"
import { ComposerBody, ComposerFrame, composerBodyGeometry } from "../components/composer/frame/composer-frame.js"
import { CapacityWaitNotice } from "../components/notices/capacity-wait-notice.js"
import { createPromptBorderChunks } from "../components/composer/frame/composer-border-labels.js"
import { composerTopLabels } from "../components/composer/frame/composer-border-layout.js"
import { READING_RETRY_HOTKEY } from "../components/modal/reading-retry.js"
import { ReadingView } from "../components/modal/reading-view.js"
import type { ChatInput, ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import type { QueuedRecallAnswer } from "../../protocol/client/chat/chat-submissions.js"
import { useWrappedLineCount } from "../terminal/text.js"
import { ChildTranscript, type ChildTranscriptOptions, type ChildTranscriptSource } from "./child-transcript.js"

/** A hidden composer keeps its draft. */
export interface ChildMessaging {
  readonly ready?: () => boolean
  /** Whether the session that the composer addresses is known to take a
   *  message now. A shown composer that does not admit one keeps its draft. */
  readonly admits: Accessor<boolean>
  readonly shown: Accessor<boolean>
  /** Sends to `to`, the session that the composer addressed when the person
   *  sent, which a view that moves can leave while an image loads. Resolves
   *  true only after runtime acceptance. */
  send(input: ChatInput, to: string | undefined): Promise<boolean>
  /** The session that the composer addresses now. */
  readonly sessionId?: Accessor<string | undefined>
  /** Without it, Up opens history. */
  recall?(): QueuedRecallAnswer
  /** Gives an unsent draft of a finished child to the chat that the view returns to. */
  returnDraft?(input: ChatInputLike): void
}

/** The caller retains input across body mounts; the body binds output and messaging on mount. */
export interface ChildSessionBodyInput {
  readonly text: Accessor<string>
  readonly lines: Accessor<number>
  mountEditor(): ComposerEditor
  attach(prompt: TextareaRenderable): void
  focus(): void
  submit(): void
  bindOutput(dispatch: (command: OutputWindowCommandType) => void): void
  bindMessaging(messaging: ChildMessaging): void
}

export interface ChildSessionBodyProps extends ChildTranscriptOptions {
  /** The session that the controls, the composer and the status are of, or
   *  undefined while the shown agent has none. It can change in place. */
  readonly sessionId: string | undefined
  /** The session whose transcript shows. It can be an earlier session of the
   *  same agent while the transcript of `sessionId` is read. */
  readonly transcript: Held<string>
  readonly transcriptOf: (sessionId: string) => ChildTranscriptSource
  /** Shown in place of a transcript that the agent never had. */
  readonly withoutTranscript?: JSX.Element
  /** Reads what failed again. */
  readonly onRetry: () => void
  readonly input: ChildSessionBodyInput
  readonly active: Accessor<boolean>
  readonly focused: Accessor<boolean>
  readonly modelLabel: () => string | undefined
  /** Opens the model picker of the shown session's serving seat, under the
   *  session's own title, which names its agent. */
  readonly onOpenModel: (agentName: string) => void
  /** Where this view registers as a transcript the person may see, so Model
   *  and effort reaches this agent while its view is in front. */
  readonly transcriptInView: Pick<TranscriptInView, "show">
  readonly onOpenBackground: (target: BackgroundModalTarget, tab: BackgroundTab) => void
  readonly hasModuleAgentRows?: (sessionId: string) => boolean
  /** Follows the background index of the shown session while this view is
   *  open, so its agents list opens on held rows. Returns the end. */
  readonly followBackground: (sessionId: string) => () => void
  /** The model assignments of a session, which its header and its model control read. */
  readonly roleView: (sessionId: string) => RoleAssignmentView | undefined
  /** Follows `sessionId`. */
  readonly surface: SessionSurface
  readonly height: number
  readonly header: JSX.Element
  readonly navigation: JSX.Element
  readonly messaging: ChildMessaging
  readonly placeholder: string
  readonly controls: Accessor<{
    readonly interrupt?: () => void
    readonly resume?: () => void
    readonly stop?: () => void
  }>
}

/** What the client supplies to show one child session, whichever view shows it. */
export type ChildSessionViewProps = Pick<ChildTranscriptSource, "layoutSlot" | "sessionIntro">
  & Pick<ChildSessionBodyProps, "createProcessControls" | "showThinking" | "diffColors" | "modelLabel" | "onOpenModel" | "transcriptInView" | "onOpenBackground" | "hasModuleAgentRows" | "followBackground" | "backgroundIndex" | "roleView" | "childStatus" | "linkDirectory" | "ensureChildViews">

/** Ordinary child conversation, independent of modal or workflow chrome. It
 * stays mounted while its caller moves it to another session: the composer
 * keeps its text and its focus, and only the transcript is of one session.
 * The caller owns the surface lifetime and supplies admitted messaging and controls. */
export function ChildSessionBody(props: ChildSessionBodyProps) {
  const wrappedLineCount = useWrappedLineCount()
  const { theme } = useTheme()
  const editor = untrack(() => props.input.mountEditor())
  const geometry = () => composerBodyGeometry(props.width, props.input.lines())
  const surface = untrack(() => props.surface)
  const [outputCommand, setOutputCommand] = createSignal<OutputWindowCommand>()
  let outputCommandId = 0
  const navigateToProcess = (entryId: string) => setOutputCommand({ id: ++outputCommandId, type: "block", entryId })
  // The model control shows only once the session's row names its kind, so
  // the row that holds its title is there.
  const openModel = (): void => { const row = surface.summary(); if (row !== null) props.onOpenModel(row.title) }
  untrack(() => {
    props.input.bindOutput((type) => { setOutputCommand({ id: ++outputCommandId, type }) })
    props.input.bindMessaging(props.messaging)
  })
  // Each session registers a view of its own, because a command that waits
  // compares the view that it started from with the one in front.
  createRenderEffect(on(() => props.sessionId, (sessionId) => {
    if (sessionId === undefined) return
    props.transcriptInView.show({
      active: props.active, openModel, kind: props.agentKind, sessionId,
      editable: () => props.messaging.shown() && props.messaging.admits(),
    })
    // A nested agent opens with no transcript of its parent in front, so nothing else read its model yet.
    props.ensureChildViews([sessionId])
    onCleanup(props.followBackground(sessionId))
  }))
  const index = () => props.sessionId === undefined ? undefined : props.backgroundIndex(props.sessionId)
  const runningCommands = createMemo(() => runningCommandCount(index()))
  const agents = createMemo<AgentsHeader | undefined>((shown) => agentsHeader(index(), shown, props.sessionId !== undefined && props.hasModuleAgentRows?.(props.sessionId)))
  const openBackground = (tab: BackgroundTab): void => {
    if (props.sessionId !== undefined) props.onOpenBackground({ sessionId: props.sessionId, streamingToolText: surface.streamingToolText, navigateToProcess }, tab)
  }
  const notices = () => surface.summary()?.notices ?? []
  const statusNotice = () => selectPrimarySessionNotice(notices().filter((notice) => sessionNoticeChannel(notice) === "status"))
  const spinnerSource = {
    sessionId: surface.sessionId,
    status: surface.status,
    streamingOutputChars: surface.streamingOutputChars,
    unreadWatchLines: () => surface.transcript.unreadWatch?.()?.newLines ?? 0,
    agentState: surface.agentState,
    waitingOnBackgroundWork: surface.waitingOnBackgroundWork,
    parentSessionId: () => surface.summary()?.parentSessionId,
    compactionStartedAt: () => surface.status()?.compactionStartedAt ?? null,
    notice: statusNotice,
  }
  const spinnerTick = useTickPool().createSharedTick(50, () => props.active() && spinnerAnimates(spinnerSource))
  const { status: spinnerStatus } = createSpinnerStatus({ source: spinnerSource, terminalWidth: () => props.width, tick: spinnerTick })
  const outcomeNotice = () => subagentOutcomeNotice(surface.summary())
  const outcomeNoticeLines = () => { const notice = outcomeNotice(); return notice === undefined ? 0 : wrappedLineCount(notice, composerBodyGeometry(props.width, 1).width) }
  const showFrame = () => props.agentKind !== "workflow-agent" || props.messaging.shown()
  const border = createPromptBorderChunks({
    theme, layout: () => ({ ...composerTopLabels({ terminalWidth: props.width, agents: agents(), runningCommands: runningCommands(), modelLabel: props.modelLabel(), update: undefined }), hints: [], sessionsClickHint: null }),
    lineWidth: () => props.width, status: () => props.active() ? spinnerStatus() : null,
  })
  return <box flexDirection="column" width={props.width} height={props.height} gap={1}>
    <box flexDirection="row" flexShrink={0}>
      <box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">{props.header}</box>
      <Show when={!showFrame() && agents()}>{(header) => <AgentsCount header={header()} onOpen={() => openBackground("agents")} />}</Show>
    </box>
    <box flexGrow={1} minHeight={0} flexShrink={1} flexDirection="column" gap={1}>
      <box flexGrow={1} minHeight={0} flexShrink={1} flexDirection="column">
        <ReadingView of={props.transcript} what="the transcript" idle={props.withoutTranscript} retry={{ hotkey: READING_RETRY_HOTKEY, run: props.onRetry }}>{(shown) =>
          <Show when={props.active() && shown()} keyed>{(sessionId) =>
            <ChildTranscript {...props} sessionId={sessionId} source={props.transcriptOf(sessionId)} command={outputCommand()} />
          }</Show>
        }</ReadingView>
      </box>
      <CapacityWaitNotice notices={notices()} own={false} width={props.width} />
      <Show when={showFrame()}>
        <ComposerFrame theme={theme} width={props.width} bodyHeight={outcomeNoticeLines() + (props.messaging.shown() ? geometry().height : 0)}
          popupHeight={props.messaging.shown() ? editor.popupHeight() : 0}
          popupNote={editor.popupNote()}
          popup={<editor.Popup width={geometry().width} />}
          topRightChunks={border.topRightChunks} bottomLeftChunks={border.bottomLeftChunks} bottomRightChunks={border.bottomRightChunks}
          controls={border.controls} onMouseDown={() => { if (props.messaging.shown()) props.input.focus() }}
          actions={{
            model: openModel,
            watch: () => {
              const watch = surface.transcript.unreadWatch?.()
              if (watch) navigateToProcess(watch.toolUseId)
            },
            agents: () => openBackground("agents"),
            background: () => openBackground("commands"),
          }}>
          <Show when={outcomeNotice()}>{(notice) => <text fg={theme.textMuted} wrapMode="word">{notice()}</text>}</Show>
          <Show when={props.messaging.shown()}>
            <ComposerBody theme={theme} width={props.width} lines={props.input.lines()} text={props.input.text()}
              placeholder={props.placeholder} onSubmit={props.input.submit}
              attach={(prompt) => {
                props.input.attach(prompt)
                createEffect(() => { if (props.focused()) prompt.focus(); else prompt.blur() })
                onCleanup(() => prompt.blur())
              }}>
              <editor.Ghost top={geometry().top} />
            </ComposerBody>
          </Show>
        </ComposerFrame>
      </Show>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        {props.navigation}
        <box flexDirection="row" gap={1}>
          <Show when={props.controls().interrupt}>{(action) => <Button label="Interrupt" onPress={() => action()()} />}</Show>
          <Show when={props.controls().resume}>{(action) => <Button label="Resume" onPress={() => action()()} />}</Show>
          <Show when={props.controls().stop}>{(action) => <Button label="Cancel" onPress={() => action()()} />}</Show>
        </box>
      </box>
    </box>
  </box>
}
