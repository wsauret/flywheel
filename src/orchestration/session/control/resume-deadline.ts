import { Log } from "../../../infra/diagnostics/log.js"
import { awaitWithAbortSignal } from "../../../infra/timing/abort.js"
import { DeadlineExceeded, withDeadline } from "../../../infra/timing/with-deadline.js"

const log = Log.create({ service: "resume-deadline" })

/** The longest time that a Resume keeps its caller waiting (PI-AGENT-140). */
export const RESUME_DEADLINE_MS = 60_000

/** The answer of a Resume. `starting` marks a Resume that passed its commit
 *  point but did not end before the deadline: it was accepted, and the work
 *  that it started reports its own end. */
export type ResumeAnswer =
  | { readonly ok: true; readonly starting?: true }
  /** A Resume that found nothing to continue, because the work runs and none
   *  of the agents it addressed waits: it changed nothing, and it is not an
   *  error (PI-AGENT-141). */
  | { readonly ok: true; readonly nothingToResume: true }
  | { readonly ok: false; readonly error: string }

/** The entry point of a Resume, as its deadline record names it. */
type ResumeEntry = "process.resume" | "workflow.resume" | "subagent.resume"

/** The window of one Resume, which its owner passes down to the work. Pass
 *  `signal` only to the waits before the commit point, never to the work
 *  that the Resume starts: it aborts when the caller aborts or when the
 *  deadline passes before the commit point. */
export interface ResumeWindow {
  readonly signal: AbortSignal
  /** Waits on `work` before the commit point. `stage` names what it waits
   *  on, which the answer of a withdrawn Resume names. The wait rejects with
   *  the abort reason when the window closes; `work` continues. */
  wait<T>(stage: string, work: Promise<T>): Promise<T>
  /** The commit point, just before the Resume changes durable state. It
   *  throws the abort reason when the window closed, so a withdrawn Resume
   *  changes nothing. Otherwise the Resume is committed, and a later
   *  deadline answers that the work is starting. */
  commit(): void
}

/** Waits on `work` within `window`, or plainly when no Resume window bounds
 *  the work, such as an automatic wake. */
export function waitWithin<T>(window: ResumeWindow | undefined, stage: string, work: Promise<T>): Promise<T> {
  return window ? window.wait(stage, work) : work
}

export interface ResumeDeadlineRequest {
  readonly entry: ResumeEntry
  /** The caller's own signal, such as the parent's tool call. Its abort
   *  before the commit point rejects the Resume with its reason. */
  readonly signal?: AbortSignal
  /** Test seam for the deadline timer, as `withDeadline` takes it. */
  readonly setTimer?: (fire: () => void) => () => void
}

/** The one owner of the deadline of a Resume. Every Resume entry point
 *  enters it before its first asynchronous wait. It answers with the work's
 *  own answer when the work ends within `RESUME_DEADLINE_MS`. At the
 *  deadline it answers that the Resume was withdrawn, naming the stage that
 *  it waited on, when the work did not reach its commit point, and closes
 *  the window so that the work changes nothing. When the work passed its
 *  commit point, it answers that the Resume was accepted and the work is
 *  starting; the work continues. Each deadline writes one INFO record, and
 *  work that refuses or throws after its accepted answer writes one WARN
 *  record, because no caller reads its answer then. */
export async function resumeWithinDeadline(request: ResumeDeadlineRequest, work: (window: ResumeWindow) => Promise<ResumeAnswer>): Promise<ResumeAnswer> {
  const startedAtMs = Date.now()
  const deadline = new AbortController()
  const caller = request.signal
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal
  let stage = "the saved state of the work"
  let committed = false
  const window: ResumeWindow = {
    signal,
    wait(next, waited) {
      stage = next
      return awaitWithAbortSignal(waited, signal)
    },
    commit() {
      signal.throwIfAborted()
      committed = true
    },
  }
  const answer = new Promise<ResumeAnswer>((resolve, reject) => {
    // The caller's abort ends a wait that the work does not end itself,
    // but only before the commit point: from there the Resume runs on.
    const cut = (): void => { if (!committed) reject(caller?.reason) }
    caller?.addEventListener("abort", cut, { once: true })
    if (caller?.aborted) cut()
    const settled = (): void => { caller?.removeEventListener("abort", cut) }
    void work(window).then((value) => { settled(); resolve(value) }, (error: unknown) => { settled(); reject(error) })
  })
  try {
    return await withDeadline(answer, RESUME_DEADLINE_MS, request.setTimer ? { setTimer: request.setTimer } : {})
  } catch (error) {
    if (!(error instanceof DeadlineExceeded)) throw error
    log.info("resume deadline reached", { entry: request.entry, stage, committed, elapsedMs: Date.now() - startedAtMs })
    if (committed) {
      void answer.then(
        (late) => { if (!late.ok) log.warn("resume failed after its accepted answer", { entry: request.entry, kind: "refused", elapsedMs: Date.now() - startedAtMs }) },
        (late: unknown) => { log.warn("resume failed after its accepted answer", { entry: request.entry, kind: "threw", errorName: late instanceof Error ? late.name : typeof late, elapsedMs: Date.now() - startedAtMs }) },
      )
      return { ok: true, starting: true }
    }
    deadline.abort(error)
    return { ok: false, error: `The Resume was withdrawn after one minute while it waited on ${stage}. Nothing changed. Resume again once that is done.` }
  }
}
