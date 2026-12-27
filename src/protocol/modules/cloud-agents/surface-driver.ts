import type { AttachedRuntimeClient } from "../../runtime/app-service-types.js"
import type { CloudAgentsView } from "../cloud-agents.js"
import { actOnCloudAgents, chooseInCloudAgents, type CloudAgentsAct, type CloudAgentsChoice, cloudAgentsAnswered, type CloudAgentsRead, cloudAgentsRead, type CloudAgentsReading, cloudAgentsStart, type CloudAgentsSurfaceState, cloudAgentsWorkChanged, foldCloudAgentsReading, setupRuns } from "./surface.js"

/** What one opening of the surface needs from its client. */
export interface CloudAgentsSurfaceHost {
  /** What the person typed after the command that opened the surface. */
  readonly argument?: string | undefined
  /** The live view, or undefined before the first one. */
  readonly view: () => CloudAgentsView | undefined
  readonly client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "onLane">
  /** Shows a new state. */
  readonly show: (state: CloudAgentsSurfaceState) => void
  readonly copy: (text: string, subject: string) => void
  /** Why a call did not reach an answer, in the client's own words. */
  readonly failure: (cause: unknown) => string
}

export interface CloudAgentsSurfaceDriver {
  /** The view changed, or this is the first one. */
  viewChanged(): void
  /** The person chose the item `id`. */
  act(id: string, act: CloudAgentsAct): void
  choose(choice: CloudAgentsChoice, value: string): void
  close(): void
}

/** Drives one opening of the surface the same way on every client: it watches the machines, reads what the shown page
 *  needs, and carries out what the person chooses. The client draws the state. */
export function driveCloudAgentsSurface(host: CloudAgentsSurfaceHost): CloudAgentsSurfaceDriver {
  let state = cloudAgentsStart(host.argument, host.view())
  let open = true
  let reading: string | undefined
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
    if (key === reading) return
    reading = key
    if (next === undefined) return
    // An answer to a page or a choice that the person left is dropped.
    const settle = (answer: CloudAgentsReading): void => {
      const now = host.view()
      if (!open || reading !== key || now === undefined) return
      reading = undefined
      set(foldCloudAgentsReading(now, state, next, answer))
    }
    ask(next).then(settle, (cause: unknown) => { settle({ kind: "problem", problem: { message: host.failure(cause) } }) })
  }

  async function ask(next: CloudAgentsRead): Promise<CloudAgentsReading> {
    return next.type === "cloud_agents.build_log" ? { kind: "log", ...await host.client.query(next) } : await host.client.dispatch(next)
  }

  // The view is shared, but a watch ends with its connection. State it on each lane even if another client kept the rows.
  function watch(show: boolean): void {
    void host.client.dispatch({ type: "cloud_agents.watch", open: show }).catch(() => {})
  }
  const stopLanes = host.client.onLane(() => watch(true))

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
      if (workEnded || built || setupChanged) set(cloudAgentsWorkChanged(view, state, { workEnded, setupStarted: setupChanged && setupRuns(view) }))
      else read()
    },
    act(id, act) {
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
      stopLanes()
      watch(false)
    },
  }
}
