import { createRoot, createSelector, createSignal } from "solid-js"

/** The one owner of what is in flight, for every view of a workspace. An
 *  action that acts on something is recorded under its `actionKey` from the
 *  call until its result arrives. */
export interface ActionLedger {
  has(key: string): boolean
  /** The first call under a key starts the work; a call while it runs gets
   *  the same promise. In a queue, only the newest entry is joined, and new
   *  work starts after every running entry of the queue. */
  join<T>(key: string, start: () => Promise<T>, queue?: string): Promise<T>
  /** Records work that has begun, in place of the entry that `key` holds. */
  track<T>(key: string, begun: Promise<T>, queue?: string): Promise<T>
  /** Whether an action under `key`, or any action of the queue `key`, is
   *  running. Reactive, and a reader wakes only when its own answer changes. */
  working(key: string): boolean
  /** Calls `listener` each time an action ends, before the control that started
   *  it hears of the end or stops to read working. The page paints what the
   *  action changed there, so no control closes on the value before it. */
  onSettled(listener: () => void): () => void
  /** Ends the reactive root that the working readers subscribe through, after
   *  which no reader wakes again. */
  dispose(): void
}

export function createActionLedger(): ActionLedger {
  /** The running actions, in the order they started. An entry in a queue runs
   *  after the entries of that queue before it. */
  interface Running { readonly queue: string | undefined; readonly work: Promise<unknown> }
  const ledger = new Map<string, Running>()
  const [running, setRunning] = createSignal<ReadonlySet<string>>(new Set())
  const settledListeners = new Set<() => void>()
  const publish = () => setRunning(new Set([...ledger].flatMap(([key, { queue }]) => (queue === undefined ? [key] : [key, queue]))))
  // Per key, so a start or an end wakes only the readers whose answer changed.
  const [working, dispose] = createRoot((disposeRoot) => [createSelector(running, (key: string, keys: ReadonlySet<string>) => keys.has(key)), disposeRoot] as const)

  function track<T>(key: string, begun: Promise<T>, queue?: string): Promise<T> {
    const work: Promise<T> = begun.finally(() => {
      if (ledger.get(key)?.work === work) ledger.delete(key)
      for (const listener of settledListeners) listener()
      publish()
    })
    // Deleted first so a replaced key moves to the end of the start order.
    ledger.delete(key)
    ledger.set(key, { queue, work })
    publish()
    return work
  }

  return {
    has: (key) => ledger.has(key),
    join<T>(key: string, start: () => Promise<T>, queue?: string): Promise<T> {
      const ahead = queue === undefined ? [] : [...ledger.values()].filter((entry) => entry.queue === queue)
      const joined = ledger.get(key)
      if (joined !== undefined && (queue === undefined || ahead.at(-1) === joined)) {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- one key always names one action, whose call started this work with this result type
        return joined.work as Promise<T>
      }
      return track(key, ahead.length === 0 ? start() : Promise.allSettled(ahead.map((entry) => entry.work)).then(start), queue)
    },
    track,
    working,
    onSettled(listener) {
      settledListeners.add(listener)
      return () => { settledListeners.delete(listener) }
    },
    dispose,
  }
}
