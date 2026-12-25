/** Where a process runs the awaited steps of its file locks and the publication of
 *  its edited files (ARCH-RUNTIME-096).
 *
 *  Each function runs its step on the calling thread, before it returns, until
 *  `hostPublicationOnWorker` gives the process a Worker. The account process and
 *  the executor do that once they serve, so that a file system that stands still
 *  never holds their event loop. The host is one value of the process, as its
 *  open directories are, because every owner of a lock or an edit shares it. */

import { join } from "node:path"
import { DebugLog } from "../../diagnostics/debug-log.js"
import { errorMessage } from "../../diagnostics/error-message.js"
import { Log } from "../../diagnostics/log.js"
import { embeddedEntrySpecifier, runsThroughBun } from "../../platform/cli-subprocess.js"
import type { ContainedDirectory, LentDirectory } from "../../platform/files/descriptor-directory/descriptor-directory-contract.js"
import { publishEdit, type EditPublicationRequest } from "../../platform/files/descriptor-directory/edit-publication.js"
import { withContainedDirectory } from "../../platform/files/descriptor-directory.js"
import { createBoundedWorkerSpawner } from "../workers/bounded-worker-spawner.js"
import { hostedOnWorker, type HostedMethods } from "../workers/worker-methods.js"
import { attemptLock, releaseEntryLock, releaseLockSyncIn, sweepSharedHolders, type Attempt, type LockDirectory, type LockHold, type RecordFields, type SharedHolders } from "./lock-steps.js"
import { answeredValue, receivedEditPublication, type HostedEditPublicationResult, type ServedPublication, type StepAnswer } from "./publication-steps.js"

const log = Log.create({ service: "publication-host" })

let worker: HostedMethods<ServedPublication> | undefined

/** The process's publication Worker, which its owner closes. */
export interface PublicationWorker {
  /** Runs every later step on the calling thread again, and ends the Worker
   *  after the steps that it was already given. Never rejects. */
  close(): Promise<void>
}

/** Runs the steps on one Worker from now on, and starts it, so that the first
 *  lock of a turn does not wait for its start (ARCH-RUNTIME-087). A Worker that
 *  ends fails the steps that it holds, and the next step starts another within
 *  the role's budget. No step then runs on the calling thread instead.
 *
 *  On Windows every step stays on the calling thread: a read during a
 *  replacement fails the replacement there, and a directory handle is not lent
 *  to another thread. */
export function hostPublicationOnWorker(platform: NodeJS.Platform = process.platform): PublicationWorker {
  if (platform === "win32") return { close: async () => {} }
  const own = hostedOnWorker<ServedPublication>({
    name: "file-publication",
    specifier: runsThroughBun(process.execPath)
      ? new URL("publication-worker.ts", import.meta.url).href
      : embeddedEntrySpecifier(import.meta.dir, "publication-worker.js"),
    init: undefined,
    spawn: createBoundedWorkerSpawner("file-publication"),
  })
  worker = own
  // Nothing awaits the start. A step that the failed Worker already holds
  // rejects with the same cause, and a later one starts another Worker.
  own.call("ready").catch((error: unknown) => log.warn("the publication Worker did not start", { error: errorMessage(error) }))
  return {
    close() {
      if (worker === own) worker = undefined
      return own.close()
    },
  }
}

/** The path of a lock whose steps run on the Worker, or undefined when they run on the calling thread. */
export function hostedLockPath(directory: LockDirectory, name: string): string | undefined {
  const parent = worker && (directory.directoryPath ?? directory.lend?.()?.path)
  return parent === undefined ? undefined : join(parent, name)
}

/** One attempt at a lock, as `attemptLock`. */
export function attemptLockHosted(directory: LockDirectory, name: string, record: RecordFields): Promise<Attempt> {
  return runStep(directory, (steps, lent) => steps.call("attemptLock", lent, name, record).then(received), () => attemptLock(directory, name, record))
}

/** The release of a lock, as `releaseLockSyncIn`. It is durable when the promise resolves.
 *  A lock that this thread took before the process hosted a Worker has its kernel lock here. */
export function releaseLockHosted(directory: LockDirectory, hold: LockHold): Promise<void> {
  return runStep(directory, (steps, lent) => steps.call("releaseLock", lent, hold).then(received).finally(() => { releaseEntryLock(hold.owner) }), () => releaseLockSyncIn(directory, hold))
}

/** The shared holders that remain, as `sweepSharedHolders`. */
export function sweepSharedHoldersHosted(directory: LockDirectory, gateName: string): Promise<SharedHolders> {
  return runStep(directory, (steps, lent) => steps.call("sweepSharedHolders", lent, gateName).then(received), () => sweepSharedHolders(directory, gateName))
}

/** The publication and the read back of one edited file, as `publishEdit`. The
 *  caller keeps `directory` open until the promise settles. An abort of
 *  `signal` withdraws a change that still waits for the Worker, and a change
 *  that began runs to its end. Rejects when the Worker ends before it answers,
 *  which proves nothing about the target. */
export function publishEditHosted(directory: ContainedDirectory, request: EditPublicationRequest, signal?: AbortSignal): Promise<HostedEditPublicationResult> {
  return runStep<HostedEditPublicationResult>(directory, async (steps, lent) => {
    using abort = sharedAbort(signal)
    return receivedEditPublication(received(await steps.call("publishEdit", lent, request, abort.flag)))
  }, () => publishEdit(directory, request))
}

/** Runs one step on the Worker, with `directory` lent to it until it answers.
 *  Runs it `here`, before this function returns, when the process hosts no
 *  Worker or the directory cannot be lent. A directory that is only a path is
 *  held open for the step, so the step works in the directory that the path
 *  names now and syncs it. */
async function runStep<T>(
  directory: Pick<LockDirectory, "lend" | "directoryPath">,
  onWorker: (steps: HostedMethods<ServedPublication>, lent: LentDirectory) => Promise<T>,
  here: () => T,
): Promise<T> {
  if (worker && directory.directoryPath !== undefined) return withContainedDirectory(directory.directoryPath, [], {}, (held) => runStep(held, onWorker, here))
  const lent = worker && directory.lend?.()
  return worker && lent ? onWorker(worker, lent) : here()
}

/** Whether `signal` aborted, as shared memory: a request that waits for the
 *  Worker cannot be taken back, so its step reads `flag` when it begins. */
function sharedAbort(signal: AbortSignal | undefined): Disposable & { readonly flag: Int32Array } {
  const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const raise = (): void => { Atomics.store(flag, 0, 1) }
  if (signal?.aborted) raise()
  signal?.addEventListener("abort", raise)
  return { flag, [Symbol.dispose]: () => signal?.removeEventListener("abort", raise) }
}

/** Writes the records of a step to this thread's log, and answers its value or throws its error. */
function received<T>(answer: StepAnswer<T>): T {
  const sessionId = Log.currentSessionId()
  for (const record of answer.records) DebugLog.record(sessionId === undefined ? record : { sessionId, ...record })
  return answeredValue(answer)
}
