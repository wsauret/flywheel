import { Log } from "./log.js"

const enabled = process.env.FLYWHEEL_BOOT_TRACE === "1"
const startedAt = performance.now()

export function startupTrace(label: string): void {
  if (!enabled) return
  const elapsedMs = Math.round(performance.now() - startedAt)
  Log.writeDiagnosticStderr(`[boot +${elapsedMs}ms] ${label}\n`)
}

interface FrameSource {
  readonly frameId: number
  on(event: "frame", listener: (frame: { frameId: number }) => void): void
  off(event: "frame", listener: (frame: { frameId: number }) => void): void
}

/** Traces the shell mount and then the first frame drawn after it, which the
 * release gate times startup by. A terminal reply that arrives before the mount
 * can present a frame of the empty tree, so the earlier first frame does not
 * show content. */
export function traceShellMount(renderer: FrameSource): void {
  startupTrace("shell onMount")
  if (!enabled) return
  const mountFrameId = renderer.frameId
  const contentFrame = (frame: { frameId: number }): void => {
    if (frame.frameId <= mountFrameId) return
    startupTrace("content frame")
    renderer.off("frame", contentFrame)
  }
  renderer.on("frame", contentFrame)
}
