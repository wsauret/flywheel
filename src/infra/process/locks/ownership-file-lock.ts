/** Cross-process ownership lock over one entry of one directory, for a caller
 *  that can wait and for one that must not yield.
 *
 *  `lock-steps.ts` owns the protocol: the record, its publication, the reclaim,
 *  and the release. This file owns the waiting. An awaited acquisition and its
 *  awaited release run each step where the process hosts them
 *  (`publication-host.ts`), which is a Worker in the account process and the
 *  executor. A window that must not yield runs every step on the calling
 *  thread. A blocking acquisition (`acquireLockSyncIn`) holds the event loop
 *  that receives a Worker's answers, so an awaited acquisition never takes a
 *  lock that such a window of the same process can wait for. */

import { basename, dirname } from "node:path";
import { type Attempt, attemptLock, holderCount, ownRecord, pathLockDirectory, releaseLockSyncIn, type Blocked, type LockDirectory, type LockHold, type Reclaim, type TryLockOptions } from "./lock-steps.js";
import { attemptLockHosted, hostedLockPath, releaseLockHosted, sweepSharedHoldersHosted } from "./publication-host.js";

const MAX_RETRIES = 8;
const BASE_DELAY_MS = 25;

export interface LockOwnership {
  readonly path: string;
  readonly owner: string;
}

/** An acquisition that cannot take the lock and names why: a holder that stays
 *  alive or unanswered through the whole ladder, an entry that names no
 *  holder this build can read, or a foreign object at the name.
 *  `clearsItself` says whether the cause ends with no person's action: a
 *  holder ends its hold, where only a person removes an entry that names no
 *  holder. Any other error from an acquisition is a failure of the directory
 *  itself. */
export class LockRefusal extends Error {
  constructor(message: string, readonly clearsItself: boolean) {
    super(message);
    this.name = "LockRefusal";
  }
}

/** One attempt's answer: the lock it took and the holder it reclaimed on the
 *  way, if any, or why it did not take the lock. */
export type TriedLock =
  | (LockOwnership & { readonly kind: "acquired"; readonly reclaimed: Reclaim | undefined })
  | { readonly kind: "blocked"; readonly reason: string };

// baseDelayMs is a test seam: failure-path tests walk the full retry ladder
// and would otherwise sleep ~2s at the production backoff.
export async function acquireLock(lockPath: string, baseDelayMs: number = BASE_DELAY_MS): Promise<LockOwnership> {
  const hold = await acquireLockIn(pathLockDirectory(dirname(lockPath)), basename(lockPath), baseDelayMs);
  return { path: lockPath, owner: hold.owner };
}

/** Acquire the lock at `lockPath` as `acquireLock` does, but retry a lock that
 *  stays blocked until `waitMs` passed instead of only through the retry
 *  ladder: for a holder whose hold is bounded but can outlast the ladder, such
 *  as an engine launch. The retries keep the ladder's longest backoff. Throws
 *  `LockRefusal` once `waitMs` passed with the lock still blocked, and at once
 *  for a foreign object at the name. */
export async function acquireLockWaiting(lockPath: string, waitMs: number, baseDelayMs: number = BASE_DELAY_MS): Promise<LockOwnership> {
  const name = basename(lockPath);
  const hold = await acquireHosted(pathLockDirectory(dirname(lockPath)), name, baseDelayMs, Date.now() + waitMs);
  return { path: lockPath, owner: hold.owner };
}

/** Acquire one lock inside a directory the caller holds. A held lock is retried
 *  with backoff, and a lock whose holder is proven gone is reclaimed. */
export function acquireLockIn(
  directory: LockDirectory,
  name: string,
  baseDelayMs: number = BASE_DELAY_MS,
): Promise<LockHold> {
  return acquireHosted(directory, name, baseDelayMs);
}

/** Wait without blocking for ownership, then run synchronous work and release
 *  before yielding. The attempt that takes the lock, the work, and the release
 *  run as one step on the calling thread. Throws acquisition and callback
 *  failures to the caller. `use` must not return asynchronous work: a
 *  synchronous sibling would block the event loop needed to finish that work
 *  and release the lock. With `waitMs`, a lock that stays held is retried for
 *  that long instead of only through the ladder, for a holder whose work can
 *  outlast the ladder. */
export function withLockIn<T>(
  directory: LockDirectory,
  name: string,
  use: () => T,
  baseDelayMs: number = BASE_DELAY_MS,
  { waitMs, ...options }: TryLockOptions & { readonly waitMs?: number } = {},
): Promise<T> {
  const record = ownRecord();
  return climbLadder(name, baseDelayMs, () => {
    const result = attemptLock(directory, name, record, options);
    if (result.kind !== "acquired") return result;
    try {
      return { kind: "acquired", value: use() };
    } finally {
      releaseLockSyncIn(directory, { name, owner: record.owner });
    }
  }, waitMs === undefined ? {} : { retryUntil: Date.now() + waitMs });
}

/** What one attempt of a ladder gave: what the caller waited for, or why it is not there yet. */
type LadderResult<T> = { readonly kind: "acquired"; readonly value: T } | Blocked;

/** One attempt of a ladder. An attempt on the calling thread answers at once,
 *  so that its caller's backoff begins with it. Behind a promise, the backoffs
 *  of all callers of one turn would begin together after the last attempt, and
 *  all but one of them would then find the lock held again. */
type LadderAttempt<T> = () => LadderResult<T> | Promise<LadderResult<T>>;

/** An acquisition whose attempts run where the process hosts its awaited lock
 *  steps. Each of them publishes the same record. */
function acquireHosted(directory: LockDirectory, name: string, baseDelayMs: number, retryUntil?: number): Promise<LockHold> {
  const record = ownRecord();
  const held = (result: Attempt): LadderResult<LockHold> => result.kind === "acquired" ? { kind: "acquired", value: { name, owner: record.owner } } : result;
  const linePath = hostedLockPath(directory, name);
  const attempt = linePath === undefined
    ? () => held(attemptLock(directory, name, record))
    : () => attemptLockHosted(directory, name, record).then(held);
  return climbLadder(name, baseDelayMs, attempt, { retryUntil, linePath });
}

/** One acquisition that waits for a lock. */
interface Waiter {
  /** The backoffs since it began to wait, or since the lock last changed hands in this process. */
  retries: number;
  woken: PromiseWithResolvers<void>;
}

/** The acquisitions of this process that wait for one lock through the Worker,
 *  oldest first, by the lock's path. A hold and its waiters take turns with the
 *  Worker, so many short holds in this process would spend the ladder of a
 *  waiter. Only the first in the line attempts the lock. Each acquisition and
 *  each release in this process restarts the ladder of every waiter, and a
 *  release wakes the first. The line sees no holder outside it, so a waiter
 *  whose ladder ends makes its last attempt itself, whatever its place. A
 *  refusal therefore always rests on a holder that the waiter just observed. */
const lines = new Map<string, Waiter[]>();

/** Attempts the lock `name` until it is taken, a foreign object blocks it, or
 *  the retries end: at the end of the ladder, or once `retryUntil` (epoch ms)
 *  passed when the caller gives one. `linePath` names the line that the
 *  acquisition waits in. Without one it waits alone. */
async function climbLadder<T>(name: string, baseDelayMs: number, attemptOnce: LadderAttempt<T>, { retryUntil, linePath }: { readonly retryUntil?: number; readonly linePath?: string } = {}): Promise<T> {
  const line = (linePath === undefined ? undefined : lines.get(linePath)) ?? [];
  if (linePath !== undefined) lines.set(linePath, line);
  const waiter: Waiter = { retries: 0, woken: Promise.withResolvers() };
  line.push(waiter);
  const retriesEnded = () => retryUntil === undefined ? waiter.retries === MAX_RETRIES : Date.now() >= retryUntil;
  let acquired = false;
  try {
    for (let attempts = 0; ;) {
      if (line[0] === waiter || retriesEnded()) {
        attempts++;
        const attempt = attemptOnce();
        const result = attempt instanceof Promise ? await attempt : attempt;
        if (result.kind === "acquired") {
          acquired = true;
          return result.value;
        }
        if (result.kind === "foreign" || retriesEnded()) throw refusal(name, result, attempts);
      }
      await wokenWithin(waiter, backoffMs(baseDelayMs, waiter.retries++));
    }
  } finally {
    const wasFirst = line[0] === waiter;
    line.splice(line.indexOf(waiter), 1);
    if (linePath !== undefined && line.length === 0) lines.delete(linePath);
    if (acquired) restartLadders(line);
    else if (wasFirst) line[0]?.woken.resolve();
  }
}

/** Waits at most `ms` for the waiter to be woken. A wake during the waiter's
 *  attempt ends its next wait at once. */
async function wokenWithin(waiter: Waiter, ms: number): Promise<void> {
  const timer = setTimeout(waiter.woken.resolve, ms);
  await waiter.woken.promise;
  clearTimeout(timer);
  waiter.woken = Promise.withResolvers();
}

function restartLadders(line: readonly Waiter[]): void {
  for (const waiter of line) waiter.retries = 0;
}

/** Acquire `gateName` exclusively once no shared holder remains. While the gate
 *  is held, no new holder can register, so the holders only leave. A holder
 *  that stays through the whole retry ladder refuses the acquisition the same
 *  way a held lock does, and the gate is released. */
export async function acquireDrainedGateIn(
  directory: LockDirectory,
  gateName: string,
  baseDelayMs: number = BASE_DELAY_MS,
): Promise<LockHold> {
  const hold = await acquireLockIn(directory, gateName, baseDelayMs);
  try {
    for (let attempt = 0; ; attempt++) {
      const holders = await sweepSharedHoldersHosted(directory, gateName);
      const remaining = holderCount(holders);
      if (remaining === 0) return hold;
      if (attempt === MAX_RETRIES) {
        const pids = [...holders.pids, ...(holders.otherNamespacePids ?? []).map((pid) => `${pid} in another container or pid namespace`)];
        throw new LockRefusal(`Failed to acquire lock '${gateName}' after ${MAX_RETRIES + 1} attempts: ${remaining} shared holders remain (pids ${pids.join(", ") || "unreadable"})`, true);
      }
      await Bun.sleep(backoffMs(baseDelayMs, attempt));
    }
  } catch (error) {
    await releaseLockIn(directory, hold);
    throw error;
  }
}

// baseDelayMs is the same test seam as on acquireLock.
export function acquireLockSync(lockPath: string, baseDelayMs: number = BASE_DELAY_MS): LockOwnership {
  const hold = acquireLockSyncIn(pathLockDirectory(dirname(lockPath)), basename(lockPath), baseDelayMs);
  return { path: lockPath, owner: hold.owner };
}

/** Acquire one lock inside a directory the caller holds, without yielding. Same
 *  ladder as `acquireLockIn`, for a caller whose whole window is synchronous. */
export function acquireLockSyncIn(
  directory: LockDirectory,
  name: string,
  baseDelayMs: number = BASE_DELAY_MS,
  options: TryLockOptions = {},
): LockHold {
  const record = ownRecord();
  for (let attempt = 0; ; attempt++) {
    const result = attemptLock(directory, name, record, options);
    if (result.kind === "acquired") return { name, owner: record.owner };
    if (result.kind === "foreign" || attempt === MAX_RETRIES) throw refusal(name, result);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoffMs(baseDelayMs, attempt));
  }
}

/** One synchronous attempt inside a directory the caller holds. A held lock is
 * reported as unavailable without waiting, so recovery never stalls its loop. */
export function tryAcquireLockSyncIn(directory: LockDirectory, name: string, options: TryLockOptions = {}): LockHold | undefined {
  const record = ownRecord();
  return attemptLock(directory, name, record, options).kind === "acquired" ? { name, owner: record.owner } : undefined;
}

// One attempt, no sleeping: for a caller that must not block and reads a held
// lock as "another owner is already doing this work".
export function tryAcquireLockSync(lockPath: string, options: TryLockOptions = {}): TriedLock {
  const record = ownRecord();
  const result = attemptLock(pathLockDirectory(dirname(lockPath)), basename(lockPath), record, options);
  return result.kind === "acquired" ? { kind: "acquired", path: lockPath, owner: record.owner, reclaimed: result.reclaimed } : { kind: "blocked", reason: result.reason };
}

/** Release a lock that `acquireLock` or `acquireLockWaiting` took. The release
 *  is durable when the promise resolves. */
export function releaseLock(ownership: LockOwnership): Promise<void> {
  return releaseLockIn(...holdAt(ownership));
}

/** Release a lock without yielding, for a caller that took it without yielding. */
export function releaseLockSync(ownership: LockOwnership): void {
  releaseLockSyncIn(...holdAt(ownership));
}

/** Release a lock that `acquireLockIn` or `acquireDrainedGateIn` took, inside
 *  the directory it was acquired in. The caller keeps that directory open until
 *  the promise resolves, and the release is durable then. */
export async function releaseLockIn(directory: LockDirectory, hold: LockHold): Promise<void> {
  try {
    await releaseLockHosted(directory, hold);
  } finally {
    const linePath = hostedLockPath(directory, hold.name);
    const line = (linePath === undefined ? undefined : lines.get(linePath)) ?? [];
    restartLadders(line);
    line[0]?.woken.resolve();
  }
}

function holdAt({ path, owner }: LockOwnership): [LockDirectory, LockHold] {
  return [pathLockDirectory(dirname(path)), { name: basename(path), owner }];
}

function refusal(name: string, blocked: Blocked, attempts: number = MAX_RETRIES + 1): LockRefusal {
  if (blocked.kind === "foreign") return new LockRefusal(blocked.reason, false);
  return new LockRefusal(`Failed to acquire lock '${name}' after ${attempts} attempts: ${blocked.reason}`, blocked.kind === "held");
}

function backoffMs(baseDelayMs: number, attempt: number): number {
  return baseDelayMs * 2 ** Math.min(attempt, 4);
}
