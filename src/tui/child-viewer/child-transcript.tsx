/** @jsxImportSource @opentui/solid */

import { untrack, type Accessor, type JSX } from "solid-js"
import type { UserMessageBlock } from "../../infra/substrate/events/output-blocks.js"
import type { DiffColorMode } from "../../orchestration/config/schema/schema.js"
import type { AgentViewKind } from "../../protocol/client/commands/slash-route.js"
import type { BackgroundIndexState } from "../../protocol/client/work/background-index.js"
import type { ChildCardStatus } from "../../protocol/client/work/session-controls.js"
import type { SessionSurface } from "../hooks/state/sessions/create-session-surface.js"
import { LinkDirectoryProvider } from "../transcript/output-blocks/markdown/link-directory.js"
import { createNestedAgents, NestedAgentsProvider } from "../context/agent-cards/nested-agents.js"
import { InitialMessageProvider } from "../transcript/output-blocks/messages/user-message-block.js"
import type { RowProcessControls } from "../transcript/output-blocks/stop-affordance.js"
import { OutputWindow, type OutputWindowCommand } from "../transcript/output-window/output-window.js"
import type { TranscriptLayoutSlot } from "../transcript/output-window/output-window-scroll.js"
import type { SessionIntroProps } from "../transcript/welcome-notice.js"

/** What one session's transcript is drawn from. */
export interface ChildTranscriptSource {
  readonly surface: SessionSurface
  readonly layoutSlot: TranscriptLayoutSlot
  readonly sessionIntro: Omit<SessionIntroProps, "availableWidth" | "sessionKind">
}

/** How a child view draws every transcript that it shows. */
export interface ChildTranscriptOptions {
  /** The kind of agent this view shows, which a command refused here names. */
  readonly agentKind: AgentViewKind
  readonly createProcessControls: (sessionId: string) => RowProcessControls
  readonly showThinking: Accessor<boolean>
  readonly diffColors: () => DiffColorMode
  /** The held index of the viewed session, whose nested agents hang under its subagents' lines. */
  readonly backgroundIndex: (sessionId: string) => BackgroundIndexState
  /** What a child of the viewed session waits on, for its card. */
  readonly childStatus: (childSessionId: string, parentSessionId: string) => ChildCardStatus
  /** The directory that the relative paths of the viewed session mean. */
  readonly linkDirectory: (sessionId: string) => string | undefined
  readonly ensureChildViews: (sessionIds: readonly string[]) => void
  readonly width: number
  /** The recalled messages, whose queued rows no longer show. */
  readonly recalledSubmissions?: ReadonlySet<string>
  readonly initialMessageLabel?: (block: UserMessageBlock) => string
  /** Draws what follows the conversation's last row and scrolls with it. */
  readonly transcriptEnd?: () => JSX.Element
}

/** The transcript of the one session that `sessionId` names for the whole mount, because an output window keeps one
 *  session's layout. Its source answers for that session alone, so an earlier conversation can stay on screen while the
 *  view around it already addresses the next one. */
export function ChildTranscript(props: ChildTranscriptOptions & {
  readonly sessionId: string
  readonly source: ChildTranscriptSource
  readonly command: OutputWindowCommand | undefined
}) {
  const { surface, layoutSlot, sessionIntro } = untrack(() => props.source)
  const processControls = untrack(() => props.createProcessControls(props.sessionId))
  const nested = createNestedAgents(() => props.backgroundIndex(props.sessionId))
  const linkDirectory = () => props.linkDirectory(props.sessionId)
  const initialMessageId = () => {
    if (!props.initialMessageLabel) return undefined
    const range = surface.transcript.visibleRange()
    const first = range?.blocks[0]
    return range?.window.startBlockIndex === 0 && first?.kind === "userMessage" && !first.injected ? first.id : undefined
  }
  return <InitialMessageProvider value={{ id: initialMessageId, label: (block) => props.initialMessageLabel?.(block) ?? "" }}><LinkDirectoryProvider value={linkDirectory}><NestedAgentsProvider value={nested}><OutputWindow
    transcript={surface.transcript}
    layoutSlot={layoutSlot}
    sessionIntro={{ ...sessionIntro, sessionKind: () => props.agentKind, availableWidth: () => props.width }}
    recalledSubmissions={props.recalledSubmissions}
    running={surface.agentState() === "active"}
    command={props.command}
    showThinking={props.showThinking()}
    streamingToolText={surface.streamingToolText()}
    diffColors={props.diffColors}
    onNearEdge={surface.pageOutput}
    processControls={processControls}
    childStatus={(childSessionId) => props.childStatus(childSessionId, props.sessionId)}
    ensureChildViews={props.ensureChildViews}
    {...(props.transcriptEnd === undefined ? {} : { end: props.transcriptEnd })}
  /></NestedAgentsProvider></LinkDirectoryProvider></InitialMessageProvider>
}
