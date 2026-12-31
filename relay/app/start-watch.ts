/** Ends every way the hosted page's startup can stop short of drawing
 *  something. It is inlined in the page (`start-screen.ts`), so it also covers
 *  the request for the page's own script.
 *
 *  One try is one load of the page. It runs from step to step, and each step
 *  names how long it may stay silent. A step that fails or stays silent puts
 *  the trouble words on the loading screen with the step it waits on, and the
 *  page loads again after a wait that grows with each failure. Loading again
 *  is the only retry, because
 *  it also replaces a broken IndexedDB connection and leaves no script of the
 *  old try behind. A step that was only slow takes its try up again when it
 *  answers before that. The first thing drawn in `#root`, the client or the
 *  pairing screen, ends the watch for good, so neither is ever loaded away. */

/** The page's own script. A script request reports no progress, so this is a
 *  total: about 130 KB compressed at 5 KB/s. */
export const PAGE_SCRIPT_MS = 30_000
/** Opening and reading IndexedDB, which takes milliseconds when it works. */
export const STORAGE_SILENCE_MS = 5_000
/** A request that receives nothing. */
export const NETWORK_SILENCE_MS = 20_000
/** A client file that sends nothing. The relay answers only once the whole
 *  file has arrived from the machine, so a phone hears nothing while the
 *  machine uploads the 2.8 MB of a new build, which takes this long at 0.4
 *  Mbit/s. A machine that stops sending ends sooner: the relay refuses after
 *  15 s without a chunk. */
export const CLIENT_FILE_SILENCE_MS = 60_000
/** From the client's script to its first drawing, which waits on local
 *  storage only. */
export const DRAW_SILENCE_MS = 10_000
const FIRST_RETRY_MS = 2_000
const LONGEST_RETRY_MS = 60_000
/** How many tries in a row failed, kept across the reload that each causes. */
const FAILURES_KEY = "flywheel-start-failures"

/** `opening`: the first try. `retrying`: a try after a failed one. `failed`:
 *  waiting for the next try. */
export type StartState = "opening" | "retrying" | "failed"

/** What a step waits on: the page's script, the device's storage, the machine
 *  or relay, or the client's drawing. */
export type StartStep = "script" | "storage" | "network" | "draw"

export interface StartWatchEffects {
  readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">
  now(): number
  /** Runs `run` once after `ms`; the answer cancels it. */
  after(ms: number, run: () => void): () => void
  inFront(): boolean
  /** Shows `state` and the `step` the try is on, when `state` or a troubled step changes. */
  show(state: StartState, step: StartStep): void
  /** Takes the loading screen away. */
  remove(): void
  /** Resolves when the page's host answers. A reload without an answer would
   *  put the browser's error page in place of this one, with no way back in
   *  an installed app. */
  reachable(): Promise<void>
  reload(): void
}

/** What the page's script sees of the watch. */
export interface StartWatch {
  /** Aborted when this try is given up or something is drawn. */
  readonly signal: AbortSignal
  /** Resolves when something is drawn in `#root`. */
  readonly drawn: Promise<void>
  /** Starts a step waiting on `step`, or notes progress in one: silence for
   *  `silenceMs` from now is a stall. Throws when this try is over, which
   *  stops its caller. */
  expect(silenceMs: number, step: StartStep): void
  /** This try cannot go on. */
  fail(): void
}

declare global {
  interface Window {
    /** Set by the page's inline script before `bootstrap.js` runs. */
    flywheelStart?: StartWatch
  }
}

export function createStartWatch(effects: StartWatchEffects) {
  const attempt = new AbortController()
  let failures = readFailures()
  let phase: "trying" | "failed" | "over" = "trying"
  let currentStep: StartStep = "script"
  let shownState: StartState | undefined
  let shownStep: StartStep | undefined
  let since = effects.now()
  let limit = PAGE_SCRIPT_MS
  let cancel = () => {}
  let resolveDrawn = () => {}
  const drawn = new Promise<void>((resolve) => { resolveDrawn = resolve })

  function readFailures(): number {
    try {
      const kept = Number(effects.storage.getItem(FAILURES_KEY))
      return Number.isSafeInteger(kept) && kept > 0 ? kept : 0
    } catch {
      return 0
    }
  }

  /** The wait before the next try. Without storage the count is lost at the
   *  reload and the wait could not grow, so it is the longest one. */
  function countFailure(): number {
    failures += 1
    try {
      effects.storage.setItem(FAILURES_KEY, String(failures))
      return Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS)
    } catch {
      return LONGEST_RETRY_MS
    }
  }

  function show(state: StartState): void {
    const changed = state !== shownState || (state !== "opening" && currentStep !== shownStep)
    shownState = state
    shownStep = currentStep
    if (changed) effects.show(state, currentStep)
  }

  function step(silenceMs: number, next: StartStep): void {
    phase = "trying"
    currentStep = next
    since = effects.now()
    limit = silenceMs
    cancel()
    cancel = effects.after(silenceMs, giveUp)
    show(failures === 0 ? "opening" : "retrying")
  }

  function giveUp(): void {
    if (phase !== "trying") return
    phase = "failed"
    cancel()
    const wait = countFailure()
    show("failed")
    if (effects.inFront()) cancel = effects.after(wait, retry)
  }

  function retry(): void {
    if (phase === "over") return
    attempt.abort()
    // Until the reload, keep naming the step that failed.
    step(NETWORK_SILENCE_MS, currentStep)
    effects.reachable().then(() => {
      if (phase === "over") return
      if (effects.inFront()) return effects.reload()
      // The page left the front meanwhile. Its return tries again.
      phase = "failed"
      cancel()
      show("failed")
    }, giveUp)
  }

  step(PAGE_SCRIPT_MS, "script")

  return {
    signal: attempt.signal,
    drawn,
    expect(silenceMs: number, next: StartStep) {
      attempt.signal.throwIfAborted()
      step(silenceMs, next)
    },
    fail() {
      if (!attempt.signal.aborted) giveUp()
    },
    /** Loads the page again now, as the person's Try again does. */
    retry,
    /** The page came to the front. The clock decides whether a step stalled,
     *  because a suspended page's timers did not run. */
    cameToFront() {
      if (phase === "failed" || (phase === "trying" && effects.now() - since >= limit)) retry()
    },
    /** The page left the front, where no retry runs. */
    leftFront() {
      if (phase === "failed") cancel()
    },
    /** Something is drawn in `#root`. */
    finish() {
      if (phase === "over") return
      phase = "over"
      cancel()
      attempt.abort()
      try {
        effects.storage.removeItem(FAILURES_KEY)
      } catch {
        // Storage that refuses kept no count.
      }
      effects.remove()
      resolveDrawn()
    },
  }
}