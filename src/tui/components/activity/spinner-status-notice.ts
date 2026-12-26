import type { SessionNotice } from "../../../infra/substrate/events/session-notice.js"
import { composeSegments, type MetadataSegment, type SpinnerStatus } from "./spinner-status-model.js"

export function noticeSpinnerStatus(notice: SessionNotice, width: number, nowMs = Date.now()): SpinnerStatus {
  // Only status-channel notices reach this line (shell-state routes pinned
  // and toast presentations to their own surfaces), so every notice here is
  // in-flight progress.
  const retry = notice.retry
  const verb = retry
    ? "Retrying"
    : notice.severity === "error"
      ? "Disconnected"
      : "Waiting"
  // A capacity wait states its title and details in CapacityWaitNotice above the prompt.
  const segments: MetadataSegment[] = notice.wait ? [] : [{ text: notice.title, colored: notice.severity !== "info" }]
  if (retry) {
    const attempt = retry.maxRetries ? `${retry.count}/${retry.maxRetries}` : `${retry.count}`
    segments.push({ text: `retry ${attempt}`, colored: false })
    const remainingMs = retry.nextAttemptAt !== undefined
      ? Math.max(0, retry.nextAttemptAt - nowMs)
      : retry.delayMs
    if (remainingMs !== undefined) segments.push({ text: formatNoticeDelay(remainingMs), colored: true })
  }
  if (notice.action) {
    segments.push({ text: notice.action.command ?? notice.action.label, colored: true })
  }
  // A wait for capacity ends on its own, so it is no stall and stays neutral (PI-INTERACTION-066).
  const neutral = notice.wait !== undefined || notice.severity === "info"
  return {
    verb,
    segments: composeSegments(verb, segments, width),
    colorMode: neutral ? "normal" : "stalled",
    intensity: neutral ? 0 : notice.severity === "error" ? 1 : 0.5,
    indicator: "spinner",
  }
}

function formatNoticeDelay(delayMs: number): string {
  if (delayMs < 1000) return `${Math.max(0, Math.round(delayMs))}ms`
  return `${Math.ceil(delayMs / 1000)}s`
}
