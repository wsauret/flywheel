import { createMemo, createResource, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import type { AttachedRuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import { createReadRetry, type ReadTimers } from "../../../../protocol/client/runtime/background-reads.js"
import { hold, IDLE, keepEqual, READING, shownOf, type Held, type Reading } from "../../../../protocol/runtime/reading.js"
import { failedReading } from "../../../../protocol/client/runtime/connection-failures.js"
import { createHeldView, type HeldViewOptions } from "../../../../protocol/client/runtime/held-view.js"

/** One scope to read. A new `key` names another scope. A new `revision` reads the same scope again, as for a changed
 *  period or catalog. `read` is undefined while the scope waits for another reading, so the surface keeps what it shows. */
interface Wanted<Value> {
  readonly key: string
  readonly revision?: string | number | undefined
  readonly read: (() => Promise<Value>) | undefined
}

export interface HeldReading<Value> {
  readonly held: Accessor<Held<Value>>
  /** Reads the wanted scope again, as after a write or for Retry. A one-shot read resolves when the answer or the
   *  failure shows. */
  refresh(): Promise<void>
}

/** Reads what `wanted` names, and holds the last value as `hold` says. Undefined means that nothing is chosen, which
 *  clears the value. Only the newest read answers. A new lane reads again, because a one-shot read hears no patch. A
 *  read that the runtime left silent is read again with backoff, because its lane may live on. A failure of the read's
 *  own waits for Retry. Reads that share `client.query` share one failure notice. The result is derived in one step, so no computation sees a new scope with the old value as
 *  current. */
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
      return { key: asked.key, read: asked.read, retry }
    },
    // oxlint-disable-next-line solid/reactivity -- boundary: the resource tracks its source, and the shown value only keeps the reference of an equal answer.
    async ({ key, read, retry }): Promise<{ readonly key: string; readonly reading: Reading<Value> }> => {
      const attempt = ++newest
      // This read takes the place of one that waits.
      retry.expedite()
      try {
        const value = await read()
        if (attempt === newest) retry.succeeded()
        return { key, reading: { kind: "ready", value: keepEqual(shownOf(untrack(held)), value) } }
      } catch (cause) {
        const reading = failedReading(cause)
        if (attempt === newest && reading.kind === "delayed") retry.failed(cause)
        return { key, reading }
      }
    },
  )
  const held: Accessor<Held<Value>> = createMemo<Held<Value>>((previous) => {
    const asked = source()
    const last = answer.latest
    return hold(previous, asked?.key, asked?.read === undefined || answer.loading || last?.key !== asked.key ? READING : last.reading)
  }, IDLE)
  onCleanup(client.onLane(() => { if (!untrack(() => answer.loading)) void refetch() }))
  return { held, refresh: async () => { await refetch() } }
}

/** Follows the one cursor that `source` names, and holds the last view as `hold` says. `options` is undefined while
 *  nothing follows the cursor, as for a closed surface: the view stays, and it is marked as being read again. */
export function createLiveReading<View>(source: () => { readonly key: string; readonly options: Omit<HeldViewOptions<View>, "changed" | "onReading"> | undefined } | undefined): HeldReading<View> {
  const live = createMemo(() => {
    const asked = source()
    if (asked === undefined) return undefined
    const [reading, setReading] = createSignal<Reading<View>>(READING)
    const view = asked.options && createHeldView({ ...asked.options, onReading: setReading })
    if (view !== undefined) onCleanup(view.dispose)
    return { key: asked.key, reading, refresh: view?.refresh }
  })
  const held = createMemo<Held<View>>((previous) => hold(previous, live()?.key, live()?.reading() ?? READING), IDLE)
  return {
    held,
    refresh: async () => { await untrack(live)?.refresh?.() },
  }
}