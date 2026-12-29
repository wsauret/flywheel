import { reconnectBackoffMs } from "../../../../src/protocol/runtime/reconnect-backoff.js"
import type { InputReloadCheckpoint } from "./input-reload-checkpoint.js"

/** A first submission cannot be replayed until its chat has an address. */
export class NewChatInputPending extends Error {}

/** Captures owners only after preparation. Accepted changes during storage writes
 *  restart the save; admission closes synchronously with the final comparison.
 *
 *  A refused build is reported once and cannot attach again, so a replacement
 *  that failed is tried again until one commits: after a growing wait while the
 *  page shows, and at once when the page returns to the foreground. An Exit is
 *  the person's own request and is never repeated. */
export function createInputReload(options: {
  /** The mount's lifetime. Its abort ends every attempt and wait. */
  readonly signal?: AbortSignal
  /** Whether the page shows. Absent, it always does. */
  readonly visible?: () => boolean
  readonly prepare: (signal: AbortSignal) => Promise<void>
  readonly settled: () => Promise<void>
  readonly capture: () => InputReloadCheckpoint
  readonly save: (checkpoint: InputReloadCheckpoint) => Promise<void>
  readonly hold: () => () => void
  readonly commit: (signal: AbortSignal) => Promise<void>
  readonly report: (message: string) => void
  /** A replacement that was reported as failed is about to commit. */
  readonly recovered?: () => void
}) {
  const lifetime = options.signal ?? new AbortController().signal
  const visible = options.visible ?? (() => true)
  let replacing: { readonly exiting: boolean; readonly done: Promise<void> } | undefined
  /** The preparation in flight. Its abort starts a fresh one. */
  let preparation: AbortController | undefined
  /** The failed replacement that waits for its next attempt. */
  let retry: { readonly timer: ReturnType<typeof setTimeout> | undefined } | undefined
  let failures = 0
  /** The notice that the person sees, until a replacement commits. */
  let reported: string | undefined

  const endRetry = () => {
    clearTimeout(retry?.timer)
    retry = undefined
  }
  lifetime.addEventListener("abort", endRetry, { once: true })

  const prepare = async () => {
    for (;;) {
      const current = new AbortController()
      preparation = current
      const signal = AbortSignal.any([lifetime, current.signal])
      const ended = Promise.withResolvers<void>()
      const end = () => ended.resolve()
      signal.addEventListener("abort", end)
      try {
        await Promise.race([options.prepare(signal), ended.promise])
        if (!current.signal.aborted) return
      } catch (cause) {
        if (!current.signal.aborted) throw cause
      } finally {
        signal.removeEventListener("abort", end)
        preparation = undefined
      }
    }
  }
  const run = async (exit?: (checkpoint: InputReloadCheckpoint) => void, cancelled?: AbortSignal) => {
    let release: (() => void) | undefined
    let committed = false
    try {
      if (!exit) {
        endRetry()
        await prepare()
      }
      // oxlint-disable-next-line no-unreachable-loop -- false positive: `continue` repeats this loop, which oxlint misreads inside a try with catch and finally
      for (;;) {
        await options.settled()
        if (lifetime.aborted) return
        const checkpoint = options.capture()
        const revision = JSON.stringify(checkpoint)
        await options.save(checkpoint)
        await options.settled()
        if (lifetime.aborted || cancelled?.aborted) return
        if (revision !== JSON.stringify(options.capture())) continue
        release = options.hold()
        if (exit) exit(checkpoint)
        else {
          if (reported !== undefined) options.recovered?.()
          reported = undefined
          await options.commit(lifetime)
        }
        committed = true
        return
      }
    } catch (cause) {
      release?.()
      if (lifetime.aborted) return
      const message = cause instanceof NewChatInputPending
        ? `Flywheel could not ${exit ? "exit" : "reload"}. Wait for the new session to open or take back its failed message, then try again.`
        : exit
        ? "Flywheel could not exit because it could not save your input. Your unsent input is still here."
        : "Flywheel could not replace this client. Your unsent input is still here."
      if (!exit) {
        const shown = visible()
        retry = { timer: shown ? setTimeout(() => { if (visible()) void replace() }, reconnectBackoffMs(failures++)) : undefined }
        // The return to the foreground tries again at once, so only a failure
        // that the person can see is worth a notice, and not the same twice.
        if (!shown || reported === message) return
        reported = message
      }
      options.report(message)
    } finally {
      if (!committed) replacing = undefined
    }
  }
  /** Exit skips replacement preparation. A cancelled project switch leaves the draft editable even if its save is already in flight. */
  const replace = async (exit?: (checkpoint: InputReloadCheckpoint) => void, cancelled?: AbortSignal): Promise<void> => {
    const exiting = exit !== undefined
    // A mismatch is delivered only once. Coalesce repeats, but let a
    // different request proceed when the first handoff fails.
    if (replacing && replacing.exiting !== exiting) await replacing.done
    if (lifetime.aborted) return
    replacing ??= { exiting, done: run(exit, cancelled) }
    return replacing.done
  }
  return {
    replace,
    /** The page shows again. iOS freezes the requests of a suspended page, so
     *  a preparation from before the return starts afresh, and a failed
     *  replacement does not wait out its delay. */
    foreground(): void {
      if (preparation) preparation.abort()
      else if (retry) {
        endRetry()
        failures = 0
        void replace()
      }
    },
    /** True from the first capture until the attempt fails, and for good once
     *  it commits: the checkpoint it saves is then the one the next page
     *  reads, and no other write may replace it. A preparation saves nothing
     *  yet and can wait as long as the page is hidden, so meanwhile the page
     *  keeps saving its own input. */
    get replacing(): boolean { return replacing !== undefined && preparation === undefined },
  }
}
