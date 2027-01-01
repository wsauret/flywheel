import { formatActivity, formatElapsed, formatStreamedTokens } from "../../../protocol/client/format.js"
import type { ConnectionState, StreamPhase } from "../../../infra/substrate/events/output-blocks.js"
import type { SessionNotice } from "../../../infra/substrate/events/session-notice.js"
import { noticeSpinnerStatus } from "./spinner-status-notice.js"
import { advanceDisplayActivity, initialDisplayActivityState } from "./spinner-status-display-activity.js"
import {
  composeSegments,
  type AnimationInput,
  type AnimationState,
  type MetadataSegment,
  type SpinnerColorMode,
  type SpinnerStatus,
  type StatusAction,
} from "./spinner-status-model.js"
import { advanceAnimationInternals } from "./spinner-status-animation-advance.js"

const METADATA_SEP = "──"
export const STALL_THRESHOLDS = [10_000, 45_000, 300_000] as const
export const STALL_THRESHOLD_MS = STALL_THRESHOLDS[0]
const ACTIVITY_VERB_WIDTH = "Generating".length

function activityLabel(activity: StreamPhase | null): string {
  if (activity === null) return "Idle".padEnd(ACTIVITY_VERB_WIDTH)
  return formatActivity(activity === "tool_executing" ? "executing_tools" : activity).padEnd(ACTIVITY_VERB_WIDTH)
}

interface SegmentInputs {
  activity: StreamPhase | null
  streamedChars: number
  thinkingElapsedMs: number | null
  completedThinkingMs: number | null
}

function commandSegments(count: number, lines = 0): MetadataSegment[] {
  const segments: MetadataSegment[] = []
  if (lines > 0) segments.push({ text: `Watch · ${lines} new ${lines === 1 ? "line" : "lines"}`, colored: false, action: "watch" })
  if (count > 0) segments.push({ text: `${count} ${count === 1 ? "command" : "commands"} running`, colored: false, action: "background" })
  return segments
}

/** Idle still has a status when a control follows it. */
export const IDLE_STATUS: SpinnerStatus = { verb: activityLabel(null), segments: [], indicator: "circle", intensity: 0, colorMode: "normal" }

/** The width of a prompt status including the inset and spinner. */
export function statusLineWidth(status: SpinnerStatus, agents?: string): number {
  return 2 + statusLineParts(status, agents).reduce((sum, part) => sum + part.text.length, 0)
}

/** The columns that the key hints leave to the status: the spinner with a
 *  verb and the controls for agents, unread watch lines and running commands, or
 *  with the longest one-word verb when that is wider. The width is the same at
 *  rest, so no hint moves when a turn starts. */
export function reservedStatusWidth(runningCommands: number, unreadWatchLines: number, agents?: string): number {
  const controls = statusLineWidth({ ...IDLE_STATUS, segments: commandSegments(runningCommands, unreadWatchLines) }, agents)
  return Math.max(statusLineWidth(DISCONNECTED, agents), controls)
}

function buildSegments(s: SegmentInputs): MetadataSegment[] {
  const segs: MetadataSegment[] = []

  if (s.thinkingElapsedMs !== null && s.thinkingElapsedMs >= 1000) {
    segs.push({ text: `for ${formatElapsed(s.thinkingElapsedMs)}`, colored: false })
  }

  const streamed = formatStreamedTokens(s.streamedChars, s.activity === "waiting")
  if (streamed !== undefined) segs.push({ text: streamed, colored: false })

  if (s.completedThinkingMs !== null && s.completedThinkingMs >= 2000) {
    segs.push({ text: `thought for ${formatElapsed(s.completedThinkingMs)}`, colored: false })
  }

  return segs
}

const DISCONNECTED: SpinnerStatus = { verb: "Disconnected", segments: [], colorMode: "stalled", intensity: 1, indicator: "spinner" }

function connectionStatus(state: ConnectionState): SpinnerStatus | null {
  if (state === "down") return DISCONNECTED
  // Between runners the session is being re-seated, which is nobody's status.
  if (state === "reconnecting") return null
  if (state === "retrying") return { verb: "Retrying", segments: [], colorMode: "stalled", intensity: 0.5, indicator: "spinner" }
  if (state === "connecting") return { verb: "Connecting", segments: [], colorMode: "normal", intensity: 0.5, indicator: "spinner" }
  return null
}

interface BuildStatusInputs {
  terminalWidth: number
  compacting: boolean
  runningCommands: number
  unreadWatchLines?: number
  /** What a parked session waits on ("Waiting on parent"), which replaces
   *  the bare Waiting while the session waits on a reply. */
  waitingOn?: string | undefined
  notice?: SessionNotice | null
  nowMs?: number
}

export function initialAnimationState(seedChars: number, nowMs = Date.now()): AnimationState {
  return {
    activity: null,
    agentActive: false,
    backgroundWaitActive: false,
    connectionState: "connected",
    statusHeld: false,
    ...initialDisplayActivityState(nowMs),
    thinkingStartedAt: null,
    completedThinkingMs: null,
    thinkingEndedAt: null,
    // Snap to live chars rather than 0: on tab switch the new session may
    // already be mid-stream, so the spinner shows the correct token count
    // immediately and smooths only subsequent growth.
    displayedChars: seedChars,
    lastStreamingChars: seedChars,
    lastTokenTime: nowMs,
    timeSinceLastToken: 0,
    easedStallIntensity: 0,
    easedThinkingIntensity: 0,
    lastSampledAt: nowMs,
    lastEaseAt: nowMs,
  }
}

export function advanceAnimation(prev: AnimationState, input: AnimationInput, nowMs: number): AnimationState {
  // A park, compaction, notice, or connection problem is not a stall: no stall
  // time builds up under it, and the activity that follows starts neutral.
  const statusHeld = input.backgroundWaitActive || input.connectionState !== "connected" || input.compacting || input.notice !== null
  const { thinking, streaming, easing } = advanceAnimationInternals(prev, input, nowMs, STALL_THRESHOLD_MS, statusHeld)

  const display = advanceDisplayActivity(prev, { activity: input.activity, realChars: input.realChars, displayedChars: streaming.displayedChars, agentActive: input.agentActive, nowMs })

  return {
    activity: input.activity,
    rawActivitySince: display.rawActivitySince,
    displayActivity: display.displayActivity,
    displayActivitySince: display.displayActivitySince,
    candidateActivity: display.candidateActivity,
    candidateSince: display.candidateSince,
    mismatchSince: display.mismatchSince,
    agentActive: input.agentActive,
    backgroundWaitActive: input.backgroundWaitActive,
    connectionState: input.connectionState,
    statusHeld,
    thinkingStartedAt: thinking.thinkingStartedAt,
    completedThinkingMs: thinking.completedThinkingMs,
    thinkingEndedAt: thinking.thinkingEndedAt,
    displayedChars: streaming.displayedChars,
    lastStreamingChars: streaming.lastStreamingChars,
    lastTokenTime: streaming.lastTokenTime,
    timeSinceLastToken: streaming.timeSinceLastToken,
    easedStallIntensity: easing.easedStallIntensity,
    easedThinkingIntensity: easing.easedThinkingIntensity,
    lastSampledAt: nowMs,
    lastEaseAt: easing.lastEaseAt,
  }
}

export function buildStatus(state: AnimationState, live: BuildStatusInputs): SpinnerStatus | null {
  const notice = live.notice
  if (notice) return noticeSpinnerStatus(notice, live.terminalWidth, live.nowMs)

  const connStatus = connectionStatus(state.connectionState)
  if (connStatus) return connStatus

  if (live.compacting) {
    return { verb: "Compacting", segments: [], colorMode: "normal", intensity: 0, indicator: "spinner" }
  }

  const runningSegments = commandSegments(live.runningCommands, live.unreadWatchLines)
  if (state.backgroundWaitActive) {
    const verb = live.waitingOn ?? "Waiting on work"
    return { verb, segments: composeSegments(verb, runningSegments, live.terminalWidth), colorMode: "normal", intensity: 0, indicator: "spinner" }
  }
  if (!state.agentActive) {
    if (runningSegments.length === 0) return null
    return { ...IDLE_STATUS, segments: composeSegments(IDLE_STATUS.verb, runningSegments, live.terminalWidth) }
  }

  const activity = state.displayActivity ?? state.activity

  const verb = activityLabel(activity)
  const width = live.terminalWidth

  if (state.timeSinceLastToken >= STALL_THRESHOLD_MS) {
    const stalledSegments = [
      ...runningSegments,
      ...buildSegments({
        activity,
        streamedChars: state.displayedChars,
        thinkingElapsedMs: null,
        completedThinkingMs: null,
      }),
    ]
    const segments = composeSegments(verb, stalledSegments, width)
    return { verb, segments, colorMode: "stalled", intensity: state.easedStallIntensity, indicator: "spinner" }
  }

  const thinkingElapsedMs = state.thinkingStartedAt !== null ? state.lastSampledAt - state.thinkingStartedAt : null
  const allSegments = [
    ...runningSegments,
    ...buildSegments({
      activity,
      streamedChars: state.displayedChars,
      thinkingElapsedMs,
      completedThinkingMs: activity === "thinking" ? null : state.completedThinkingMs,
    }),
  ]
  const segments = composeSegments(verb, allSegments, width)
  const indicator = activity === null ? "circle" : "spinner"
  const colorMode: SpinnerColorMode = state.easedThinkingIntensity > 0 ? "thinking-long" : "normal"
  return { verb, segments, colorMode, intensity: state.easedThinkingIntensity, indicator }
}

export function statusEquals(a: SpinnerStatus | null, b: SpinnerStatus | null): boolean {
  if (a === null || b === null) return a === b
  if (a.verb !== b.verb || a.colorMode !== b.colorMode || a.intensity !== b.intensity || a.indicator !== b.indicator) return false
  if (a.segments.length !== b.segments.length) return false
  return a.segments.every((seg, i) => {
    const other = b.segments[i]
    return other !== undefined && seg.text === other.text && seg.colored === other.colored && seg.action === other.action
  })
}

/** Prompt-border status pieces: status text, ordinary muted metadata, and
 *  horizontal-rule filler that visually continues the prompt border. */
export interface StatusLinePart {
  text: string
  tone: "status" | "metadata" | "muted" | "border"
  action?: StatusAction
  truncate?: true
}


const BORDER_RULE = "─"
function displayVerb(verb: string): StatusLinePart[] {
  const normalized = verb.trim().replace(/(?:…|\.\.\.)+$/u, "")
  if (!["Idle", "Waiting", "Thinking", "Generating", "Executing"].includes(normalized)) {
    return [{ text: ` ${verb} `, tone: "status" }]
  }

  const borderFill = BORDER_RULE.repeat(Math.max(0, ACTIVITY_VERB_WIDTH - normalized.length))
  return borderFill
    ? [{ text: ` ${normalized} `, tone: "status" }, { text: borderFill, tone: "border" }]
    : [{ text: ` ${normalized} `, tone: "status" }]
}

/** Ordered text pieces of the prompt-border status label, excluding the
 *  animated spinner frame. Details are separated by horizontal-rule cells so
 *  the label reads as text woven into the border instead of text surrounded by gaps. */
export function statusLineParts(status: SpinnerStatus, agents?: string): StatusLinePart[] {
  const parts: StatusLinePart[] = displayVerb(status.verb)
  if (agents) parts.push({ text: METADATA_SEP, tone: "border" }, { text: ` ${agents} `, tone: "metadata", action: "agents" })
  for (const seg of status.segments) {
    parts.push(
      { text: METADATA_SEP, tone: "border" },
      { text: ` ${seg.text} `, tone: seg.colored ? "status" : "metadata", ...(seg.action ? { action: seg.action } : {}), ...(seg.truncate ? { truncate: true } : {}) },
    )
  }
  return parts
}
