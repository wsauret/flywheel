import { createBoundedWorkerSpawner } from "../../src/infra/process/workers/bounded-worker-spawner.js"
import { hostedHere, hostedOnWorker, type HostedMethods } from "../../src/infra/process/workers/worker-methods.js"
import { createFoldCacheFile, type FoldCacheFile } from "../../src/infra/substrate/projection/projection-fold-file.js"
import type { openProjectionFoldCache, ProjectionFoldCache } from "../../src/infra/substrate/projection/projection-fold-cache.js"

export type FoldFileHost = NonNullable<Parameters<typeof openProjectionFoldCache>[3]>

/** Writes on a Worker that a test can end. `specifier` replaces its entry. */
export function endableWorkerHost(specifier = new URL("../../src/infra/substrate/projection/projection-fold-worker.ts", import.meta.url).href, busyTimeoutMs = 5_000) {
  const spawn = createBoundedWorkerSpawner("projection-fold-cache")
  let live: { readonly worker: Worker; readonly closed: Promise<void> } | undefined
  const host: FoldFileHost = (path, owner) => hostedOnWorker<FoldCacheFile>({
    name: "projection-fold-cache",
    specifier,
    init: { path, owner, busyTimeoutMs },
    spawn: (...args) => {
      const worker = spawn(...args)
      const closed = Promise.withResolvers<void>()
      worker.addEventListener("close", () => closed.resolve())
      live = { worker, closed: closed.promise }
      return worker
    },
  })
  return {
    host,
    /** Ends the newest Worker and waits until the cache has seen its end. */
    async end(): Promise<void> {
      if (!live) throw new Error("no Worker started")
      live.worker.terminate()
      await live.closed
    },
  }
}

/** Writes on this thread, one call after the other as a Worker runs them, and
 *  holds the first call of `held` until the test releases or refuses it.
 *  `calls` names each call in the order it was made. */
export function holdingHost(held: keyof FoldCacheFile) {
  const gate = Promise.withResolvers<void>()
  const calls: string[] = []
  let turn: Promise<unknown> = Promise.resolve()
  const host: FoldFileHost = (path, owner) => {
    const file = hostedHere(createFoldCacheFile({ path, owner, busyTimeoutMs: 0 }))
    const hosted: HostedMethods<FoldCacheFile> = {
      call(method, ...args) {
        const holds = method === held && !calls.includes(held)
        calls.push(method)
        const answer = turn.then(() => holds ? gate.promise : undefined).then(() => file.call(method, ...args))
        turn = answer.catch(() => {})
        return answer
      },
      close: () => turn.then(() => file.close()),
    }
    return hosted
  }
  return {
    host,
    calls,
    release: () => gate.resolve(),
    refuse: (reason: string) => gate.reject(new Error(reason)),
    /** Whether `work` ends while the call is held. Releases the call in either case. */
    async endsWhileHeld(work: Promise<unknown>): Promise<boolean> {
      let ended = false
      void work.then(() => { ended = true })
      for (let turn = 0; turn < 500 && !ended; turn += 1) await Bun.sleep(1)
      gate.resolve()
      return ended
    },
  }
}

/** `cache`, and a wait until every fold save that it was given has ended, written or not. */
export function trackedSaves(cache: ProjectionFoldCache) {
  const saving: Promise<boolean>[] = []
  const tracked: ProjectionFoldCache = {
    ...cache,
    slot(role, key, version) {
      const slot = cache.slot(role, key, version)
      return {
        ...slot,
        save(fold) {
          const save = slot.save(fold)
          saving.push(save)
          return save
        },
      }
    },
  }
  return { cache: tracked, async ended(): Promise<void> { await Promise.all(saving) } }
}
