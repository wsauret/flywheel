import { reconnectBackoffMs } from "../../../../src/protocol/runtime-liveness.js"
import type { InputReloadCheckpoint } from "./input-reload-checkpoint.js"

/** How long a preparation may show no life after the page returns. A live link
 *  delivers again within it, also after the phone's radio wakes; a request that
 *  iOS froze for good never does, and the person is waiting. */
const RETURN_SILENCE_MS = 3_000

interface Departure {
  readonly commit: (checkpoint: InputReloadCheckpoint) => void
  readonly cancelled: AbortSignal | undefined
}

/** The first messages of a new chat wait for its address. A reload does not
 *  replay them, and on a live connection the chat opens in a moment, so the
 *  page stays until they go out. Leaving without a connection returns them to
 *  the draft instead. */
export class NewChatInputPending extends Error {}

/** Captures owners only after preparation. Accepted changes during storage writes
 *  restart the save; admission closes synchronously with the final comparison.
 *
 *  A refused build is reported once and cannot attach again, so a replacement
 *  that failed is tried again until one commits: after a growing wait while the
 *  page shows, and at once when the page returns to the foreground. A
 *  preparation that is still delivering then goes on. An Exit is
 *  the person's own request and is never repeated. */
export function createInputReload(options: {
  /** The mount's lifetime. Its abort ends every attempt and wait. */
  readonly signal?: AbortSignal
  /** Whether the page shows. Absent, it always does. */
  readonly visible?: () => boolean
  /** Calls `progress` each time something arrives. */
  readonly prepare: (signal: AbortSignal, progress: () => void) => Promise<void>
  readonly settled: () => Promise<void>
  /** `exiting` is true when the person leaves, and false for a replacement. */
  readonly capture: (exiting: boolean) => InputReloadCheckpoint
  readonly save: (checkpoint: InputReloadCheckpoint) => Promise<void>
  readonly hold: () => () => void
  readonly commit: (signal: AbortSignal) => Promise<void>
  readonly report: (message: string) => void
  /** The person stays after an Exit saved its checkpoint, which the live page now outdates. */
  readonly stayed?: () => void
  /** A replacement that was reported as failed is about to commit. */
  readonly recovered?: () => void
}) {
  const lifetime = options.signal ?? new AbortController().signal
  const visible = options.visible ?? (() => true)
  let replacing: { readonly exiting: boolean; readonly done: Promise<void> } | undefined
  /** The person's newest request to leave. One that waits for a save gives way to it. */
  let departure: Departure | undefined
  /** The preparation in flight. `returned` has it show life soon, or a fresh
   *  one starts. */
  let preparation: { returned(): void } | undefined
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
      let doubt: ReturnType<typeof setTimeout> | undefined
      const alive = () => {
        clearTimeout(doubt)
        doubt = undefined
      }
      preparation = { returned() {
        clearTimeout(doubt)
        doubt = setTimeout(() => current.abort(), RETURN_SILENCE_MS)
      } }
      const signal = AbortSignal.any([lifetime, current.signal])
      const ended = Promise.withResolvers<void>()
      const end = () => ended.resolve()
      signal.addEventListener("abort", end)
      try {
        await Promise.race([options.prepare(signal, alive), ended.promise])
        if (!current.signal.aborted) return
      } catch (cause) {
        // What the suspension broke shows as a failure on the return, before
        // anything arrives. A fresh preparation answers it, not a notice.
        if (doubt === undefined || lifetime.aborted) throw cause
      } finally {
        alive()
        signal.removeEventListener("abort", end)
        preparation = undefined
      }
    }
  }
  const run = async (exiting: boolean) => {
    let release: (() => void) | undefined
    let committed = false
    let saved = false
    try {
      if (!exiting) {
        endRetry()
        await prepare()
      }
      // oxlint-disable-next-line no-unreachable-loop -- false positive: `continue` repeats this loop, which oxlint misreads inside a try with catch and finally
      for (;;) {
        await options.settled()
        if (lifetime.aborted) return
        const checkpoint = options.capture(exiting)
        const revision = JSON.stringify(checkpoint)
        await options.save(checkpoint)
        saved = true
        await options.settled()
        if (lifetime.aborted || (exiting && departure?.cancelled?.aborted)) return
        if (revision !== JSON.stringify(options.capture(exiting))) continue
        release = options.hold()
        if (exiting) departure?.commit(checkpoint)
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
        ? `Flywheel could not ${exiting ? "exit" : "reload"}. Wait for the new session to open or take back its failed message, then try again.`
        : exiting
        ? "Flywheel could not exit because it could not save your input. Your unsent input is still here."
        : "Flywheel could not replace this client. Your unsent input is still here."
      if (!exiting) {
        const shown = visible()
        retry = { timer: shown ? setTimeout(() => { if (visible()) void replace() }, reconnectBackoffMs(failures++)) : undefined }
        // The return to the foreground tries again at once, so only a failure
        // that the person can see is worth a notice, and not the same twice.
        if (!shown || reported === message) return
        reported = message
      }
      options.report(message)
    } finally {
      if (!committed) {
        replacing = undefined
        if (exiting && saved && !lifetime.aborted) options.stayed?.()
      }
    }
  }
  /** Exit skips replacement preparation. A cancelled project switch leaves the draft editable even if its save is already in flight.
   *  A second request while the first one saves takes its place, so the latest choice of the person decides. */
  const replace = async (exit?: (checkpoint: InputReloadCheckpoint) => void, cancelled?: AbortSignal): Promise<void> => {
    const exiting = exit !== undefined
    // A mismatch is delivered only once. Coalesce repeats, but let a
    // different request proceed when the first handoff fails.
    if (replacing && replacing.exiting !== exiting) await replacing.done
    if (lifetime.aborted) return
    if (exit) departure = { commit: exit, cancelled }
    replacing ??= { exiting, done: run(exiting) }
    return replacing.done
  }
  return {
    replace,
    /** The page shows again. iOS freezes the requests of a suspended page, and
     *  some of them never go on, so a preparation from before the return must
     *  show life or start afresh. A failed replacement does not wait out its
     *  delay. */
    foreground(): void {
      if (preparation) preparation.returned()
      else if (retry) {
        endRetry()
        failures = 0
        void replace()
      }
    },
    /** True from the first capture until the attempt fails, and for good once
     *  it commits: the checkpoint it saves is then the one the next page
     *  reads, and no other write may replace it. A preparation saves nothing
     *  yet and can take as long as the link needs, so meanwhile the page keeps
     *  saving its own input. */
    get replacing(): boolean { return replacing !== undefined && preparation === undefined },
  }
}
