import type { CliRenderer, NativeSession } from "@opentui/core"

/** The renderer's NativeSession, which orders control output between frames. */
export type NativeOutput = Pick<NativeSession, "write" | "idle">

export interface TerminalWriter {
  /** Queues bytes that must all reach the terminal, in order, such as a page. */
  append(bytes: Uint8Array): void
  /** Holds the latest bytes of one value that the terminal keeps, such as a
   *  color or a status. A newer value replaces a pending one, and undefined
   *  cancels it. Appended bytes go first. */
  replace(bytes: Uint8Array | undefined): void
}

/**
 * Writes control sequences through the renderer's NativeSession, so control
 * output cannot interrupt a frame. A refused write waits for idle, then
 * retries. Nothing is written after the renderer is destroyed.
 */
export function createTerminalWriter(output: NativeOutput, renderer: Pick<CliRenderer, "isDestroyed">): TerminalWriter {
  const appended: Uint8Array[] = []
  let latest: Uint8Array | undefined
  let waiting = false
  const retryWhenIdle = (): void => {
    waiting = true
    void output.idle().then(() => {
      waiting = false
      flush()
    }, () => {
      // The renderer owns native output failures. A failed idle wait cannot drain.
      waiting = false
      appended.length = 0
      latest = undefined
    })
  }
  const pending = (): Uint8Array | undefined => appended[0] ?? latest
  const flush = (): void => {
    if (waiting) return
    for (let bytes = pending(); bytes !== undefined && !renderer.isDestroyed; bytes = pending()) {
      if (!output.write(bytes)) {
        retryWhenIdle()
        return
      }
      if (appended.length > 0) appended.shift()
      else latest = undefined
    }
  }
  return {
    append(bytes) {
      appended.push(bytes)
      flush()
    },
    replace(bytes) {
      latest = bytes
      flush()
    },
  }
}
