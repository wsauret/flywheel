import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { errnoCode } from "../../infra/platform/files/system-error.js"
import type { ProjectFolders } from "../../infra/platform/files/directory-authorities.js"
import { openExistingStateDirectory, type ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { Log } from "../../infra/diagnostics/log.js"
import { releaseLockSyncIn, holdersOnOtherSystemsIn, liveSharedHoldersIn, ownsGateIn, registerSharedHolderIn, releaseSharedHolderIn, removeHoldersOnOtherSystemsIn, type LockHold, type TryLockOptions, type SharedHold } from "../../infra/process/locks/lock-steps.js"
import { acquireLockSyncIn, LockRefusal, tryAcquireLockSyncIn, withLockIn } from "../../infra/process/locks/ownership-file-lock.js"
import { startRefusalText } from "../../protocol/client/copy/start-failure-copy.js"
import { ServeStartupFailure, type OpenOnAnotherSystem } from "../../protocol/runtime/serve-handshake.js"
import { MOVE_NOTE } from "../../infra/projects/project-place.js"
import { EVENT_STORE_MEMBER, refreshStoreFiles } from "./store-files.js"

const log = Log.create({ service: "project-state-lease" })

/** One project's state generation is the workspace members that belong to one
 *  epoch: the event store, its sidecars, and the session tree. Every process
 *  that reads or writes those members owns the generation for as long as it
 *  holds them open.
 *
 *  Ownership is shared for that normal lifetime and exclusive for the window
 *  that inspects the epoch and upgrades the stored facts, or that rebuilds the
 *  closed store. The exclusive window also serializes inspection, so two starts
 *  cannot both create the generation of a new project.
 *
 *  The gate and its shared-holder entries live in the one held `.flywheel`
 *  directory the whole lease is bound to, so the lock a start acquires and the
 *  members it then inspects are entries of one directory: a `.flywheel`
 *  replaced after the gate was taken cannot split the lock from the generation
 *  it guards. */
const GENERATION_GATE = "project-generation.lock"

/** The gate of the readers that own nothing (`readStoreUnowned`). Only the
 *  check for owners on other systems reads it, so such a reader holds up no
 *  open, upgrade, or Reclaim storage of this system. */
const READER_GATE = "project-reading.lock"

/** Whether the entry `name` of a data folder is a lock file, or a record that the lock protocol puts beside one
 *  (`lock-steps.ts`). Those are of the processes that use that folder. */
export const isLock = (name: string): boolean => /^project-[a-z.-]+\.lock(?:\.(?:shared|owner|reclaim)\..+)?$/.test(name)

/** The gate that another system holds is never taken over here. */
const HOLDS_ELSEWHERE: TryLockOptions = { otherSystems: "hold" }

export interface ProjectStateLease {
  release(): void
}

/** Shared ownership, held while the store is open. */
export interface SharedProjectStateLease extends ProjectStateLease {
  /** Runs the synchronous `work` while this lease is the only owner of the
   *  generation, and answers its result. No other process can become an owner
   *  until `work` returns, so keep it short: a start waits for it. Answers
   *  null without running `work` when another process owns the generation or
   *  holds its exclusive window, and never waits for one. */
  ifSoleOwner<T>(work: () => T): T | null
}

export interface ProjectStateGeneration extends ProjectStateLease {
  /** Whether another process still owns this generation. While one does, no
   *  row it may have read is deleted or rewritten under it. */
  readonly otherOwnersLive: boolean
  /** Trade the exclusive window for shared ownership of the same generation,
   *  which the caller holds for as long as it keeps the store open. */
  downgrade(): SharedProjectStateLease
}

/** Open the exclusive window over the state generation of the held `.flywheel`
 *  directory. Waits a short time for any other window, and for any exclusive
 *  owner, to finish. When one does not, throws a `LockRefusal` that tells the
 *  person to wait and try again.
 *
 *  Throws a `ServeStartupFailure` that names `open-on-another-system` when an
 *  owner on another system, such as a container, may have the store open. No
 *  lock of the store reaches that system, and two systems that write one store
 *  destroy it (ARCH-RUNTIME-094).
 *
 *  Throws while a cut move of the project's data left the store without its
 *  name: only the next open of the project finishes it, and a reader must not
 *  take the project for an empty one.
 *
 *  Every caller opens the store next, so on Linux the first owner also waits
 *  until a container's file share shows the store as it is (`refreshStoreFiles`).
 *
 *  Takes ownership of `flywheel`: the directory stays open for as long as any
 *  lease derived from this window is held, and is closed when the last one is
 *  released, or immediately when the window is refused. */
export function acquireProjectStateGeneration(flywheel: ContainedDirectory): ProjectStateGeneration {
  let acquired: LockHold | undefined
  let otherOwnersLive: boolean
  try {
    acquired = acquireLockSyncIn(flywheel, GENERATION_GATE, undefined, HOLDS_ELSEWHERE)
    refuseOtherSystems(flywheel)
    if (flywheel.hasEntry(MOVE_NOTE) && !flywheel.hasEntry(EVENT_STORE_MEMBER)) throw new Error("Flywheel did not finish moving the data of this project. Open the project in Flywheel, then try again.")
    otherOwnersLive = liveSharedHoldersIn(flywheel, GENERATION_GATE) > 0
    // Only a container, which is Linux, reads a project through a file share.
    // A live owner did this when it opened the store, and no other system has
    // written since.
    if (!otherOwnersLive && process.platform === "linux") refreshStoreFiles(flywheel)
  } catch (err) {
    try {
      if (acquired !== undefined) releaseLockSyncIn(flywheel, acquired)
      // The gate itself can be what the other system holds.
      else if (err instanceof LockRefusal) refuseOtherSystems(flywheel)
    } finally {
      flywheel.close()
    }
    if (!(err instanceof LockRefusal && err.clearsItself)) throw err
    // The lock's own message names the pid, which a person needs when the holder hangs.
    throw new LockRefusal(`Another Flywheel process is opening this project or maintaining its store. Wait until it finishes, then try again. (${err.message})`, true)
  }
  const gate = acquired
  let handedOver = false
  return {
    otherOwnersLive,
    downgrade(): SharedProjectStateLease {
      // Registered before the gate is released, so a start that acquires the
      // gate next already observes this process as an owner.
      const hold = registerSharedHolderIn(flywheel, GENERATION_GATE)
      handedOver = true
      releaseLockSyncIn(flywheel, gate)
      return sharedLease(flywheel, hold)
    },
    release(): void {
      if (handedOver) return
      releaseLockSyncIn(flywheel, gate)
      flywheel.close()
    },
  }
}

/** Whether this process owns the project's state generation in any of its
 *  threads. Every owner takes it before it opens the store. A read only: a
 *  project with no state directory has no owner. */
export function ownsProjectState(stateDir: ProjectStateDir): boolean {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return false
  try {
    return ownsGateIn(flywheel, GENERATION_GATE)
  } finally {
    flywheel.close()
  }
}

/** Refuses, without a write or a record, while an owner on another system may
 *  have the project's store open, with the same failure as
 *  `acquireProjectStateGeneration`. A claim of the project asks this first, so
 *  that a refused one starts nothing and leaves nothing. The lease stays the
 *  one guard, because an owner can arrive after this answer. */
export function refuseOwnersOnOtherSystems(stateDir: ProjectStateDir): void {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return
  try {
    const owners = ownersOnOtherSystems(flywheel)
    if (owners !== undefined) throw owners.failure
  } finally {
    flywheel.close()
  }
}

/** Runs `read` over the project's store while this process owns the store as
 *  a reader, so that no other system opens it meanwhile. A check before the
 *  read is not enough: even a read-only connection truncates the store's
 *  shared-memory file, and a process on another system that has the file mapped
 *  then dies. Fails as `acquireProjectStateGeneration` does, and runs no
 *  upgrade.
 *
 *  A project without a state directory has no store to own, so `read` runs
 *  and nothing is created. In a state directory that this user cannot write,
 *  such as an archive that is mounted read-only, `read` runs after the check
 *  alone: such a reader cannot change the shared memory either. */
export function withStoreHeld<T>(stateDir: ProjectStateDir, read: () => Promise<T>): Promise<T>
export function withStoreHeld<T>(stateDir: ProjectStateDir, read: () => T): T
export function withStoreHeld<T>(stateDir: ProjectStateDir, read: () => T | Promise<T>): T | Promise<T> {
  const lease = holdStore(stateDir)
  let result: T | Promise<T>
  try {
    result = read()
  } catch (error) {
    lease?.release()
    throw error
  }
  if (result instanceof Promise) return result.finally(() => { lease?.release() })
  lease?.release()
  return result
}

/** Runs `read` over the project's store while another system sees this
 *  process as a reader and does not open the store, for the reason that
 *  `withStoreHeld` gives. For this system it is as if no one read: a process
 *  here can open, close, upgrade, or rebuild the store meanwhile, so `read`
 *  must stand that (ARCH-RUNTIME-092).
 *
 *  It never waits. The record is written before the look at the other systems,
 *  and an owner there writes its own before it looks at this one, so at least
 *  one of the two sees the other. Fails as `acquireProjectStateGeneration`
 *  does. Without a state directory, or in one that this user cannot write, it
 *  does what `withStoreHeld` does. */
export async function readStoreUnowned<T>(stateDir: ProjectStateDir, read: () => Promise<T>): Promise<T> {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return await read()
  let hold: SharedHold | undefined
  try {
    hold = registerReader(flywheel)
    const owners = ownersOnOtherSystems(flywheel)
    if (owners !== undefined) throw owners.failure
    return await read()
  } finally {
    try {
      if (hold !== undefined) releaseSharedHolderIn(flywheel, hold)
    } finally {
      flywheel.close()
    }
  }
}

function registerReader(flywheel: ContainedDirectory): SharedHold | undefined {
  try {
    // No owner here asks this gate, so the next reader removes the record of one that was killed.
    liveSharedHoldersIn(flywheel, READER_GATE)
    return registerSharedHolderIn(flywheel, READER_GATE)
  } catch (error) {
    if (UNWRITABLE.has(errnoCode(error))) return undefined
    throw error
  }
}

/** What the file system answers for an entry in a directory this user cannot write. */
const UNWRITABLE: ReadonlySet<string | undefined> = new Set(["EACCES", "EPERM", "EROFS"])

function holdStore(stateDir: ProjectStateDir): ProjectStateLease | undefined {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return undefined
  try {
    return acquireProjectStateGeneration(flywheel).downgrade()
  } catch (error) {
    if (!UNWRITABLE.has(errnoCode(error))) throw error
    refuseOwnersOnOtherSystems(stateDir)
    return undefined
  }
}

/** Takes the word of a person that the project's owners on other systems have
 *  ended, as one that was killed cannot report its end, and removes every
 *  holder record that they left in the project's state directory until
 *  `since`, the time that the refusal named. An owner that came later is one
 *  that the person was not asked about: its record stays, and the next open is
 *  refused with its time. Rejects when a process of this system keeps the
 *  gate. */
export async function endOwnersOnOtherSystems({ projectRoot, stateDir }: ProjectFolders, since: number): Promise<void> {
  const flywheel = openExistingStateDirectory(stateDir)
  if (flywheel === undefined) return
  try {
    let removed = 0
    try {
      removed = await withLockIn(flywheel, GENERATION_GATE, () => removeHoldersOnOtherSystemsIn(flywheel, since), undefined, { otherSystems: { endedUntil: since } })
    } catch (error) {
      // A later owner on another system can hold the gate itself.
      if (!(error instanceof LockRefusal) || ownersOnOtherSystems(flywheel) === undefined) throw error
    }
    log.info("a person said that the project's owners on other systems have ended; their records until then are removed", { projectRoot, since, removed })
  } finally {
    flywheel.close()
  }
}

/** The refusal that an owner or a reader on another system causes, when one may
 *  have the store of the held `.flywheel` directory open. A read only. */
export function refusalFromAnotherSystem(flywheel: ContainedDirectory): OpenOnAnotherSystem | undefined {
  return ownersOnOtherSystems(flywheel)?.refusal
}

/** Every owner and every reader on another system, as one refusal. */
function ownersOnOtherSystems(flywheel: ContainedDirectory): { readonly count: number; readonly refusal: OpenOnAnotherSystem; readonly failure: ServeStartupFailure } | undefined {
  const owners = holdersOnOtherSystemsIn(flywheel, GENERATION_GATE, READER_GATE)
  if (owners === undefined) return undefined
  const refusal: OpenOnAnotherSystem = { kind: "open-on-another-system", since: owners.since, running: owners.running }
  return { count: owners.count, refusal, failure: new ServeStartupFailure(startRefusalText(refusal), refusal) }
}

function refuseOtherSystems(flywheel: ContainedDirectory): void {
  const owners = ownersOnOtherSystems(flywheel)
  if (owners === undefined) return
  log.info("the project's store was not opened, because an owner on another system may have it open", { stateDirectory: flywheel.canonicalPath(), holders: owners.count, running: owners.refusal.running })
  throw owners.failure
}

function sharedLease(flywheel: ContainedDirectory, hold: SharedHold): SharedProjectStateLease {
  let released = false
  return {
    ifSoleOwner<T>(work: () => T): T | null {
      const gate = tryAcquireLockSyncIn(flywheel, GENERATION_GATE, HOLDS_ELSEWHERE)
      if (!gate) return null
      try {
        // This lease is one of the live holders.
        return liveSharedHoldersIn(flywheel, GENERATION_GATE) > 1 || ownersOnOtherSystems(flywheel) !== undefined ? null : work()
      } finally {
        releaseLockSyncIn(flywheel, gate)
      }
    },
    release(): void {
      if (released) return
      released = true
      releaseSharedHolderIn(flywheel, hold)
      flywheel.close()
    },
  }
}
