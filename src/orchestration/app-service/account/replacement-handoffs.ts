import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { processStart } from "../../../infra/process/container/process-container.js"
import { decodeHolderText, encodeHolderText, processHolders } from "../../../infra/process/process-holder.js"
import type { ReplacementHandoff, ReplacementHandoffStore } from "./account-project-registry.js"
import { restartBackoffMs } from "../executor/project-executor-generations.js"
import { ACCOUNT_DRAIN_HARD_EXIT_MS } from "../runtime/runtime-shutdown.js"
import type { SuccessorRows } from "../executor/project-executor-protocol.js"
import type { ProjectRecovery } from "../project-state/project-state-operation.js"
import { projectServingPids } from "./projects/project-serving-lane.js"

const log = Log.create({ service: "replacement-handoffs" })

/** One project's half of a handoff, as its executor answers it. */
interface HandoffComposition {
  handoff(kind: "interrupt_for_replacement" | "continue_after_replacement", handoffId: string): Promise<readonly string[]>
  recoveryReady(handoffId: string): Promise<boolean>
}

/** One open project as both halves of a handoff reach it. */
interface HandoffProject {
  readonly composition: HandoffComposition
  readonly holdClient: () => () => void
  /** Whether a surface holds the project now. */
  readonly held: () => boolean
  /** Serves the project's browser endpoint, at the project's own address
   *  when that is free, which is the one address a browser page redials. */
  readonly openBrowser: () => Promise<string>
}

export interface ReplacementHandoffsOptions {
  readonly lane: ServeLane
  readonly registry: ReplacementHandoffStore
  /** Every project that is open now, by its root. */
  readonly openProjects: () => ReadonlyMap<string, HandoffProject>
  /** Opens a project, or answers the one that is open. */
  readonly open: (projectRoot: string) => Promise<HandoffProject>
  /** Whether the account holds `projectRoot` awake for the phone now. */
  readonly awakeForPhone: (projectRoot: string) => boolean
  /** Holds a continued project awake for the phone until it closes, because
   *  the previous build held it awake for the phone while it handed commands
   *  over there. */
  readonly holdAwakeForPhone: (projectRoot: string) => Promise<void>
  /** The wait before a continuation's next attempt after `failures` failures
   *  in a row. Defaults to the executor restart backoff. */
  readonly retryDelayMs?: (failures: number) => number
  /** The longest wait for a predecessor that still serves a named project.
   *  Defaults to the account's drain bound. */
  readonly predecessorBoundMs?: number
}

export interface ReplacementHandoffs {
  /** Records this generation before its executor starts. If the write fails,
   *  startup fails rather than serving work the next account cannot find. */
  prepareRecovery(projectRoot: string, executorPid: number | undefined): Promise<ProjectRecovery>
  /** Retires a clean generation or transfers its row to the continuation
   *  duty. During shutdown the next service owns that duty. */
  finishRecovery(projectRoot: string, handoffId: string, owed: boolean): Promise<void>
  /** Requires exclusive serving and proof of executor loss before state can open.
   * Older witnesses still owe continuation, not another owner-loss claim. */
  predecessor(projectRoot: string, exclusiveClaim?: boolean): { readonly predecessorPids: readonly number[]; readonly recovery?: ProjectRecovery }
  /** The predecessor's half of a planned replacement (ARCH-RUNTIME-032): records the
   *  row of `handoffId`, before its first await, and cuts the running work of
   *  every open project under it. */
  handOff(handoffId: string): Promise<void>
  /** Adds `projectRoot` to the row this service recorded. An executor that
   *  serves while the handoff exists joins before it hears the handoff, so
   *  work admitted after the cut is continued too. */
  join(projectRoot: string): Promise<void>
  /** A project's executor stopped after the cut and counted the rows the
   *  handoff holds there for the successor: a continuation row per session
   *  to resume and a handover row per command to adopt. A project with none,
   *  which no surface held at the cut, leaves the row, so the successor
   *  opens only projects with work to continue, a command to adopt, or a
   *  surface to serve again (PI-REMOTE-013). A project the phone held awake
   *  at the cut that hands commands over is named as held awake too.
   *  Answers true only when the recorded row still names the project. */
  recordProjectStopped(projectRoot: string, rows: SuccessorRows): Promise<boolean>
  /** Synchronously reads whether this service's persisted handoff still names the project. */
  recoveryPending(projectRoot: string): boolean
  /** Predecessors whose handoff still names this project, excluding our own. */
  predecessorPids(projectRoot: string): readonly number[]
  /** The successor's half, run once after the service listens: one
   *  continuation duty for each project a predecessor's row names, which
   *  retries until that project serves again and has continued. Resolves
   *  once every duty has ended. */
  continueAll(): Promise<void>
  /** Ends every continuation duty; the rows stay for the next start. */
  dispose(): void
}

/** The account's handoffs, over the rows in the account store and the
 *  executors of the projects they name. */
export function createReplacementHandoffs(options: ReplacementHandoffsOptions): ReplacementHandoffs {
  const { lane, registry } = options
  const retryDelayMs = options.retryDelayMs ?? restartBackoffMs
  const predecessorBoundMs = options.predecessorBoundMs ?? ACCOUNT_DRAIN_HARD_EXIT_MS
  const liveWitnesses = new Map<string, ReplacementHandoff>()
  const disposal = new AbortController()
  const duties = new Map<string, Promise<void>>()
  const fencedWitnesses = new Set<string>()
  const plannedReady = new Map<string, Promise<void>>()
  const pendingRows = new Map<string, ReplacementHandoff>()
  const byProject = new Map<string, Set<string>>()
  const emptyPlans = new Set<string>()
  let loaded = false

  const addPending = (row: ReplacementHandoff): void => {
    pendingRows.set(row.handoffId, row)
    for (const root of row.projectRoots) {
      let rows = byProject.get(root)
      if (!rows) byProject.set(root, rows = new Set())
      rows.add(row.handoffId)
    }
  }
  const removePending = (root: string, handoffId: string): void => {
    const rows = byProject.get(root)
    rows?.delete(handoffId)
    if (rows?.size === 0) byProject.delete(root)
  }
  const loadPending = (): void => {
    if (loaded) return
    for (const row of registry.replacementHandoffs(lane)) {
      if (liveWitnesses.has(row.handoffId) || own?.handoffId === row.handoffId) continue
      if (row.projectRoots.length === 0) emptyPlans.add(row.handoffId)
      else addPending(row)
    }
    loaded = true
  }

  const prepareRecovery = async (projectRoot: string, executorPid: number | undefined): Promise<ProjectRecovery> => {
    const handoffId = randomUUID()
    // The state Worker writes chat ownership in the account process. Child
    // and workflow hosts also write owner records from the executor. Never
    // grant authority from a bare pid, which could belong to an older run.
    const account = processHolders.own()
    const executor = executorPid === undefined ? undefined : processStart(executorPid)
    if (!account || executorPid === undefined || executor?.kind !== "process") throw new Error("Could not record the project executor's ownership")
    const ownerStamps = [encodeHolderText(process.pid, account), encodeHolderText(executorPid, { ...account, start: executor.start })]
    const row: ReplacementHandoff = {
      version: 3, handoffId, requestedAt: Date.now(), predecessorPid: process.pid,
      projectRoots: [projectRoot], phoneAwakeRoots: [], ownerStamps,
    }
    liveWitnesses.set(handoffId, row)
    try {
      await registry.recordReplacementHandoff(lane, row)
    } catch (error) {
      liveWitnesses.delete(handoffId)
      throw error
    }
    log.info("project generation recorded for recovery", { lane, handoffId, owners: ownerStamps.length })
    return { handoffId, ownerStamps }
  }

  // Row writes are read-modify-write, so they run one at a time: two
  // projects of one handoff never lose each other's update.
  let rowWrites = Promise.resolve()
  const writeRow = (write: () => Promise<void>): Promise<void> => {
    const next = rowWrites.then(write)
    rowWrites = next.catch(() => {})
    return next
  }

  // The row this service recorded, which only this service writes while it
  // lives: a successor waits for this process to stop serving the projects
  // it names before it reads the row. `heldAtCut` is the projects a surface
  // held at the cut, which stay named with no work to continue: a browser
  // page redials only its project's own address, so the successor must
  // serve the project again for the page to find it. `awakeAtCut` is the
  // projects the phone held awake at the cut; one that hands commands over
  // joins `phoneAwakeRoots`, which the successor holds awake the same way.
  let own: {
    readonly handoffId: string
    readonly requestedAt: number
    readonly projectRoots: Set<string>
    readonly heldAtCut: ReadonlySet<string>
    readonly awakeAtCut: ReadonlySet<string>
    readonly phoneAwakeRoots: Set<string>
  } | undefined
  const recordOwn = (): Promise<void> => {
    const row = own
    if (row === undefined) return Promise.resolve()
    const snapshot = { handoffId: row.handoffId, requestedAt: row.requestedAt, predecessorPid: process.pid, projectRoots: [...row.projectRoots], phoneAwakeRoots: [...row.phoneAwakeRoots] }
    return writeRow(() => registry.recordReplacementHandoff(lane, snapshot))
  }

  /** The row names every project open at the cut before any is cut, so a
   *  crash mid-way still leaves the successor what was cut. It is written
   *  even with no project open, because a project that opens before this
   *  service stops joins it. */
  const handOff = async (handoffId: string): Promise<void> => {
    const open = options.openProjects()
    own = {
      handoffId,
      requestedAt: Date.now(),
      projectRoots: new Set(open.keys()),
      heldAtCut: new Set([...open].flatMap(([root, project]) => project.held() ? [root] : [])),
      awakeAtCut: new Set([...open.keys()].filter((root) => options.awakeForPhone(root))),
      phoneAwakeRoots: new Set(),
    }
    await recordOwn()
    const interrupted = await Promise.all([...open].map(async ([root, { composition }]) => {
      try {
        return (await composition.handoff("interrupt_for_replacement", handoffId)).length
      } catch (error) {
        log.warn("a project could not interrupt its work for the replacement; its stop interrupts what still runs", { projectRoot: root, error: errorMessage(error) })
        return 0
      }
    }))
    log.info("replacement handed off", { handoffId, projects: open.size, interrupted: interrupted.reduce((sum, count) => sum + count, 0) })
  }

  const join = (projectRoot: string): Promise<void> => {
    if (own === undefined || own.projectRoots.has(projectRoot)) return Promise.resolve()
    own.projectRoots.add(projectRoot)
    return recordOwn()
  }

  const recoveryPending = (projectRoot: string): boolean => {
    const row = own
    return row !== undefined && registry.replacementHandoff(lane, row.handoffId)?.projectRoots.includes(projectRoot) === true
  }

  // Each project's stop narrows the row as it happens, while this service
  // still serves that project, so the row is final before the successor,
  // which waits for this process to stop serving the named projects, reads
  // it. A project whose stop never answers, after a crash or at its stop's
  // deadline, stays named, and a service that dies first leaves the whole row.
  const recordProjectStopped = async (projectRoot: string, rows: SuccessorRows): Promise<boolean> => {
    if (own === undefined) return false
    if (rows.handovers > 0 && own.awakeAtCut.has(projectRoot)) {
      own.phoneAwakeRoots.add(projectRoot)
      await recordOwn()
    } else if (rows.continuations + rows.handovers === 0 && !own.heldAtCut.has(projectRoot) && own.projectRoots.delete(projectRoot)) {
      await recordOwn()
    }
    return recoveryPending(projectRoot)
  }

  /** Removes `root` from a predecessor's row, and retires the row once it names no project. */
  const settle = (handoffId: string, root: string): Promise<void> => writeRow(async () => {
    const row = pendingRows.get(handoffId)
    if (!row || !byProject.get(root)?.has(handoffId)) return
    const remaining = row.projectRoots.filter((candidate) => candidate !== root)
    if (remaining.length === 0) {
      await registry.retireReplacementHandoff(lane, handoffId)
      pendingRows.delete(handoffId)
      fencedWitnesses.delete(handoffId)
      plannedReady.delete(handoffId)
    } else {
      const next = { ...row, projectRoots: remaining, phoneAwakeRoots: row.phoneAwakeRoots.filter((candidate) => candidate !== root) }
      await registry.recordReplacementHandoff(lane, next)
      pendingRows.set(handoffId, next)
    }
    removePending(root, handoffId)
  })

  /** The predecessors' rows that still name `root`, oldest first. */
  const pendingFor = (root: string): readonly ReplacementHandoff[] => {
    loadPending()
    return [...byProject.get(root) ?? []].flatMap((id) => pendingRows.get(id) ?? [])
  }

  const requirePriorOwnersGone = (row: ReplacementHandoff): void => {
    if (row.version !== 3 || fencedWitnesses.has(row.handoffId)) return
    // A serving hold is not proof that the old executor stopped. It can
    // outlive the account while the guardian finishes its sweep.
    const stamps = row.ownerStamps
    if (stamps?.length !== 2) throw new Error("Cannot prove the previous project owners stopped (missing identity)")
    for (const stamp of stamps) {
      const holder = decodeHolderText(stamp)
      const state = holder?.kind === "identified" ? processHolders.state(holder).kind : "unknown"
      if (state !== "gone") throw new Error(`Cannot prove the previous project owners stopped (${state})`)
    }
    fencedWitnesses.add(row.handoffId)
  }

  const predecessor = (root: string, exclusiveClaim = true) => {
    if (!exclusiveClaim) throw new Error("The previous service has not released this project")
    const pending = pendingFor(root)
    for (const row of pending) requirePriorOwnersGone(row)
    const witness = pending.findLast((row) => row.version === 3)
    const recovery = witness?.ownerStamps && { handoffId: witness.handoffId, ownerStamps: witness.ownerStamps }
    return { predecessorPids: [...new Set(pending.filter((row) => row.version === 2).map((row) => row.predecessorPid))], recovery }
  }

  const awaitPlannedRelease = (row: ReplacementHandoff): Promise<void> => {
    const waiting = plannedReady.get(row.handoffId)
    if (waiting) return waiting
    const next = (async (): Promise<void> => {
      const checked = new Set<string>()
      let current: ReplacementHandoff | undefined = row
      while (current && !disposal.signal.aborted) {
        const unchecked = current.projectRoots.filter((root) => !checked.has(root))
        if (unchecked.length === 0) break
        const pid = current.predecessorPid
        await Promise.all(unchecked.map((root) => awaitPredecessor(root, pid, lane, predecessorBoundMs, disposal.signal)))
        for (const root of unchecked) checked.add(root)
        current = registry.replacementHandoff(lane, row.handoffId)
      }
      if (disposal.signal.aborted) return
      for (const root of row.projectRoots) removePending(root, row.handoffId)
      if (current?.projectRoots.length) {
        addPending(current)
        for (const root of current.projectRoots) if (!duties.has(root)) wake(root, row.handoffId)
      } else {
        pendingRows.delete(row.handoffId)
        if (current) emptyPlans.add(current.handoffId)
      }
    })().catch((error: unknown) => {
      plannedReady.delete(row.handoffId)
      throw error
    })
    plannedReady.set(row.handoffId, next)
    return next
  }

  /** One attempt to continue every row that names `root`: each row's own
   *  predecessor is waited for, then the project is opened with its browser
   *  endpoint and held while its executor adopts the commands each row
   *  handed over and resumes the work each row authorized. The executor
   *  resumes a session only while its work still
   *  waits where the runtime interrupted it, which the session's
   *  conversation records, and retires the session's row once that resume
   *  has settled, so an attempt that repeats a continuation resumes nothing
   *  twice. A project the phone held awake under the previous build while
   *  that build handed its commands over is held awake the same way here
   *  (PI-REMOTE-023). The release returns the project to its idle grace: a
   *  surface that reattaches within it holds the project, and a project
   *  that nothing holds and no work keeps closes, as any idle project does
   *  (PI-REMOTE-013). Each row continues on its own. A row whose
   *  continuation fails keeps its place for `root`, and the later rows
   *  continue and settle. The attempt then rejects with one AggregateError
   *  that names each failed row, so the duty retries only those rows. A
   *  failed open or browser endpoint fails the whole attempt. */
  const continueOnce = async (root: string): Promise<void> => {
    for (const row of pendingFor(root)) {
      if (row.version === 2) await awaitPlannedRelease(row)
      else requirePriorOwnersGone(row)
    }
    const pending = pendingFor(root)
    if (pending.length === 0 || disposal.signal.aborted) return
    if (!existsSync(root)) {
      log.warn("a project the replacement named no longer exists; there is nothing to continue", { projectRoot: root })
      for (const row of pending) await settle(row.handoffId, root)
      return
    }
    const project = await options.open(root)
    if (disposal.signal.aborted) return
    const release = project.holdClient()
    try {
      // A planned replacement must restore the address a page redials.
      // An owner-loss check needs no browser endpoint to resume work.
      if (pending.some((row) => row.ownerStamps === undefined)) await project.openBrowser()
      const failures: { readonly handoffId: string; readonly error: unknown }[] = []
      for (const handoff of pending) {
        if (disposal.signal.aborted) return
        try {
          const ready = handoff.version === 2 || await project.composition.recoveryReady(handoff.handoffId)
          const resumed = ready ? await project.composition.handoff("continue_after_replacement", handoff.handoffId) : []
          const awake = handoff.phoneAwakeRoots.includes(root)
          if (awake) await options.holdAwakeForPhone(root)
          await settle(handoff.handoffId, root)
          log.info("project replacement duty settled", { projectRoot: root, handoffId: handoff.handoffId, resumed: resumed.length, awakeForPhone: awake })
        } catch (error) {
          failures.push({ handoffId: handoff.handoffId, error })
        }
      }
      if (failures.length > 0) {
        const reasons = failures.map(({ handoffId, error }) => `${handoffId}: ${errorMessage(error)}`).join("; ")
        throw new AggregateError(failures.map(({ error }) => error), `The continuation of ${failures.length} of ${pending.length} handoffs failed, and each keeps its row: ${reasons}`)
      }
    } finally {
      release()
    }
  }

  /** The one continuation duty of `root` for this service's life: it retries
   *  a failed attempt, the project's open, its browser endpoint, or its
   *  executor's resume, on the restart backoff until the project has
   *  continued, and warns only when the reason changes. A project whose
   *  directory is gone has nothing to continue and leaves the row. */
  const duty = async (root: string): Promise<void> => {
    let failures = 0
    let reported: string | undefined
    while (!disposal.signal.aborted && pendingFor(root).length > 0) {
      try {
        await continueOnce(root)
        failures = 0
      } catch (error) {
        if (disposal.signal.aborted) return
        failures += 1
        const reason = errorMessage(error)
        if (reason !== reported) log.warn("a project could not continue the replacement's work yet; it is retried", { projectRoot: root, error: reason })
        reported = reason
        await abortableSleep(retryDelayMs(failures), disposal.signal)
      }
    }
  }

  // An executor can die while the same project continues an older handoff.
  // The running duty reads the rows again after every attempt. Remove it
  // before the last check so an arrival at that boundary cannot be lost.
  const continueProject = (root: string): Promise<void> => {
    const running = duties.get(root)
    if (running) return running
    const next = duty(root).finally(() => { duties.delete(root) }).then(() => {
      if (!disposal.signal.aborted && pendingFor(root).length > 0) return continueProject(root)
    })
    duties.set(root, next)
    return next
  }

  const wake = (root: string, handoffId: string): void => {
    void continueProject(root).catch((error: unknown) => {
      log.warn("project recovery could not read its handoff; the next service retries it", { handoffId, error: errorMessage(error) })
    })
  }

  const finishRecovery = async (root: string, handoffId: string, owed: boolean): Promise<void> => {
    if (!owed) await registry.retireReplacementHandoff(lane, handoffId)
    else if (!disposal.signal.aborted) {
      const row = liveWitnesses.get(handoffId)
      if (row) {
        fencedWitnesses.add(handoffId)
        addPending(row)
      }
    }
    liveWitnesses.delete(handoffId)
    log.info("project generation released", { lane, handoffId, owed, stopping: disposal.signal.aborted })
    // Never join the wake here: generation acquisition first joins this
    // recovery, and would wait for itself.
    if (owed && !disposal.signal.aborted) wake(root, handoffId)
  }

  const continueAll = async (): Promise<void> => {
    loadPending()
    // A keyed refresh can discover a late admission after this pass starts.
    while (!disposal.signal.aborted && byProject.size > 0) {
      await Promise.all([...byProject.keys()].map(continueProject))
    }
    for (const handoffId of emptyPlans) {
      await writeRow(() => registry.retireReplacementHandoff(lane, handoffId))
      emptyPlans.delete(handoffId)
    }
  }

  return { prepareRecovery, finishRecovery, predecessor, handOff, join, recordProjectStopped, recoveryPending, predecessorPids: (root) => predecessor(root).predecessorPids, continueAll, dispose: () => disposal.abort() }
}

/** Waits for a planned predecessor's serving hold, without signalling its PID. */
async function awaitPredecessor(root: string, pid: number, lane: ServeLane, boundMs: number, signal: AbortSignal): Promise<void> {
  if (pid === process.pid) return
  const deadline = Date.now() + boundMs
  while (!signal.aborted && projectServingPids(root, lane).includes(pid)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error("The previous service still holds the project past its shutdown bound")
    await abortableSleep(Math.min(remaining, 100), signal)
  }
}

function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  const slept = Promise.withResolvers<void>()
  const done = (): void => {
    clearTimeout(timer)
    signal.removeEventListener("abort", done)
    slept.resolve()
  }
  const timer = setTimeout(done, milliseconds)
  signal.addEventListener("abort", done, { once: true })
  return slept.promise
}
