import { createMemo, createResource, onCleanup, untrack, type Accessor } from "solid-js"
import type { AttachedRuntimeClient } from "../../../../src/protocol/runtime/app-service-types.js"
import { createReadRetry, type ReadTimers } from "../../../../src/protocol/client/runtime/background-reads.js"
import { hold, IDLE, keepEqual, READING, shownOf, type Held, type Reading } from "../../../../src/protocol/runtime/reading.js"
import { failedReading } from "../../../../src/protocol/client/runtime/connection-failures.js"

/** One scope to read. A new `key` names another scope. A new `revision` reads the same scope again, as for a changed
 *  period or catalog. `read` is undefined while the scope waits for another reading, so the surface keeps what it shows. */
interface Wanted<Value> {
  readonly key: string
  readonly revision?: string | number | undefined
  readonly read: (() => Promise<Value>) | undefined
}

export interface HeldReading<Value> {
  readonly held: Accessor<Held<Value>>
  /** Reads the wanted scope again, as after a write or for Retry. Resolves when the answer or the failure shows. */
  refresh(): Promise<void>
}

/** Reads what `wanted` names, and holds the last value as `hold` says. Undefined means that nothing is chosen, which
 *  clears the value. Only the newest read answers. A new lane reads again, because a one-shot read hears no patch. A
 *  read that the runtime left silent is read again with backoff, because its lane may live on. A failure of the read's
 *  own waits for Retry. The result is derived in one step, so no computation sees a new scope with the old value as
 *  current, or a new read with the old failure. */
export function createReading<Value>(client: Pick<AttachedRuntimeClient, "onLane"> & { readonly query: object }, wanted: () => Wanted<Value> | undefined, timers?: ReadTimers): HeldReading<Value> {
  const source = createMemo(wanted, undefined, {
    equals: (before, after) => before?.key === after?.key && before?.revision === after?.revision && (before?.read === undefined) === (after?.read === undefined),
  })
  let newest = 0
  const [answer, { refetch }] = createResource(
    () => {
      const asked = source()
      if (asked?.read === undefined) return undefined
      // Each scope and revision owns its backoff, so a change drops the wait, and a late failure starts none.
      const retry = createReadRetry(client, "one-shot reading", () => { void refetch() }, undefined, timers)
      onCleanup(retry.dispose)
      return { asked, read: asked.read, retry }
    },
    // oxlint-disable-next-line solid/reactivity -- boundary: the resource tracks its source, and the shown value only keeps the reference of an equal answer.
    async ({ asked, read, retry }): Promise<{ readonly asked: Wanted<Value>; readonly reading: Reading<Value> }> => {
      const attempt = ++newest
      // This read takes the place of one that waits.
      retry.expedite()
      try {
        const value = await read()
        if (attempt === newest) retry.succeeded()
        return { asked, reading: { kind: "ready", value: keepEqual(shownOf(untrack(held)), value) } }
      } catch (cause) {
        const reading = failedReading(cause)
        if (attempt === newest && reading.kind === "delayed") retry.failed(cause)
        return { asked, reading }
      }
    },
  )
  const held: Accessor<Held<Value>> = createMemo<Held<Value>>((previous) => {
    const asked = source()
    const last = answer.latest
    return hold(previous, asked?.key, asked?.read === undefined || answer.loading || last?.asked !== asked ? READING : last.reading)
  }, IDLE)
  onCleanup(client.onLane(() => { if (!untrack(() => answer.loading)) void refetch() }))
  return { held, refresh: async () => { await refetch() } }
}