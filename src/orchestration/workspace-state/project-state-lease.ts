import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { openExistingContainedDirectory } from "../../infra/platform/files/descriptor-directory.js"
import { FLYWHEEL_DIR_NAME } from "../../infra/platform/files/directory-authorities.js"
import { errnoCode } from "../../infra/platform/files/system-error.js"
import { Log } from "../../infra/diagnostics/log.js"
import { releaseLockSyncIn, holdersOnOtherSystemsIn, liveSharedHoldersIn, registerSharedHolderIn, releaseSharedHolderIn, removeHoldersOnOtherSystemsIn, type LockHold, type TryLockOptions, type SharedHold } from "../../infra/process/locks/lock-steps.js"
import { acquireLockSyncIn, LockRefusal, tryAcquireLockSyncIn, withLockIn } from "../../infra/process/locks/ownership-file-lock.js"
import { startRefusalText } from "../../protocol/client/copy/start-failure-copy.js"
import { ServeStartupFailure, type ServeStartRefusal } from "../../protocol/runtime/serve-handshake.js"
import { refreshStoreFiles } from "./store-files.js"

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

/** Refuses, without a write or a record, while an owner on another system may
 *  have the project's store open, with the same failure as
 *  `acquireProjectStateGeneration`. A claim of the project asks this first, so
 *  that a refused one starts nothing and leaves nothing. The lease stays the
 *  one guard, because an owner can arrive after this answer. */
export function refuseOwnersOnOtherSystems(projectRoot: string): void {
  const flywheel = openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])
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
export function withStoreHeld<T>(projectRoot: string, read: () => Promise<T>): Promise<T>
export function withStoreHeld<T>(projectRoot: string, read: () => T): T
export function withStoreHeld<T>(projectRoot: string, read: () => T | Promise<T>): T | Promise<T> {
  const lease = holdStore(projectRoot)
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

/** What the file system answers for an entry in a directory this user cannot write. */
const UNWRITABLE: ReadonlySet<string | undefined> = new Set(["EACCES", "EPERM", "EROFS"])

function holdStore(projectRoot: string): ProjectStateLease | undefined {
  const flywheel = openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])
  if (flywheel === undefined) return undefined
  try {
    return acquireProjectStateGeneration(flywheel).downgrade()
  } catch (error) {
    if (!UNWRITABLE.has(errnoCode(error))) throw error
    refuseOwnersOnOtherSystems(projectRoot)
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
export async function endOwnersOnOtherSystems(projectRoot: string, since: number): Promise<void> {
  const flywheel = openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])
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

function ownersOnOtherSystems(flywheel: ContainedDirectory): { readonly count: number; readonly running: boolean; readonly failure: ServeStartupFailure } | undefined {
  const owners = holdersOnOtherSystemsIn(flywheel, GENERATION_GATE)
  if (owners === undefined) return undefined
  const refusal: ServeStartRefusal = { kind: "open-on-another-system", since: owners.since, running: owners.running }
  return { count: owners.count, running: owners.running, failure: new ServeStartupFailure(startRefusalText(refusal), refusal) }
}

function refuseOtherSystems(flywheel: ContainedDirectory): void {
  const owners = ownersOnOtherSystems(flywheel)
  if (owners === undefined) return
  log.info("the project's store was not opened, because an owner on another system may have it open", { stateDirectory: flywheel.canonicalPath(), holders: owners.count, running: owners.running })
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
        return liveSharedHoldersIn(flywheel, GENERATION_GATE) > 1 || holdersOnOtherSystemsIn(flywheel, GENERATION_GATE) !== undefined ? null : work()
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
