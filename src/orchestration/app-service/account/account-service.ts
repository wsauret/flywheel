import { statSync } from "node:fs"
import { runAccountShutdownBarrier } from "../runtime/runtime-shutdown.js"
import { ServingHolderReleaseError, type ProjectServingClaim } from "../runtime/project-serving-lane.js"
import type { StartupReached } from "../../../protocol/runtime/startup-steps.js"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import type { StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import { entryName, type ProjectId } from "../../../infra/projects/project-records.js"
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import { createKeyedLanes } from "../../../infra/async/ordered-lane.js"
import { releaseBlocksWake, type ProjectReleaseStore } from "./account-project-registry.js"
import { startRefusalText } from "../../../protocol/client/copy/start-failure-copy.js"
import { ServeStartupFailure, startRefusalOf } from "../../../protocol/runtime/serve-handshake.js"

const log = Log.create({ service: "account-service" })

const admissionReasons = {
  stopping: "This machine is stopping. Try again after it starts.",
  unreadable: "This version cannot read the project's release record. Update Flywheel and try again.",
}

/** Only these fixed admission reasons can reach a device without exposing a path. */
export class ProjectAdmissionRefusal extends Error {
  constructor(kind: keyof typeof admissionReasons) {
    super(admissionReasons[kind])
  }
}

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
type ProjectOpenRequester = "explicit open" | "client attach" | "browser" | "device wake" | "repository clone" | "saved work" | "session return" | "storage reclaim" | "waiting chats join" | "module task"
/** What runs after a close while the project's slot still holds it closed. */
interface CloseFollowUp {
  readonly step: StartupReached
  readonly run: (releaseClaim: () => void) => Promise<void>
}

/** Why a project closes, which its close record names. */
type ProjectCloseReason = "lane release" | "idle" | "account service stopping" | "reopen after a failed close" | "storage reclaim" | "project folder moved" | "project ends" | "project joins another one" | "project gets another folder" | "waiting chats join"

type AccountProjectState = "opening" | "open" | "closing" | "failed"

interface AccountProjectRuntime {
  /** Allow time for a separate connection after a successful open. */
  expectClient?(): void
  dispose(): Promise<void>
}

export interface AccountServiceOptions<Runtime extends AccountProjectRuntime> extends ReleaseOptions<Runtime> {
  readonly powerReservation?: string
  /** Selects the directories of a project, once for each open. The claim and
   *  the runtime of that open receive this one value. Throws when the
   *  project's folder is gone, which fails the open. */
  readonly selectDirectories: (id: ProjectId) => StartupDirectories
  /** Whether the project's folder was last found at `projectRoot`. An open
   *  that finds the project open at another path closes it there first. */
  readonly isAt: (id: ProjectId, projectRoot: string) => boolean
  /** Claims the project for this service before it opens. Its release runs
   *  when the project's slot is gone. A claim may wait for a previous owner
   *  to let go; one that rejects refuses the open with its message. It also
   *  settles where the project's data is, and answers the directories to open. */
  readonly claimProject?: (id: ProjectId) => Promise<{ readonly claim: ProjectServingClaim; readonly directories: StartupDirectories }>
  /** `own` transfers the runtime to the slot before fallible startup, including a close that joins the open. */
  readonly openProject: (id: ProjectId, directories: StartupDirectories, onStartupStep: (reached: StartupReached) => void, claim: ProjectServingClaim, own: (runtime: Runtime) => void) => Promise<Runtime>
  /** Lists a project after a deliberate open, even if the runtime already
   *  exists. A throw fails the request. */
  readonly recordTrustedAttach: (id: ProjectId) => void
  readonly flushWriters?: () => Promise<void>
  readonly closeSharedResources?: () => Promise<void>
  readonly startHub?: (service: AccountService<Runtime>) => { readonly stop: () => void }
}

export interface AccountService<Runtime extends AccountProjectRuntime> {
  /** Joins the one opening of the project. A project that is open where its
   *  folder no longer is closes there first. The reporter receives the latest step it reached and updates until this open settles. */
  open(id: ProjectId, requester?: ProjectOpenRequester, onStartupStep?: (reached: StartupReached) => void): Promise<Runtime>
  /** Requests or cancels a release, or reads its status. A failed close
   *  rejects until another request retries it. Only explicit open clears
   *  the fence, and only after opening the project succeeds. */
  release(id: ProjectId, action: ReleaseAction): Promise<ReleaseStatus>
  /** Remove this lane's listing, after release if live. A waiting request
   *  survives disconnect and accepts cancellation until the release commits. */
  release(id: ProjectId, action: ReleaseAction | "stopTracking"): Promise<ReleaseStatus | "untracked">
  /** Whether the last release decision includes removing this lane's listing. */
  removalPending(id: ProjectId): boolean
  /** Whether automatic opens are fenced, including during shutdown. */
  released(id: ProjectId): boolean
  close(id: ProjectId, reason?: ProjectCloseReason): Promise<void>
  /** Closes the project, then runs `work` while its slot still holds the
   *  project's claim and every open of it waits, reporting `step` to each
   *  waiting open. The slot is released once `work` settles, and the waiting
   *  opens then open the project again. Answers what `work` answers. A close
   *  that fails runs no `work` and rejects. The claim is a hold on the data
   *  folder, so `work` that ends that folder calls `releaseClaim` first. */
  closeFor<A>(id: ProjectId, reason: ProjectCloseReason, step: StartupReached, work: (releaseClaim: () => void) => Promise<A>): Promise<A>
  state(id: ProjectId): AccountProjectState | undefined
  project(id: ProjectId): ProjectSlot<Runtime> | undefined
  /** Every project this service holds a slot for. */
  slots(): ReadonlyMap<ProjectId, ProjectSlot<Runtime>>
  watch(listener: (id: ProjectId, project: ProjectSlot<Runtime> | undefined) => void): () => void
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
  /** `refused` is why the open before this one failed. */
  | { readonly state: "opening"; readonly opening: Promise<Runtime>; readonly refused?: unknown }
  | { readonly state: "open"; readonly runtime: Runtime }
  | { readonly state: "closing"; readonly closing: Promise<void>; readonly reached?: StartupReached }
  | { readonly state: "failed"; readonly error: unknown; readonly runtime?: Runtime }

type OpeningProjectSlot<Runtime> = Extract<ProjectSlot<Runtime>, { state: "opening" }> & {
  handoff: "explicit open" | "device wake" | undefined
  runtime?: Runtime
  reached?: StartupReached
  readonly stepListeners: Set<(reached: StartupReached) => void>
}
type OwnedProjectSlot<Runtime> = Exclude<ProjectSlot<Runtime>, { state: "opening" }> | OpeningProjectSlot<Runtime>

/** Owns account admission and one project-runtime state machine per project. */
export function createAccountService<Runtime extends AccountProjectRuntime>(options: AccountServiceOptions<Runtime>): AccountService<Runtime> {
  const projects = new Map<ProjectId, OwnedProjectSlot<Runtime>>()
  const claims = new Map<ProjectId, ProjectServingClaim>()
  /** Where the folder of each project was at its last open. */
  const roots = new Map<ProjectId, string>()
  const listeners = new Set<(id: ProjectId, project: ProjectSlot<Runtime> | undefined) => void>()
  const named = (id: ProjectId) => ({ projectId: id, projectRoot: roots.get(id) })
  const recordFailure = (id: ProjectId, failure: { readonly requester: ProjectOpenRequester | undefined; readonly durationMs: number; readonly error: unknown }): void => {
    log.error("project open failed", { ...named(id), ...failure, error: errorMessage(failure.error), errorDetail: errorDetail(failure.error) })
  }
  // Another system can keep a project open for days, and every terminal and
  // every saved wake asks for it again within a minute.
  const openElsewhere = coalesceRepeats<Parameters<typeof recordFailure>[1]>({
    windowMs: REFUSALS_WINDOW_MS,
    first: (id, failure) => { recordFailure(entryName(id), failure) },
    repeated: (id, { count, windowMs }) => { log.info("project open was refused again while another system may have the project open", { ...named(entryName(id)), refusals: count, windowMs }) },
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
    releases.resumeRemovals()
    admissionDecided.resolve()
    return true
  }
  const closeAdmission = (): void => {
    releases.stop()
    admission = "closed"
    admissionDecided.resolve()
    hub?.stop()
    hub = undefined
  }
  const releaseClaim = (id: ProjectId): void => {
    const claim = claims.get(id)
    try {
      claim?.release()
    } catch (error) {
      if (!(error instanceof ServingHolderReleaseError)) claims.delete(id)
      throw error
    }
    claims.delete(id)
  }
  const transition = (id: ProjectId, next: OwnedProjectSlot<Runtime> | undefined): { readonly error: unknown } | undefined => {
    let slot = next
    let releaseFailure: { readonly error: unknown } | undefined
    // The claim lives exactly as long as the slot holds a runtime or is about
    // to: a closed project and a failed open that kept nothing release it.
    if (slot === undefined || (slot.state === "failed" && slot.runtime === undefined)) {
      try { releaseClaim(id) } catch (error) {
        releaseFailure = { error }
        if (claims.has(id)) {
          slot = { state: "failed", error }
        }
      }
    }
    if (slot === undefined) projects.delete(id)
    else projects.set(id, slot)
    for (const listener of listeners) listener(id, slot)
    DebugLog.record({ type: "runtime.account_project.lifecycle", payload: { ...named(id), state: slot?.state ?? "closed" } })
    return releaseFailure
  }

  const awaitOpening = (slot: OpeningProjectSlot<Runtime>, onStartupStep?: (reached: StartupReached) => void): Promise<Runtime> => {
    if (!onStartupStep) return slot.opening
    slot.stepListeners.add(onStartupStep)
    if (slot.reached) onStartupStep(slot.reached)
    return slot.opening.finally(() => { slot.stepListeners.delete(onStartupStep) })
  }
  const checkAdmission = (id: ProjectId, requester?: ProjectOpenRequester, refresh = false): void => {
    if (releases.readDecision(id, refresh) !== "released" || requester === "explicit open") return
    const refusal = { kind: "project-released" } as const
    throw new ServeStartupFailure(startRefusalText(refusal), refusal)
  }
  const openProject = (id: ProjectId, requester?: ProjectOpenRequester, onStartupStep?: (reached: StartupReached) => void): Promise<Runtime> => {
    if (admission === "closed") return Promise.reject(new Error("Account service is closing"))
    if (admission === "starting") return admissionDecided.promise.then(() => openProject(id, requester, onStartupStep))
    if (powerReserved(options.powerReservation)) return Promise.reject(new ProjectAdmissionRefusal("stopping"))
    const commit = releases.committing(id)
    if (commit) return commit.then(() => openProject(id, requester, onStartupStep))
    const current = projects.get(id)
    // An executor ready before its transports asks to continue immediately.
    // It can join a pending explicit open, but never claim a released project.
    if (current?.state !== "open" && !(current?.state === "opening" && requester === "saved work")) {
      try { checkAdmission(id, requester) } catch (error) { return Promise.reject(error) }
    }
    const openedAt = roots.get(id)
    // The claim is in the project's data folder, which moved with the folder, so this service would find its own claim there.
    if ((current?.state === "opening" || current?.state === "open") && openedAt !== undefined && !options.isAt(id, openedAt)) {
      // An open there that failed, or a close that did, leaves a failed slot, which the next open handles.
      const reopen = (): Promise<Runtime> => openProject(id, requester, onStartupStep)
      return closeProject(id, "project folder moved").then(reopen, reopen)
    }
    const handoff = requester === "explicit open" || requester === "device wake" ? requester : undefined
    if (current?.state === "opening") {
      // A device can join a background open. Only an explicit open also lists the project.
      if (handoff && current.handoff !== "explicit open") current.handoff = handoff
      return awaitOpening(current, onStartupStep)
    }
    if (current?.state === "open") {
      if (handoff === "explicit open") {
        try { options.recordTrustedAttach(id) } catch (error) { return Promise.reject(error) }
      }
      if (handoff) current.runtime.expectClient?.()
      return Promise.resolve(current.runtime)
    }
    if (current?.state === "closing") {
      if (current.reached) onStartupStep?.(current.reached)
      return current.closing.then(() => openProject(id, requester, onStartupStep))
    }
    if (current?.state === "failed" && (current.runtime || claims.has(id))) return closeProject(id, "reopen after a failed close").then(() => openProject(id, requester, onStartupStep))

    const started = performance.now()
    const openingCompletion = Promise.withResolvers<Runtime>()
    const opening = openingCompletion.promise
    // The slot is published before the open runs, so a claim or open that
    // fails synchronously still finds the slot it must mark failed.
    const slot: OpeningProjectSlot<Runtime> = { state: "opening", opening, handoff, stepListeners: new Set(), ...(current === undefined ? {} : { refused: current.error }) }
    transition(id, slot)
    const waiting = awaitOpening(slot, onStartupStep)
    void (async (): Promise<void> => {
      try {
        const selected = options.selectDirectories(id)
        roots.set(id, selected.projectRoot)
        DebugLog.record({ type: "account.project.open.accepted", payload: named(id) })
        const { claim, directories } = await options.claimProject?.(id) ?? { claim: UNCLAIMED, directories: selected }
        claims.set(id, claim)
        // A predecessor can commit a release while this claim waits for it.
        checkAdmission(id, requester, true)
        let opened = false
        // Rollback closes the state Worker too. That close must not replace
        // what the earlier service left, because this open did not complete.
        const openingClaim: ProjectServingClaim = { ...claim, leave(open) { if (opened) claim.leave(open) } }
        const runtime = await options.openProject(id, directories, (reached) => {
          slot.reached = reached
          for (const listener of slot.stepListeners) listener(reached)
        }, openingClaim, (owned) => { slot.runtime = owned })
        slot.runtime = runtime
        const committed = releases.opened(id, slot.handoff === "explicit open" ? options.recordTrustedAttach : undefined)
        if (committed) await committed
        opened = true
        if (projects.get(id) === slot) {
          if (slot.handoff) runtime.expectClient?.()
          transition(id, { state: "open", runtime })
          DebugLog.record({ type: "account.project.open.ready", payload: named(id) })
        }
        openElsewhere.end(id)
        log.info("project opened", { ...named(id), requester, durationMs: durationMs(started) })
        openingCompletion.resolve(runtime)
      } catch (error) {
        const failure = { requester, durationMs: durationMs(started), error }
        if (startRefusalOf(error)?.kind === "open-on-another-system") openElsewhere.observe(id, failure)
        else {
          openElsewhere.end(id)
          recordFailure(id, failure)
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
        const latest = projects.get(id)
        if (latest?.state === "opening" && latest.opening === opening) {
          const release = transition(id, { state: "failed", error, ...(slot.runtime === undefined ? {} : { runtime: slot.runtime }) })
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

  const closeProjectFor = <A>(id: ProjectId, reason: ProjectCloseReason, step: StartupReached, work: (releaseFolder: () => void) => Promise<A>): Promise<A> => {
    // The answer settles once the slot is released, so a caller that opens
    // the project on it never meets the slot still closing.
    let settled: { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown } | undefined
    const run = (releaseFolder: () => void): Promise<void> => work(releaseFolder).then((value) => { settled = { ok: true, value } }, (error: unknown) => { settled = { ok: false, error } })
    return closeProject(id, reason, { step, run }).then(() => {
      if (settled === undefined) throw new Error("The work after the close did not run")
      if (!settled.ok) throw settled.error
      return settled.value
    })
  }

  /** Closes the project. With `after`, the slot stays closing until
   *  `after.run` settles, so every open of the project waits for it and is
   *  told `after.step`; a close that fails runs nothing after it. */
  const closeProject = (id: ProjectId, reason?: ProjectCloseReason, after?: CloseFollowUp): Promise<void> => {
    const current = projects.get(id)
    if (current?.state === "closing") return after ? current.closing.then(() => closeProject(id, reason, after)) : current.closing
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
    } else if (after || claims.has(id)) {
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
        if (after) await after.run(() => { releaseClaim(id) })
        const latest = projects.get(id)
        if (latest?.state === "closing" && latest.closing === closing) {
          const release = transition(id, undefined)
          if (release) throw release.error
        }
        if (runtime) log.info("project closed", { ...named(id), reason, durationMs: durationMs(started) })
        closingCompletion.resolve()
      })
      .catch((error: unknown) => {
        log.error("project close failed", { ...named(id), reason, durationMs: durationMs(started), error: errorMessage(error), errorDetail: errorDetail(error) })
        const latest = projects.get(id)
        if (latest?.state === "closing" && latest.closing === closing) {
          const release = transition(id, { state: "failed", error, ...(retainedRuntime === undefined ? {} : { runtime: retainedRuntime }) })
          if (release) {
            closingCompletion.reject(new AggregateError([error, release.error], "Project close and claim release failed", { cause: error }))
            return
          }
        }
        closingCompletion.reject(error)
      })
    transition(id, { state: "closing", closing, ...(after ? { reached: after.step } : {}) })
    return closing
  }

  const releases = createProjectReleases(options, (id) => projects.get(id), (id) => closeProject(id, "lane release"))
  const service: AccountService<Runtime> = {
    open: openProject,
    released: releases.released,
    release: releases.release,
    removalPending: (id) => options.releases?.removals?.pending.has(id) === true,
    close: closeProject,
    closeFor: closeProjectFor,
    state(id) { return projects.get(id)?.state },
    project(id) { return projects.get(id) },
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
          joinOpenings: async () => { await Promise.all([...openings, releases.settled()]) },
          flushWriters: options.flushWriters ?? (() => Promise.resolve()),
          projectBarriers: [...projects.keys()].map((id) => () => closeProject(id, "account service stopping")),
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

type ReleaseStatus = "waiting" | "released" | "open" | "closed"
type ReleaseAction = "request" | "cancel" | "status"

interface ReleaseOptions<Runtime> {
  /** The lane's durable record. An account without a registry lives only in memory. */
  readonly releases?: ProjectReleaseStore
  readonly forgotten?: (id: ProjectId) => void
  /** Holds admission closed if the executor is idle. The caller lifts the
   *  hold only if it cannot commit the release. */
  readonly reserveIdle?: (runtime: Runtime) => Promise<(() => void) | undefined>
  readonly releasePollMs?: number
  /** A predecessor may still hold a released project while this service starts. */
  readonly laneHeld?: (id: ProjectId, includeRecovery: boolean) => boolean
}

/** The account serializes a project's release decisions separately from its
 *  slot. The release survives the slot and clears only at a successful open. */
function createProjectReleases<Runtime>(options: ReleaseOptions<Runtime>, project: (id: ProjectId) => ProjectSlot<Runtime> | undefined, close: (id: ProjectId) => Promise<void>) {
  const local = new Map<ProjectId, "waiting" | "released">()
  const store: ProjectReleaseStore = options.releases ?? {
    read: (id) => local.get(id),
    async write(id, state) {
      if (state) local.set(id, state)
      else local.delete(id)
    },
  }
  function readDecision(id: ProjectId, refresh = false) {
    const state = store.read(id, refresh)
    if (state === "unreadable") throw new ProjectAdmissionRefusal("unreadable")
    return state
  }

  const decisions = createKeyedLanes()
  const pending = new Set<Promise<ReleaseStatus | "untracked">>()
  const commits = new Map<ProjectId, Promise<void>>()
  const timers = new Map<ProjectId, ReturnType<typeof setTimeout>>()
  const cancelling = new Set<ProjectId>()
  const failures = new Map<ProjectId, unknown>()
  let stopping = false

  function disarm(id: ProjectId): void {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }

  function arm(id: ProjectId, recovery = false): void {
    if (stopping || timers.has(id)) return
    // Executor change reports cover calls during replacement, not turns.
    // Only a waiting release needs a periodic fresh idle report.
    const timer = setTimeout(() => {
      timers.delete(id)
      void decide(id, recovery ? "recover" : "check").catch((error: unknown) => {
        if (stopping) return
        failures.set(id, error)
        log.error("waiting project release failed", { projectId: id })
      })
    }, options.releasePollMs ?? 1_000)
    timer.unref?.()
    timers.set(id, timer)
  }

  function owns(slot: ProjectSlot<Runtime> | undefined): boolean {
    return slot !== undefined && (slot.state !== "failed" || slot.runtime !== undefined || slot.error instanceof ServingHolderReleaseError)
  }

  function confirm(id: ProjectId): void {
    if (owns(project(id)) || options.laneHeld?.(id, false)) {
      throw new Error("This lane still holds the project. Check its status again.")
    }
  }

  async function commit(id: ProjectId, resume: () => void, stopTracking: boolean): Promise<void> {
    try {
      await store.write(id, "released", stopTracking)
    } catch (error) {
      resume()
      throw error
    } finally {
      commits.delete(id)
    }
    disarm(id)
    log.info("project released from lane admission", { projectId: id })
    await close(id)
  }

  function decide(id: ProjectId, action: ReleaseAction): Promise<ReleaseStatus>
  function decide(id: ProjectId, action: ReleaseAction | "stopTracking" | "check" | "recover"): Promise<ReleaseStatus | "untracked">
  function decide(id: ProjectId, action: ReleaseAction | "stopTracking" | "check" | "recover") {
    // Cancellation may arrive while the executor is answering an idle
    // check. It still wins until the durable release starts.
    if (action === "cancel") cancelling.add(id)
    const decision = decisions.run(id, async (): Promise<ReleaseStatus | "untracked"> => {
      if (action === "cancel") cancelling.delete(id)
      if (stopping) throw new Error("Account service is closing")
      const state = readDecision(id, action !== "check")
      const requested = action === "request" || action === "stopTracking"
      const checking = action === "check" || action === "recover"
      const { removals } = store
      if (action === "stopTracking" && !removals) throw new Error("This account cannot remove projects from the list.")
      const removing = removals?.pending.has(id) === true
      const stopTracking = action === "stopTracking" || removing
      function finish(): ReleaseStatus | "untracked" {
        if (stopTracking && removals && (requested || checking)) {
          disarm(id)
          try {
            removals.forget(id)
          } catch (error) {
            failures.set(id, error)
            throw error
          }
          failures.delete(id)
          options.forgotten?.(id)
          log.info("project removed from lane listing", { projectId: id })
          if (action === "stopTracking") return "untracked"
        }
        return "released"
      }
      const slot = project(id)
      const normal = owns(slot) ? "open" : "closed"
      if (state === "released") {
        if (!requested && !checking) {
          if (failures.has(id)) throw failures.get(id)
          if (removing && timers.has(id)) return "waiting"
        }
        if (slot?.state === "failed" && owns(slot)) {
          if (!requested) throw slot.error
          await close(id)
        }
        if (slot?.state === "closing") await slot.closing
        if (checking && removing && options.laneHeld?.(id, false)) {
          arm(id, true)
          return "waiting"
        }
        confirm(id)
        return finish()
      }
      if (action === "cancel" && state === "waiting") {
        await store.write(id, undefined)
        disarm(id)
        failures.delete(id)
        log.info("project release cancelled", { projectId: id })
        return normal
      }
      if (action === "status" && failures.has(id)) throw failures.get(id)
      if (!requested && !(checking && state === "waiting")) return state ?? normal
      failures.delete(id)
      const resume = slot?.state === "open" && options.reserveIdle ? await options.reserveIdle(slot.runtime) : () => {}
      if (stopping) {
        resume?.()
        throw new Error("Account service is closing")
      }
      // The holder can be gone before the successor discovers the work it left.
      const predecessor = normal === "closed" && options.laneHeld?.(id, true)
      if (predecessor || !resume || cancelling.has(id) || slot?.state === "opening" || project(id) !== slot) {
        resume?.()
        if (state !== "waiting" || (stopTracking && !removing)) {
          await store.write(id, "waiting", stopTracking)
          log.info("project release waits for work", { projectId: id })
        }
        arm(id, action === "recover" && predecessor === true)
        return "waiting"
      }
      // A redial already waiting on an ordinary close must join this
      // decision even if that close finishes before the write does.
      const committed = Promise.resolve().then(() => commit(id, resume, stopTracking))
      commits.set(id, committed)
      await committed
      confirm(id)
      return finish()
    })
    pending.add(decision)
    return decision.finally(() => { pending.delete(decision) })
  }

  return {
    release: decide,
    resumeRemovals() {
      for (const id of store.removals?.pending ?? []) arm(id, true)
    },
    committing: (id: ProjectId) => commits.get(id),
    released: (id: ProjectId, refresh = false) => releaseBlocksWake(store.read(id, refresh)),
    readDecision,
    settled: () => Promise.allSettled(pending),
    opened(id: ProjectId, register?: (id: ProjectId) => void): Promise<void> | undefined {
      const state = readDecision(id)
      if (state === "waiting") arm(id)
      if (state === "released" && register) {
        failures.delete(id)
        // Do not list a project if clearing the release fails. If listing
        // fails instead, the failed open must still refuse redials.
        const removing = store.removals?.pending.has(id)
        return store.write(id, undefined).then(async () => {
          try { register(id) } catch (error) {
            await store.write(id, "released", removing)
            throw error
          }
        })
      }
      register?.(id)
      return undefined
    },
    stop() {
      stopping = true
      for (const id of timers.keys()) disarm(id)
    },
  }
}
