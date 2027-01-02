import { createEffect, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js"
import { createStore, produce, unwrap } from "solid-js/store"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import {
  backgroundIndexState,
  createBackgroundIndexReadings,
  type BackgroundIndexState,
  type HeldBackgroundIndex,
} from "../../../protocol/client/work/background-index.js"

export interface BackgroundIndexView {
  /** Follows the background index of a session that a child viewer shows,
   *  in addition to the open tabs and the foreground session, which are
   *  always followed, until the returned call: the viewer's close. */
  follow(sessionId: string): () => void
  /** The held index of a followed session. */
  state(sessionId: string): BackgroundIndexState
  /** Starts following once the shell's first frame and runtime readiness
   *  passed, so the first read of an index never competes with startup. */
  start(): void
  /** Read this session again while keeping its rows visible. */
  refresh(sessionId: string): void
}

interface HeldIndexes {
  [sessionId: string]: HeldBackgroundIndex
}

/** The terminal's follower of the `background` domain: the foreground
 *  session, the session of each open tab, and each session that an open child
 *  viewer shows. Row patches keep the tabs behind current, so a tab switch
 *  reads nothing. Opening or closing the agents list reads and discards
 *  nothing; a session that is none of these any more stops being followed, and
 *  the runtime lets its index go once no client follows it. */
export function createBackgroundIndexFollower(deps: {
  readonly client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane">
  /** The bulkheaded client that the tabs behind read through, so their reads
   *  never take every call slot from the session in front, at the start or on
   *  a new lane. */
  readonly hydration: Pick<AttachedRuntimeClient, "query">
  readonly foregroundId: Accessor<string | undefined>
  /** The sessions of the open tabs. The foreground can be missing, as after its tab closed. */
  readonly tabIds: Accessor<readonly string[]>
}): BackgroundIndexView {
  const [held, setHeld] = createStore<HeldIndexes>({})
  const [started, setStarted] = createSignal(false)
  // The open child viewers of each session, as a count: two viewers can show one session.
  const viewed = new Map<string, number>()
  const shown = (sessionId: string): boolean => sessionId === untrack(deps.foregroundId) || viewed.has(sessionId)
  const followed = (sessionId: string): boolean => shown(sessionId) || untrack(deps.tabIds).includes(sessionId)
  const family = createBackgroundIndexReadings({
    client: {
      dispatch: deps.client.dispatch,
      subscribe: deps.client.subscribe,
      onLane: deps.client.onLane,
      query: (query) => (query.type === "sessionBackgroundWork" && shown(query.sessionId) ? deps.client : deps.hydration).query(query),
    },
    admits: followed,
    views: {
      get: (sessionId) => untrack(() => unwrap(held)[sessionId]),
      set: (sessionId, view) => setHeld(produce((state) => { state[sessionId] = view })),
      delete: (sessionId) => setHeld(produce((state) => { Reflect.deleteProperty(state, sessionId) })),
      keys: () => Object.keys(untrack(() => unwrap(held))),
    },
  })
  onCleanup(family.dispose)

  function sync(): void {
    for (const sessionId of family.sessionIds()) if (!followed(sessionId)) family.retire(sessionId)
    if (!untrack(started)) return
    family.ensure([untrack(deps.foregroundId), ...viewed.keys(), ...untrack(deps.tabIds)].filter((sessionId) => sessionId !== undefined))
  }
  createEffect(on([deps.foregroundId, deps.tabIds, started], sync))

  return {
    follow(sessionId) {
      viewed.set(sessionId, (viewed.get(sessionId) ?? 0) + 1)
      sync()
      return () => {
        const rest = (viewed.get(sessionId) ?? 1) - 1
        if (rest > 0) viewed.set(sessionId, rest)
        else viewed.delete(sessionId)
        sync()
      }
    },
    state: (sessionId) => backgroundIndexState(held[sessionId]),
    start: () => setStarted(true),
    refresh: (sessionId) => family.refresh([sessionId]),
  }
}
