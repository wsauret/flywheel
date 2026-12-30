import type { AttachedRuntimeClient } from "../../runtime/app-service-types.js"
import type { CloudAgentsView } from "../cloud-agents.js"
import { actOnCloudAgents, chooseInCloudAgents, type CloudAgentsAct, type CloudAgentsChoice, cloudAgentsAnswered, cloudAgentsConnected, type CloudAgentsRead, cloudAgentsRead, cloudAgentsReadDelayed, type CloudAgentsReading, cloudAgentsStart, type CloudAgentsSurfaceState, cloudAgentsWorkChanged, foldCloudAgentsReading, setupRuns } from "./surface.js"

/** The client's retry of one reader, which reads again with backoff. */
interface ReadRetry {
  expedite(): void
  succeeded(): void
  failed(cause: unknown): void
  dispose(): void
}

/** What one opening of the surface needs from its client. The shared client core gives `createReadRetry` and
 *  `explainedByConnection`: it uses the modules, so a module cannot import it. */
export interface CloudAgentsSurfaceHost {
  /** What the person typed after the command that opened the surface. */
  readonly argument?: string | undefined
  /** The live view that the client draws, or undefined before the first one. */
  readonly view: () => CloudAgentsView | undefined
  readonly client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "onLane">
  readonly createReadRetry: (connection: CloudAgentsSurfaceHost["client"], label: string, again: () => void) => ReadRetry
  /** Whether the connection took a call down, so that its own notice says why. */
  readonly explainedByConnection: (cause: unknown) => boolean
  /** Shows a new state. */
  readonly show: (state: CloudAgentsSurfaceState) => void
  readonly copy: (text: string, subject: string) => void
  /** Why a call did not reach an answer, in the client's own words. */
  readonly failure: (cause: unknown) => string
}

export interface CloudAgentsSurfaceDriver {
  /** The view changed, or this is the first one. */
  viewChanged(): void
  /** The person chose the item `id`. An item whose act waits does nothing. */
  act(id: string, act: CloudAgentsAct | undefined): void
  choose(choice: CloudAgentsChoice, value: string): void
  close(): void
}

/** Drives one opening of the surface the same way on every client: it watches the machines, reads what the shown page
 *  needs, and carries out what the person chooses. The client draws the state. */
export function driveCloudAgentsSurface(host: CloudAgentsSurfaceHost): CloudAgentsSurfaceDriver {
  let state = cloudAgentsStart(host.argument, host.view())
  let open = true
  /** The read that runs. An answer to any other is dropped, such as one from before the work changed. */
  let running: { readonly key: string } | undefined
  let before: CloudAgentsView | undefined

  function set(next: CloudAgentsSurfaceState): void {
    state = next
    host.show(state)
    read()
  }

  function read(): void {
    const view = host.view()
    const next = open && view !== undefined ? cloudAgentsRead(view, state) : undefined
    const key = next && JSON.stringify(next)
    if (key === running?.key) return
    const own = key === undefined ? undefined : { key }
    running = own
    if (next === undefined) return
    retry.expedite()
    const settle = (fold: (view: CloudAgentsView) => CloudAgentsSurfaceState): void => {
      const now = host.view()
      if (running !== own || now === undefined) return
      running = undefined
      set(fold(now))
    }
    ask(next).then(
      (answer) => { settle((now) => { retry.succeeded(); return foldCloudAgentsReading(now, state, next, answer) }) },
      (cause: unknown) => {
        settle((now) => {
          if (!host.explainedByConnection(cause)) return foldCloudAgentsReading(now, state, next, { kind: "problem", problem: { message: host.failure(cause) } })
          retry.failed(cause)
          return cloudAgentsReadDelayed(state, next)
        })
      },
    )
  }

  /** Reads again what the connection took down. The read that runs can be on the lane that ended, so it starts again. */
  function readAgain(): void {
    if (before === undefined || !open) return
    running = undefined
    set(cloudAgentsConnected(state))
  }
  // A lane that lives on through a silence opens no next one, so such a read is tried again with backoff.
  const retry = host.createReadRetry(host.client, "cloud agents", readAgain)

  async function ask(next: CloudAgentsRead): Promise<CloudAgentsReading> {
    return next.type === "cloud_agents.build_log" ? { kind: "log", ...await host.client.query(next) } : await host.client.dispatch(next)
  }

  // The view is shared, but a watch ends with its connection. State it on each lane even if another client kept the rows.
  function watch(show: boolean): void {
    void host.client.dispatch({ type: "cloud_agents.watch", open: show }).catch(() => {})
  }
  const stopLanes = host.client.onLane(() => { watch(true); readAgain() })

  return {
    viewChanged() {
      const view = host.view()
      if (!open || view === undefined) return
      const last = before
      before = view
      if (last === undefined) {
        set(cloudAgentsStart(host.argument, view))
        return
      }
      const workEnded = view.work === null && (last.work !== null || last.ended?.at !== view.ended?.at)
      // A build or another client can have changed what the page read.
      const built = last.image?.failure?.at !== view.image?.failure?.at
      // A setup writes the script that the page counts as missing.
      const setupChanged = setupRuns(last) !== setupRuns(view)
      if (!workEnded && !built && !setupChanged) return read()
      running = undefined
      set(cloudAgentsWorkChanged(view, state, { workEnded, setupStarted: setupChanged && setupRuns(view) }))
    },
    act(id, act) {
      if (act === undefined) return
      switch (act.type) {
        case "copy": host.copy(act.text, act.subject); return
        case "send": {
          if (state.pending !== undefined) return
          const answer = (refusal: string | undefined): void => { if (open) set(cloudAgentsAnswered(state, refusal)) }
          set({ ...state, pending: id })
          host.client.dispatch(act.mutation).then(
            (result) => { answer("ok" in result && !result.ok ? result.error : undefined) },
            (cause: unknown) => { answer(host.failure(cause)) },
          )
          return
        }
        default: set(actOnCloudAgents(state, act))
      }
    },
    choose(choice, value) { set(chooseInCloudAgents(state, choice, value)) },
    close() {
      open = false
      running = undefined
      retry.dispose()
      stopLanes()
      watch(false)
    },
  }
}
