import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { acquireLockSyncIn, liveSharedHoldersIn, LockRefusal, registerSharedHolderIn, releaseLockIn, releaseSharedHolderIn, tryAcquireLockSyncIn, type LockHold, type SharedHold } from "../../infra/process/locks/ownership-file-lock.js"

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
 *  Takes ownership of `flywheel`: the directory stays open for as long as any
 *  lease derived from this window is held, and is closed when the last one is
 *  released, or immediately when the gate cannot be acquired. */
export function acquireProjectStateGeneration(flywheel: ContainedDirectory): ProjectStateGeneration {
  let gate: LockHold
  try {
    gate = acquireLockSyncIn(flywheel, GENERATION_GATE)
  } catch (err) {
    flywheel.close()
    if (!(err instanceof LockRefusal && err.clearsItself)) throw err
    // The lock's own message names the pid, which a person needs when the holder hangs.
    throw new LockRefusal(`Another Flywheel process is opening this project or maintaining its store. Wait until it finishes, then try again. (${err.message})`, true)
  }
  let handedOver = false
  return {
    otherOwnersLive: liveSharedHoldersIn(flywheel, GENERATION_GATE) > 0,
    downgrade(): SharedProjectStateLease {
      // Registered before the gate is released, so a start that acquires the
      // gate next already observes this process as an owner.
      const hold = registerSharedHolderIn(flywheel, GENERATION_GATE)
      handedOver = true
      releaseLockIn(flywheel, gate)
      return sharedLease(flywheel, hold)
    },
    release(): void {
      if (handedOver) return
      releaseLockIn(flywheel, gate)
      flywheel.close()
    },
  }
}

function sharedLease(flywheel: ContainedDirectory, hold: SharedHold): SharedProjectStateLease {
  let released = false
  return {
    ifSoleOwner<T>(work: () => T): T | null {
      const gate = tryAcquireLockSyncIn(flywheel, GENERATION_GATE)
      if (!gate) return null
      try {
        // This lease is one of the live holders.
        return liveSharedHoldersIn(flywheel, GENERATION_GATE) > 1 ? null : work()
      } finally {
        releaseLockIn(flywheel, gate)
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
