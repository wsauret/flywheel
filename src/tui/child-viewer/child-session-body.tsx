/** @jsxImportSource @opentui/solid */

import type { AgentViewKind } from "../../protocol/client/commands/slash-route.js"
import { createEffect, createSignal, onCleanup, Show, untrack, type Accessor, type JSX } from "solid-js"
import type { TextareaRenderable } from "@opentui/core"
import { selectPrimarySessionNotice, sessionNoticeChannel } from "../../infra/substrate/events/session-notice.js"
import type { DiffColorMode } from "../../orchestration/config/schema/schema.js"
import type { RoleAssignmentView } from "../../protocol/auth/role-protocol-types.js"
import { subagentOutcomeNotice, type ChildCardStatus } from "../../protocol/client/work/session-controls.js"
import { OutputWindow, type OutputWindowCommand, type OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import type { TranscriptLayoutSlot } from "../transcript/output-window/output-window-scroll.js"
import type { RowProcessControls } from "../transcript/output-blocks/stop-affordance.js"
import type { SessionIntroProps } from "../transcript/welcome-notice.js"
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
import { InitialMessageProvider } from "../transcript/output-blocks/messages/user-message-block.js"
import type { UserMessageBlock } from "../../infra/substrate/events/output-blocks.js"
import type { ChatInput, ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import type { QueuedRecallAnswer } from "../../protocol/client/chat/chat-submissions.js"
import { useWrappedLineCount } from "../terminal/text.js"

/** A hidden composer keeps its draft. */
export interface ChildMessaging {
  readonly ready?: () => boolean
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

export interface ChildSessionBodyProps {
  readonly sessionId: string
  readonly input: ChildSessionBodyInput
  readonly layoutSlot: TranscriptLayoutSlot
  readonly createProcessControls: (sessionId: string) => RowProcessControls
  readonly sessionIntro: Omit<SessionIntroProps, "availableWidth" | "sessionKind">
  readonly showThinking: Accessor<boolean>
  readonly diffColors: () => DiffColorMode
  readonly active: Accessor<boolean>
  readonly focused: Accessor<boolean>
  readonly modelLabel: () => string | undefined
  /** Opens the model picker of the shown session's serving seat, under the
   *  session's own title, which names its agent. */
  readonly onOpenModel: (agentName: string) => void
  /** Where this view registers as a transcript the person may see, so Model
   *  and effort reaches this agent while its view is in front. */
  readonly transcriptInView: Pick<TranscriptInView, "show">
  /** The kind of agent this view shows, which a command refused here names. */
  readonly agentKind: AgentViewKind
  readonly onOpenBackground: (target: BackgroundModalTarget) => void
  /** Follows the background index of the shown session while this view is
   *  open, so its background list opens on held rows. Returns the end. */
  readonly followBackground: (sessionId: string) => () => void
  readonly roleView: (sessionId: string) => RoleAssignmentView | undefined
  /** What a child of the viewed session waits on, for its card. */
  readonly childStatus: (childSessionId: string, parentSessionId: string) => ChildCardStatus
  readonly ensureChildViews: (sessionIds: readonly string[]) => void
  readonly surface: SessionSurface
  readonly width: number
  readonly height: number
  readonly header: JSX.Element
  readonly navigation: JSX.Element
  readonly messaging: ChildMessaging
  /** The recalled messages, whose queued rows no longer show. */
  readonly recalledSubmissions?: ReadonlySet<string>
  readonly placeholder: string
  readonly initialMessageLabel?: (block: UserMessageBlock) => string
  /** Draws what follows the conversation's last row and scrolls with it. */
  readonly transcriptEnd?: () => JSX.Element
  readonly controls: Accessor<{
    readonly interrupt?: () => void
    readonly resume?: () => void
    readonly stop?: () => void
  }>
}

/** Ordinary child conversation, independent of modal or workflow chrome.
 * The caller owns the surface lifetime and supplies admitted messaging and controls. */
export function ChildSessionBody(props: ChildSessionBodyProps) {
  const wrappedLineCount = useWrappedLineCount()
  const { theme } = useTheme()
  const editor = untrack(() => props.input.mountEditor())
  const geometry = () => composerBodyGeometry(props.width, props.input.lines())
  const surface = untrack(() => props.surface)
  const processControls = untrack(() => props.createProcessControls(props.sessionId))
  const [outputCommand, setOutputCommand] = createSignal<OutputWindowCommand>()
  let outputCommandId = 0
  const navigateToProcess = (entryId: string) => setOutputCommand({ id: ++outputCommandId, type: "block", entryId })
  // The model control shows only once the session's row names its kind, so
  // the row that holds its title is there.
  const openModel = (): void => { const row = surface.summary(); if (row !== null) props.onOpenModel(row.title) }
  untrack(() => {
    props.input.bindOutput((type) => { setOutputCommand({ id: ++outputCommandId, type }) })
    props.input.bindMessaging(props.messaging)
    props.transcriptInView.show({
      active: props.active, openModel, kind: props.agentKind, sessionId: props.sessionId,
      editable: () => props.messaging.shown() && props.messaging.admits(),
    })
    onCleanup(props.followBackground(props.sessionId))
  })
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
  const modelReading = () => surface.sessionKind() === null ? undefined : props.modelLabel()
  const outcomeNotice = () => subagentOutcomeNotice(surface.summary())
  const outcomeNoticeLines = () => { const notice = outcomeNotice(); return notice === undefined ? 0 : wrappedLineCount(notice, composerBodyGeometry(props.width, 1).width) }
  const initialMessageId = () => {
    if (!props.initialMessageLabel) return undefined
    const range = surface.transcript.visibleRange()
    const first = range?.blocks[0]
    return range?.window.startBlockIndex === 0 && first?.kind === "userMessage" && !first.injected ? first.id : undefined
  }
  const border = createPromptBorderChunks({
    theme, layout: () => ({ modelLabel: modelReading(), hints: [], update: undefined, sessionsClickHint: null }),
    lineWidth: () => props.width, status: () => props.active() ? spinnerStatus() : null,
  })
  return <box flexDirection="column" width={props.width} height={props.height} gap={1}>
    {props.header}
    <Show when={surface.loadResult()?.loadError}>{(message) => <text fg={theme.error}>{message()}</text>}</Show>
    <box flexGrow={1} minHeight={0} flexShrink={1} flexDirection="column" gap={1}>
      <box flexGrow={1} minHeight={0} flexShrink={1} flexDirection="column">
        <Show when={props.active() && surface.sessionKind()}>{(kind) =>
          <InitialMessageProvider value={{ id: initialMessageId, label: (block) => props.initialMessageLabel?.(block) ?? "" }}><OutputWindow
            transcript={surface.transcript}
            layoutSlot={props.layoutSlot}
            sessionIntro={{ ...props.sessionIntro, sessionKind: kind, availableWidth: () => props.width }}
            recalledSubmissions={props.recalledSubmissions}
            running={surface.agentState() === "active"}
            command={outputCommand()}
            showThinking={props.showThinking()}
            streamingToolText={surface.streamingToolText()}
            diffColors={props.diffColors}
            onNearEdge={surface.pageOutput}
            processControls={processControls}
            roleView={props.roleView}
            childStatus={(childSessionId) => props.childStatus(childSessionId, props.sessionId)}
            ensureChildViews={props.ensureChildViews}
            {...(props.transcriptEnd === undefined ? {} : { end: props.transcriptEnd })}
          /></InitialMessageProvider>
        }</Show>
      </box>
      <CapacityWaitNotice notices={notices()} own={false} width={props.width} />
      <Show when={props.agentKind !== "workflow-agent" || props.messaging.shown()}>
        <ComposerFrame theme={theme} width={props.width} bodyHeight={props.messaging.shown() ? geometry().height : outcomeNoticeLines()}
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
            background: () => props.onOpenBackground({
              sessionId: props.sessionId,
              streamingToolText: surface.streamingToolText,
              navigateToProcess,
            }),
          }}>
          <Show when={props.messaging.shown()} fallback={<Show when={outcomeNotice()}>{(notice) => <text fg={theme.textMuted} wrapMode="word">{notice()}</text>}</Show>}>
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
