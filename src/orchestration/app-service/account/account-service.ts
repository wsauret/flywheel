import { statSync } from "node:fs"
import { runAccountShutdownBarrier } from "../runtime/runtime-shutdown.js"
import type { ProjectServingClaim } from "../runtime/project-serving-lane.js"
import type { StartupReached } from "../../../protocol/runtime/startup-steps.js"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import { startRefusalOf } from "../../../protocol/runtime/serve-handshake.js"

const log = Log.create({ service: "account-service" })

/** A root-owned reservation on the host's volatile file system. Its modification
 * time is the deadline in case the caller disappears before the power change. */
export const POWER_RESERVATION = "/run/flywheel-power"
export function powerReserved(path = process.platform === "linux" ? POWER_RESERVATION : undefined): boolean {
  return path !== undefined && (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) > Date.now()
}

/** How long the refusals of one project count before their number is recorded,
 *  when nothing ends them sooner. */
const REFUSALS_WINDOW_MS = 24 * 60 * 60_000

/** The claim of a composition that shares its projects with no other process. */
const UNCLAIMED: ProjectServingClaim = { release() {}, continues: false, leave() {} }

/** Who asked for a project to open, which its open record names. */
type ProjectOpenRequester = "client attach" | "browser" | "device wake" | "repository clone" | "saved work" | "storage reclaim" | "module task"
/** What runs after a close while the project's slot still holds it closed. */
interface CloseFollowUp {
  readonly step: StartupReached
  readonly run: () => Promise<void>
}

/** Why a project closes, which its close record names. */
type ProjectCloseReason = "idle" | "account service stopping" | "reopen after a failed close" | "storage reclaim"

type AccountProjectState = "opening" | "open" | "closing" | "failed"

interface AccountProjectRuntime {
  dispose(): Promise<void>
}

export interface AccountServiceOptions<Runtime extends AccountProjectRuntime> {
  readonly powerReservation?: string
  readonly canonicalizeProjectRoot: (projectRoot: string) => string
  /** Claims the project for this service before it opens. Its release runs
   *  when the project's slot is gone. A claim may wait for a previous owner
   *  to let go; one that rejects refuses the open with its message. */
  readonly claimProject?: (canonicalProjectRoot: string) => Promise<ProjectServingClaim>
  /** `own` transfers the runtime to the slot before fallible startup, including a close that joins the open. */
  readonly openProject: (canonicalProjectRoot: string, onStartupStep: (reached: StartupReached) => void, claim: ProjectServingClaim, own: (runtime: Runtime) => void) => Promise<Runtime>
  /** Makes the opened project known to the account, whoever asked for the
   *  open. A rejection fails the open. */
  readonly recordTrustedAttach: (canonicalProjectRoot: string) => Promise<void>
  readonly flushWriters?: () => Promise<void>
  readonly closeSharedResources?: () => Promise<void>
  readonly startHub?: (service: AccountService<Runtime>) => { readonly stop: () => void }
}

export interface AccountService<Runtime extends AccountProjectRuntime> {
  /** Join one canonical project opening. The reporter receives the latest step it reached and updates until this open settles. */
  open(projectRoot: string, requester?: ProjectOpenRequester, onStartupStep?: (reached: StartupReached) => void): Promise<Runtime>
  close(projectRoot: string, reason?: ProjectCloseReason): Promise<void>
  /** Closes the project, then runs `work` while its slot still holds the
   *  project's claim and every open of it waits, reporting `step` to each
   *  waiting open. The slot is released once `work` settles, and the waiting
   *  opens then open the project again. Answers what `work` answers. A close
   *  that fails runs no `work` and rejects. */
  closeFor<A>(projectRoot: string, reason: ProjectCloseReason, step: StartupReached, work: () => Promise<A>): Promise<A>
  state(projectRoot: string): AccountProjectState | undefined
  project(projectRoot: string): ProjectSlot<Runtime> | undefined
  /** Every project this service holds a slot for, by canonical root. */
  slots(): ReadonlyMap<string, ProjectSlot<Runtime>>
  watch(listener: (projectRoot: string, project: ProjectSlot<Runtime> | undefined) => void): () => void
  /** Admits project opens. A service starts with admission not yet open: an
   *  open requested then waits before its slot is published, so it claims and
   *  opens nothing, is not a project that is opening, and is not joined by
   *  `dispose`. The account service opens admission once its start is
   *  confirmed, because an open can convert the project's durable state
   *  (ARCH-RUNTIME-015). Answers whether this call opened admission: a later call, and
   *  any call once admission closed, admits nothing. */
  openAdmission(): boolean
  /** Stops the hub at once and refuses every new project open and every open
   *  that waits for admission, waiting on nothing. `dispose` begins with it; a
   *  shutdown calls it first so a successor can bind the fixed hub address
   *  while this service drains. Idempotent. */
  closeAdmission(): void
  dispose(): Promise<void>
}

export type ProjectSlot<Runtime> =
  | { readonly state: "opening"; readonly opening: Promise<Runtime> }
  | { readonly state: "open"; readonly runtime: Runtime }
  | { readonly state: "closing"; readonly closing: Promise<void>; readonly reached?: StartupReached }
  | { readonly state: "failed"; readonly error: unknown; readonly runtime?: Runtime }

type OpeningProjectSlot<Runtime> = Extract<ProjectSlot<Runtime>, { state: "opening" }> & {
  runtime?: Runtime
  reached?: StartupReached
  readonly stepListeners: Set<(reached: StartupReached) => void>
}
type OwnedProjectSlot<Runtime> = Exclude<ProjectSlot<Runtime>, { state: "opening" }> | OpeningProjectSlot<Runtime>

/** Owns account admission and one project-runtime state machine per canonical root. */
export function createAccountService<Runtime extends AccountProjectRuntime>(options: AccountServiceOptions<Runtime>): AccountService<Runtime> {
  const projects = new Map<string, OwnedProjectSlot<Runtime>>()
  const claims = new Map<string, ProjectServingClaim>()
  const listeners = new Set<(projectRoot: string, project: ProjectSlot<Runtime> | undefined) => void>()
  const recordFailure = (root: string, failure: { readonly requester: ProjectOpenRequester | undefined; readonly durationMs: number; readonly error: unknown }): void => {
    log.error("project open failed", { projectRoot: root, ...failure, error: errorMessage(failure.error), errorDetail: errorDetail(failure.error) })
  }
  // Another system can keep a project open for days, and every terminal and
  // every saved wake asks for it again within a minute.
  const openElsewhere = coalesceRepeats<Parameters<typeof recordFailure>[1]>({
    windowMs: REFUSALS_WINDOW_MS,
    first: recordFailure,
    repeated: (root, { count, windowMs }) => { log.info("project open was refused again while another system may have the project open", { projectRoot: root, refusals: count, windowMs }) },
  })
  let admission: "starting" | "open" | "closed" = "starting"
  // Settles when admission leaves `starting`, either way; each open that
  // waits for it then asks again.
  const admissionDecided = Promise.withResolvers<void>()
  let disposal: Promise<void> | undefined
  let hub: { readonly stop: () => void } | undefined
  const openAdmission = (): boolean => {
    if (admission !== "starting") return false
    admission = "open"
    admissionDecided.resolve()
    return true
  }
  const closeAdmission = (): void => {
    admission = "closed"
    admissionDecided.resolve()
    hub?.stop()
    hub = undefined
  }
  const transition = (root: string, slot: OwnedProjectSlot<Runtime> | undefined): { readonly error: unknown } | undefined => {
    if (slot === undefined) projects.delete(root)
    else projects.set(root, slot)
    let releaseFailure: { readonly error: unknown } | undefined
    // The claim lives exactly as long as the slot holds a runtime or is about
    // to: a closed project and a failed open that kept nothing release it.
    if (slot === undefined || (slot.state === "failed" && slot.runtime === undefined)) {
      const claim = claims.get(root)
      claims.delete(root)
      try { claim?.release() } catch (error) { releaseFailure = { error } }
    }
    for (const listener of listeners) listener(root, slot)
    DebugLog.record({ type: "runtime.account_project.lifecycle", payload: { projectRoot: root, state: slot?.state ?? "closed" } })
    return releaseFailure
  }

  const awaitOpening = (slot: OpeningProjectSlot<Runtime>, onStartupStep?: (reached: StartupReached) => void): Promise<Runtime> => {
    if (!onStartupStep) return slot.opening
    slot.stepListeners.add(onStartupStep)
    if (slot.reached) onStartupStep(slot.reached)
    return slot.opening.finally(() => { slot.stepListeners.delete(onStartupStep) })
  }
  const openCanonical = (root: string, requester?: ProjectOpenRequester, onStartupStep?: (reached: StartupReached) => void): Promise<Runtime> => {
    if (admission === "closed") return Promise.reject(new Error("Account service is closing"))
    if (admission === "starting") return admissionDecided.promise.then(() => openCanonical(root, requester, onStartupStep))
    if (powerReserved(options.powerReservation)) return Promise.reject(new Error("This machine is stopping. Try again after it starts."))
    const current = projects.get(root)
    if (current?.state === "opening") return awaitOpening(current, onStartupStep)
    if (current?.state === "open") return Promise.resolve(current.runtime)
    if (current?.state === "closing") {
      if (current.reached) onStartupStep?.(current.reached)
      return current.closing.then(() => openCanonical(root, requester, onStartupStep))
    }
    if (current?.state === "failed" && current.runtime) return closeCanonical(root, "reopen after a failed close").then(() => openCanonical(root, requester, onStartupStep))

    const started = performance.now()
    const openingCompletion = Promise.withResolvers<Runtime>()
    const opening = openingCompletion.promise
    DebugLog.record({ type: "account.project.open.accepted", payload: { projectRoot: root } })
    // The slot is published before the open runs, so a claim or open that
    // fails synchronously still finds the slot it must mark failed.
    const slot: OpeningProjectSlot<Runtime> = { state: "opening", opening, stepListeners: new Set() }
    transition(root, slot)
    const waiting = awaitOpening(slot, onStartupStep)
    void (async (): Promise<void> => {
      try {
        const claim = await options.claimProject?.(root) ?? UNCLAIMED
        claims.set(root, claim)
        let opened = false
        // Rollback closes the state Worker too. That close must not replace
        // what the earlier service left, because this open did not complete.
        const openingClaim: ProjectServingClaim = { ...claim, leave(open) { if (opened) claim.leave(open) } }
        const runtime = await options.openProject(root, (reached) => {
          slot.reached = reached
          for (const listener of slot.stepListeners) listener(reached)
        }, openingClaim, (owned) => { slot.runtime = owned })
        slot.runtime = runtime
        await options.recordTrustedAttach(root)
        opened = true
        const latest = projects.get(root)
        if (latest?.state === "opening" && latest.opening === opening) {
          transition(root, { state: "open", runtime })
          DebugLog.record({ type: "account.project.open.ready", payload: { projectRoot: root } })
        }
        openElsewhere.end(root)
        log.info("project opened", { projectRoot: root, requester, durationMs: durationMs(started) })
        openingCompletion.resolve(runtime)
      } catch (error) {
        const failure = { requester, durationMs: durationMs(started), error }
        if (startRefusalOf(error)?.kind === "open-on-another-system") openElsewhere.observe(root, failure)
        else {
          openElsewhere.end(root)
          recordFailure(root, failure)
        }
        const releaseErrors: unknown[] = []
        if (slot.runtime) {
          try {
            await slot.runtime.dispose()
            slot.runtime = undefined
          } catch (cause) {
            releaseErrors.push(cause)
          }
        }
        const latest = projects.get(root)
        if (latest?.state === "opening" && latest.opening === opening) {
          const release = transition(root, { state: "failed", error, ...(slot.runtime === undefined ? {} : { runtime: slot.runtime }) })
          if (release) releaseErrors.push(release.error)
        }
        openingCompletion.reject(releaseErrors.length === 0
          ? error
          : new AggregateError([error, ...releaseErrors], "Project open and rollback release failed", { cause: error }))
      } finally {
        slot.stepListeners.clear()
        slot.reached = undefined
      }
    })()
    return waiting
  }

  const closeCanonicalFor = <A>(root: string, reason: ProjectCloseReason, step: StartupReached, work: () => Promise<A>): Promise<A> => {
    // The answer settles once the slot is released, so a caller that opens
    // the project on it never meets the slot still closing.
    let settled: { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown } | undefined
    const run = (): Promise<void> => work().then((value) => { settled = { ok: true, value } }, (error: unknown) => { settled = { ok: false, error } })
    return closeCanonical(root, reason, { step, run }).then(() => {
      if (settled === undefined) throw new Error("The work after the close did not run")
      if (!settled.ok) throw settled.error
      return settled.value
    })
  }

  /** Closes the project. With `after`, the slot stays closing until
   *  `after.run` settles, so every open of the project waits for it and is
   *  told `after.step`; a close that fails runs nothing after it. */
  const closeCanonical = (root: string, reason?: ProjectCloseReason, after?: CloseFollowUp): Promise<void> => {
    const current = projects.get(root)
    if (current?.state === "closing") return after ? current.closing.then(() => closeCanonical(root, reason, after)) : current.closing
    let source: Promise<Runtime | undefined>
    let retainedRuntime: Runtime | undefined
    if (current?.state === "opening") {
      // The opener finishes rollback before rejecting. A joined close inherits
      // any runtime that rollback could not release.
      source = current.opening.catch((error: unknown) => {
        retainedRuntime = current.runtime
        throw error
      })
    } else if (current?.state === "open" || current?.runtime) {
      retainedRuntime = current.runtime
      source = Promise.resolve(current.runtime)
    } else if (after) {
      source = Promise.resolve(undefined)
    } else {
      return Promise.resolve()
    }
    const started = performance.now()
    const closingCompletion = Promise.withResolvers<void>()
    const closing = closingCompletion.promise
    void source
      .then(async (runtime) => {
        if (runtime) {
          retainedRuntime = runtime
          await runtime.dispose()
          retainedRuntime = undefined
        }
        // The slot, and with it the serving claim, stays until `after`
        // settles, so neither another lane nor an open starts before it ends.
        if (after) await after.run()
        const latest = projects.get(root)
        if (latest?.state === "closing" && latest.closing === closing) {
          const release = transition(root, undefined)
          if (release) throw release.error
        }
        if (runtime) log.info("project closed", { projectRoot: root, reason, durationMs: durationMs(started) })
        closingCompletion.resolve()
      })
      .catch((error: unknown) => {
        log.error("project close failed", { projectRoot: root, reason, durationMs: durationMs(started), error: errorMessage(error), errorDetail: errorDetail(error) })
        const latest = projects.get(root)
        if (latest?.state === "closing" && latest.closing === closing) {
          const release = transition(root, { state: "failed", error, ...(retainedRuntime === undefined ? {} : { runtime: retainedRuntime }) })
          if (release) {
            closingCompletion.reject(new AggregateError([error, release.error], "Project close and claim release failed", { cause: error }))
            return
          }
        }
        closingCompletion.reject(error)
      })
    transition(root, { state: "closing", closing, ...(after ? { reached: after.step } : {}) })
    return closing
  }

  const service: AccountService<Runtime> = {
    open(projectRoot, requester, onStartupStep) { return openCanonical(options.canonicalizeProjectRoot(projectRoot), requester, onStartupStep) },
    close(projectRoot, reason) { return closeCanonical(options.canonicalizeProjectRoot(projectRoot), reason) },
    closeFor(projectRoot, reason, step, work) { return closeCanonicalFor(options.canonicalizeProjectRoot(projectRoot), reason, step, work) },
    state(projectRoot) { return projects.get(options.canonicalizeProjectRoot(projectRoot))?.state },
    project(projectRoot) { return projects.get(options.canonicalizeProjectRoot(projectRoot)) },
    slots() { return projects },
    watch(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    openAdmission,
    closeAdmission,
    dispose() {
      disposal ??= (async () => {
        closeAdmission()
        const openings = [...projects.values()].flatMap((slot) => slot.state === "opening" ? [slot.opening.catch(() => undefined)] : [])
        const result = await runAccountShutdownBarrier({
          closeAdmission,
          joinOpenings: () => Promise.all(openings).then(() => {}),
          flushWriters: options.flushWriters ?? (() => Promise.resolve()),
          projectBarriers: [...projects.keys()].map((root) => () => closeCanonical(root, "account service stopping")),
          closeSharedResources: options.closeSharedResources ?? (() => Promise.resolve()),
        })
        openElsewhere.end()
        if (result.kind === "blocked") throw result.error
      })()
      return disposal
    },
  }
  hub = options.startHub?.(service)
  return service
}
