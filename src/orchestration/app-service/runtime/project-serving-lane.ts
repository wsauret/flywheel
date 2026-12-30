import * as fs from "node:fs"
import { Option, Schema } from "effect"

import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import type { ContainedDirectory } from "../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { ProjectFolders } from "../../../infra/platform/files/directory-authorities.js"
import { openExistingStateDirectory, openStateDirectory, type ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { holderCount, registerSharedHolderIn, releaseSharedHolderIn, sharedHoldersIn, type SharedHold } from "../../../infra/process/locks/lock-steps.js"
import { withLockIn } from "../../../infra/process/locks/ownership-file-lock.js"
import { holderOnAnotherSystem, type ProjectHolder } from "../../../protocol/runtime/project-holder.js"
import { refusalFromAnotherSystem, refuseOwnersOnOtherSystems } from "../../workspace-state/project-state-lease.js"
import { ACCOUNT_DRAIN_HARD_EXIT_MS } from "./runtime-shutdown.js"

const log = Log.create({ service: "project-serving-lane" })

const otherLane = (lane: ServeLane): ServeLane => lane === "installed" ? "dev" : "installed"

/** What a service leaves in a project that it has open. */
export const OPEN_MARKER = "project-serving.open"

const servingGate = (lane: ServeLane): string => `project-serving.${lane}.lock`
const executionGate = "project-execution.lock"
const headlessGate = "project-execution.headless.lock"
const HOLDER_GATES: readonly (readonly [ProjectHolder, string])[] = [["installed", servingGate("installed")], ["dev", servingGate("dev")], ["headless", headlessGate]]

const MARKER_LIMIT = 1_024

// A marker with no deadline requires recovery. Compatibility: last written by v0.1.7.
const OpenMarkerSchema = Schema.Struct({
  lane: Schema.Literals(["dev", "installed"]),
  awakeForPhone: Schema.optionalKey(Schema.Literal(true)),
  returnUntil: Schema.optionalKey(Schema.Finite),
  // A live service can crash with work even while waiting for a client.
  // Only a settled close can mark a return as the sole reason to open.
  returnOnly: Schema.optionalKey(Schema.Literal(true)),
})
export type OpenMarker = typeof OpenMarkerSchema.Type
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(OpenMarkerSchema))

function expiredReturn(marker: OpenMarker): boolean {
  return marker.returnOnly === true && marker.returnUntil !== undefined && marker.returnUntil <= Date.now()
}

const SAME_LANE_POLL_MS = 50
const LEFT_OPEN_POLL_MS = 250

function openFlywheelDirectory({ projectRoot, stateDir }: ProjectFolders): ContainedDirectory {
  // The folder that holds the data folder must exist before a contained
  // operation can open it; a project
  // opened for the first time keeps the user's own mode on its root, and
  // everything Flywheel owns below it is private.
  fs.mkdirSync(projectRoot, { recursive: true })
  return openStateDirectory(stateDir, ".", { privateDirectories: true })
}

/** The live processes of `lane` that serve the project now, its executor
 *  included, by the pids that name them on this system. A read only: a
 *  project whose directory or state directory is absent has no server, and the
 *  read creates neither, so asking about a project the person deleted never
 *  brings it back. */
export function projectServingPids(stateDir: ProjectStateDir, lane: ServeLane): readonly number[] {
  return readFlywheelDirectory(stateDir, (flywheel) => sharedHoldersIn(flywheel, servingGate(lane), "inspect").pids) ?? []
}

function readMarker(flywheel: ContainedDirectory): OpenMarker | undefined {
  const contents = flywheel.readFile(OPEN_MARKER, MARKER_LIMIT)?.toString("utf-8")
  return contents === undefined ? undefined : Option.getOrUndefined(decodeMarker(contents))
}

/** A release needs proof that every holder of this lane is gone, including
 *  this service, unreadable holders, and other process namespaces. Before
 *  committing, also check for a predecessor's unconsumed recovery marker. */
export function laneHoldsProject(stateDir: ProjectStateDir, lane: ServeLane, includeRecovery = false): boolean {
  return readFlywheelDirectory(stateDir, (flywheel) => {
    if (holderCount(sharedHoldersIn(flywheel, servingGate(lane), "inspect")) > 0) return true
    const marker = includeRecovery ? readMarker(flywheel) : undefined
    return marker?.lane === lane && !marker.returnOnly
  }) ?? false
}

/** Which other process has the project open now: the service of a lane, a
 *  headless run, or a process on another system, and never this process. A
 *  holder whose record cannot be read counts, because it is not proven gone,
 *  as it does for a claim. A read only, like `projectServingPids`. */
export function projectHolder(stateDir: ProjectStateDir): ProjectHolder | undefined {
  return readFlywheelDirectory(stateDir, (flywheel) => {
    const here = HOLDER_GATES.find(([, gate]) => {
      const { pids, unreadable, otherNamespacePids = [] } = sharedHoldersIn(flywheel, gate, "inspect")
      return unreadable > 0 || otherNamespacePids.length > 0 || pids.some((pid) => pid !== process.pid)
    })
    if (here !== undefined) return here[0]
    const elsewhere = refusalFromAnotherSystem(flywheel)
    return elsewhere && holderOnAnotherSystem(elsewhere)
  })
}

/** Runs the synchronous `work` while no process can claim the project whose
 *  data folder is held, and tells it whether one has it claimed now. A process
 *  that does the same meanwhile makes this one wait, for at most `waitMs`. */
export function withProjectClaims<T>(flywheel: ContainedDirectory, waitMs: number, work: (claimed: boolean) => T): Promise<T> {
  return withLockIn(flywheel, executionGate, () => work(HOLDER_GATES.some(([, gate]) => {
    const { pids, unreadable, otherNamespacePids = [] } = sharedHoldersIn(flywheel, gate)
    return pids.length + unreadable + otherNamespacePids.length > 0
  })), undefined, { waitMs })
}

/** An open that another live process refused by holding the project. The
 *  failure lasts only as long as that process holds it. */
export class ProjectHeldError extends Error {
  override readonly name = "ProjectHeldError"
}

/** The marker that an earlier service of `lane` left in the project, because
 *  it crashed there or closed it with work to continue or a surface to serve
 *  again, or nothing. Waits while such a service still closes the project. */
export async function leftOpen(stateDir: ProjectStateDir, lane: ServeLane, signal: AbortSignal): Promise<OpenMarker | undefined> {
  for (;;) {
    const marker = readFlywheelDirectory(stateDir, readMarker)
    if (signal.aborted || marker?.lane !== lane) return undefined
    const pids = projectServingPids(stateDir, lane)
    // The account can join its own opener without waiting on that opener's executor.
    if (pids.length === 0 || pids.includes(process.pid)) {
      return expiredReturn(marker) ? undefined : marker
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, LEFT_OPEN_POLL_MS) })
  }
}

function readFlywheelDirectory<T>(stateDir: ProjectStateDir, read: (flywheel: ContainedDirectory) => T): T | undefined {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return undefined
  try {
    return read(flywheel)
  } finally {
    flywheel.close()
  }
}

function writeMarker(flywheel: ContainedDirectory, contents: string): void {
  const error = flywheel.writeFile(OPEN_MARKER, contents)
  if (error) throw error
}

/** Converts a released account handoff to the same marker that an open
 *  leaves. A newer marker wins, and a missing project stays missing.
 *  Compatibility: last written by v0.1.7. */
export async function restoreReleasedProjectMarker(stateDir: ProjectStateDir, lane: ServeLane, open: Pick<OpenMarker, "awakeForPhone">): Promise<void> {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return
  try {
    await withLockIn(flywheel, executionGate, () => {
      if (flywheel.readFile(OPEN_MARKER, MARKER_LIMIT) === undefined) writeMarker(flywheel, JSON.stringify({ lane, ...open } satisfies OpenMarker))
    })
  } finally {
    flywheel.close()
  }
}

function refuseExecutionHolder(flywheel: ContainedDirectory, projectRoot: string, gate: string, owner: string): void {
  const { pids: here, unreadable, otherNamespacePids = [] } = sharedHoldersIn(flywheel, gate)
  const pids = [...here, ...otherNamespacePids]
  if (pids.length === 0 && unreadable === 0) return
  const holders = [
    ...(pids.length > 0 ? [`pid ${pids.join(", ")}`] : []),
    ...(unreadable > 0 ? [`${unreadable} ${unreadable === 1 ? "holder" : "holders"} whose record cannot be read`] : []),
  ]
  throw new ProjectHeldError(`${projectRoot} is open in ${owner} (${holders.join("; ")}); close it there or open it from that lane`)
}

/** The serving claim is still needed to retry removal of its holder. */
export class ServingHolderReleaseError extends Error {
  override readonly name = "ServingHolderReleaseError"
}

/** Owns the claim's directory until release, including failed acquisition. */
async function claimProjectExecution(project: ProjectFolders, acquire: (flywheel: ContainedDirectory, register: (gate: string) => void) => Promise<void>, beforeRelease?: (flywheel: ContainedDirectory) => void): Promise<() => void> {
  const flywheel = openFlywheelDirectory(project)
  let hold: SharedHold | undefined
  try {
    await acquire(flywheel, (gate) => { hold = registerSharedHolderIn(flywheel, gate) })
  } catch (error) {
    try {
      if (hold) releaseSharedHolderIn(flywheel, hold)
    } finally {
      flywheel.close()
    }
    throw error
  }
  let first = true
  return () => {
    if (!hold) return
    let markerFailure: { error: unknown } | undefined
    try {
      if (first) beforeRelease?.(flywheel)
    } catch (error) {
      markerFailure = { error }
    }
    first = false
    try {
      releaseSharedHolderIn(flywheel, hold)
    } catch (cause) {
      // Only an account claim has a marker and a slot for a later retry.
      if (beforeRelease) throw new ServingHolderReleaseError("The project holder could not be removed", { cause })
      hold = undefined
      flywheel.close()
      throw cause
    }
    hold = undefined
    flywheel.close()
    if (markerFailure) throw markerFailure.error
  }
}

/** Claims exclusive headless project execution before opening project state.
 * Only a headless chat that hosts its own runtime claims it: an unattended
 * chat, or a chat whose tools or credentials differ from the account's. An
 * attended chat is a client of the account service, as a terminal is, and
 * claims nothing. Refuses every live or
 * unreadable served or headless holder, including this process's other
 * hosts, and first of all a project that another system may have open. The
 * marker of a service stays, because the next service continues what that one
 * left. The caller releases only after runtime settlement. */
export async function claimHeadlessProjectExecution(project: ProjectFolders): Promise<() => void> {
  const { projectRoot, stateDir } = project
  refuseOwnersOnOtherSystems(stateDir)
  return claimProjectExecution(project, async (flywheel, register) => {
    await withLockIn(flywheel, executionGate, () => {
      refuseExecutionHolder(flywheel, projectRoot, headlessGate, "headless execution")
      for (const lane of ["dev", "installed"] as const) {
        refuseExecutionHolder(flywheel, projectRoot, servingGate(lane), `the ${lane} lane`)
      }
      register(headlessGate)
    })
  })
}

export interface ProjectServingClaim {
  readonly release: () => void
  /** A service opened the project last and did not close it with nothing
   *  left to do, so the work that its exit cut is continued. */
  readonly continues: boolean
  /** The previous service of this lane held the machine awake for a phone. */
  readonly awakeForPhone?: true
  /** The previous service's unexpired deadline in this lane. */
  readonly returnUntil?: number
  /** Updates the live crash marker without declaring the project idle. */
  readonly recordReturn?: (until: number | undefined) => void
  /** Decides what the release leaves: the marker, when the close left work to
   *  continue or a surface to serve again, or nothing. A claim whose project
   *  never opened leaves the marker that it found. */
  leave(open: Omit<OpenMarker, "lane"> | undefined): void
}

/** Claims a project for this lane's account service.
 *
 *  A project is open in at most one lane at a time, and in one service of
 *  that lane. Each service, and each executor it starts
 *  (`registerProjectExecutor`), marks the project with a shared holder beside
 *  the project's state generation gate, which names it by its process
 *  identity.
 *  - A live process of the other lane refuses the claim, naming that lane and
 *    pid so the user can close it there or open it from that lane. So does a
 *    holder of the other lane whose record cannot be read, because it is not
 *    proven gone.
 *  - A live process of this lane that is not this one belongs to a
 *    predecessor that still closes the project after it withdrew its socket
 *    (ARCH-RUNTIME-028): the claim waits for it to go, for at most the
 *    account's drain hard-exit bound, and then refuses. So a claim proves
 *    that nothing of an earlier service still runs here.
 *  A holder proven gone is swept, never honoured, so a crashed service, or a
 *  pid that another process now holds, blocks nothing. Headless execution
 *  always refuses the claim. Checks and registration share a short mutex with
 *  headless claimers; predecessor waits never hold that mutex. */
export async function claimProjectServing(project: ProjectFolders, lane: ServeLane, waitMs = ACCOUNT_DRAIN_HARD_EXIT_MS): Promise<ProjectServingClaim> {
  const { projectRoot, stateDir } = project
  refuseOwnersOnOtherSystems(stateDir)
  let open: OpenMarker = { lane }
  let previous: string | undefined
  const failures = coalesceRepeats<string>({
    windowMs: 60_000,
    first: (_, kind) => log.warn("project return deadline could not be saved for crash recovery", { projectRoot, kind }),
    repeated: (_, { count }) => log.warn("project return deadline writes failed again", { projectRoot, count }),
  })
  let directory: ContainedDirectory
  let during: string
  let leaves: string | undefined
  const release = await claimProjectExecution(project, async (flywheel, register) => {
    const other = otherLane(lane)
    const deadline = Date.now() + waitMs
    const claimIfReady = (): boolean => {
      refuseExecutionHolder(flywheel, projectRoot, servingGate(other), `the ${other} lane`)
      refuseExecutionHolder(flywheel, projectRoot, headlessGate, "headless execution")
      const { pids, unreadable, otherNamespacePids = [] } = sharedHoldersIn(flywheel, servingGate(lane))
      // A service in another pid namespace can have this process's own pid there.
      const predecessors = [...pids.filter((pid) => pid !== process.pid), ...otherNamespacePids]
      if (predecessors.length > 0 || unreadable > 0) {
        if (Date.now() < deadline) return false
        throw new ProjectHeldError(`The previous Flywheel service has not released ${projectRoot} (${predecessors.length > 0 ? `pid ${predecessors.join(", ")}` : "its record cannot be read"})`)
      }
      previous = flywheel.readFile(OPEN_MARKER, MARKER_LIMIT)?.toString("utf-8")
      const prior = previous === undefined ? undefined : Option.getOrUndefined(decodeMarker(previous))
      if (prior?.lane === lane && !expiredReturn(prior)) {
        open = {
          lane,
          ...(prior.awakeForPhone ? { awakeForPhone: true } : {}),
          ...(prior.returnUntil !== undefined && prior.returnUntil > Date.now() ? { returnUntil: prior.returnUntil } : {}),
        }
      }
      during = JSON.stringify(open)
      directory = flywheel
      leaves = previous
      register(servingGate(lane))
      if (previous !== during) writeMarker(flywheel, during)
      return true
    }
    let ready = await withLockIn(flywheel, executionGate, claimIfReady)
    if (!ready) log.info("project open waits for the previous service to close it", { projectRoot })
    while (!ready) {
      await new Promise<void>((resolve) => { setTimeout(resolve, SAME_LANE_POLL_MS) })
      ready = await withLockIn(flywheel, executionGate, claimIfReady)
    }
  }, (flywheel) => {
    failures.end()
    if (leaves === undefined) flywheel.removeFile(OPEN_MARKER)
    else if (leaves !== during) writeMarker(flywheel, leaves)
  })
  return {
    release,
    continues: previous !== undefined,
    recordReturn(until) {
      const next = JSON.stringify({ ...open, returnUntil: until })
      try {
        writeMarker(directory, next)
        during = next
        failures.end()
      } catch (error) {
        failures.observe(projectRoot, error instanceof Error ? error.name : typeof error)
      }
    },
    ...(open.awakeForPhone ? { awakeForPhone: true } : {}),
    ...(open.returnUntil === undefined ? {} : { returnUntil: open.returnUntil }),
    leave(next) { leaves = next === undefined ? undefined : JSON.stringify({ lane, ...next } satisfies OpenMarker) },
  }
}

/** Marks this executor as a holder of the project until the returned release
 *  or its exit, so no later service claims the project while it still runs.
 *  Refuses when another service holds the project already, because the
 *  account of this executor is then gone. */
export function registerProjectExecutor(project: ProjectFolders, lane: ServeLane, accountPid: number): Promise<() => void> {
  return claimProjectExecution(project, async (flywheel, register) => {
    await withLockIn(flywheel, executionGate, () => {
      const { pids, otherNamespacePids = [] } = sharedHoldersIn(flywheel, servingGate(lane))
      if (otherNamespacePids.length > 0 || (pids.length > 0 && !pids.includes(accountPid))) throw new Error("another Flywheel service holds the project")
      register(servingGate(lane))
    })
  })
}
