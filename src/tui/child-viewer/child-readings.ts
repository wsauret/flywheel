import { hold, IDLE, READING, type Held, type Reading } from "../../protocol/runtime/reading.js"
import type { SessionRow } from "../../protocol/runtime/app-service-types.js"
import type { SessionSurface } from "../hooks/state/sessions/create-session-surface.js"

/** The session to draw once `surface` has something of its transcript to show. A transcript that the runtime has none of
 *  is ready, because its pane states why. */
export function transcriptReading(surface: Pick<SessionSurface, "sessionId" | "transcript">): Reading<string> {
  const sessionId = surface.sessionId()
  const window = surface.transcript.visibleRange()
  if (sessionId === undefined || window === undefined || window.status.kind === "loading") return READING
  if (window.status.kind !== "recovery-failed") return { kind: "ready", value: sessionId }
  const failed = { kind: "failed", cause: window.status.message } as const
  return window.blocks.length === 0 ? failed : { kind: "ready", value: sessionId, newer: failed }
}

/** The row that a child's controls and messages act on, or null for a session that is gone. */
export function rowReading(surface: Pick<SessionSurface, "sessionId" | "summary" | "loadResult">): Held<SessionRow | null> {
  const row = surface.summary()
  const loaded = surface.loadResult()
  const failed = loaded?.loadError === undefined ? undefined : { kind: "failed", cause: loaded.loadError } as const
  return hold<SessionRow | null>(IDLE, surface.sessionId(), row !== null || (loaded !== undefined && failed === undefined)
    ? { kind: "ready", value: row, newer: failed } : failed ?? READING)
}
