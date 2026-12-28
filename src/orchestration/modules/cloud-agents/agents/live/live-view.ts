/** The machines of this computer as the account service shows them, over all projects of its lane. */

import type { ServeLane } from "../../../../../infra/platform/cli-subprocess.js"
import type { CloudAgentsMachine } from "../../../../../protocol/modules/cloud-agents.js"
import type { AccountModuleServiceOptions } from "../../../../app-service/account/projects/account-module-services.js"
import type { CloudPlace } from "../../aws/identity/identity-store.js"
import type { LiveMachines } from "../../control/ports.js"
import { IDLE, LONGEST_LIFE_MS } from "../machine-limits.js"
import { createLiveStore, liveFile, midnightBefore, ranBetween, runsAt, suspendsAt, type LiveMachine, type LiveProject } from "./live-store.js"

/** One write of the file gives several events. */
const SETTLE_MS = 50

export interface LiveView extends LiveMachines, Disposable {
  /** Why AWS refuses the identity of a place, as a runtime of any project found it. */
  refusal(place: CloudPlace): string | undefined
  /** When a launch of each project last found its image outdated, and why. */
  outdated(): ReadonlyMap<string, NonNullable<LiveProject["outdated"]>>
}

/** When AWS ends a machine by its age. */
const overAt = ({ runs }: LiveMachine, now: number): number => (runs[0]?.from ?? now) + LONGEST_LIFE_MS

/** What AWS did with a machine that nothing reaches: it suspends the machine and then ends it (PI-CLOUD-016). `next`: when
 *  that changes. Undefined for a machine that is gone. */
function standing(machine: LiveMachine, now: number): { readonly state: CloudAgentsMachine["state"]; readonly runs: LiveMachine["runs"]; readonly next: number } | undefined {
  const { runs, restsSince, phase } = machine
  const over = overAt(machine, now)
  if (now >= over) return undefined
  if (restsSince === undefined) return { state: phase === "working" ? "running" : phase, runs, next: over }
  const suspends = suspendsAt(restsSince)
  const ends = Math.min(over, suspends + IDLE.endAfterSeconds * 1_000)
  if (now >= ends) return undefined
  return now < suspends ? { state: "running", runs, next: suspends } : { state: "suspended", runs: runsAt(machine, now), next: ends }
}

export function createLiveView({ userDataRoot, lane, onAccountFile, now = Date.now }: Pick<AccountModuleServiceOptions<never>, "userDataRoot" | "onAccountFile"> & { readonly lane: ServeLane; readonly now?: () => number }): LiveView {
  const store = createLiveStore(userDataRoot, lane)
  const listeners = new Set<() => void>()
  let projects = store.read()
  let settling: ReturnType<typeof setTimeout> | undefined
  let nextChange: ReturnType<typeof setTimeout> | undefined

  const live = () => [...projects].flatMap(([addressName, { machines }]) => Object.entries(machines).flatMap(([token, machine]) => {
    const at = standing(machine, now())
    return at ? [{ addressName, token, machine, ...at }] : []
  }))

  /** AWS suspends and ends a machine without a word to anybody here. */
  function awaitNext(): void {
    clearTimeout(nextChange)
    const resting = live().filter(({ machine }) => machine.restsSince !== undefined).map(({ next }) => next)
    if (resting.length === 0) return
    nextChange = setTimeout(changed, Math.max(0, Math.min(...resting) - now()))
    nextChange.unref()
  }
  function changed(): void {
    awaitNext()
    for (const listener of listeners) listener()
  }

  const stopFollowing = onAccountFile(liveFile(lane), () => {
    clearTimeout(settling)
    settling = setTimeout(() => {
      projects = store.read()
      changed()
    }, SETTLE_MS)
    settling.unref()
  })
  awaitNext()

  return {
    of: (addressName) => live().filter((found) => found.addressName === addressName).map(({ token, machine: { id = token, agent, detail, memory }, state, runs }) => {
      const last = runs.at(-1)
      const runsSince = last?.to === undefined ? last?.from : undefined
      return { id, agent, state, ...(memory === undefined ? {} : { memory }), ranMs: ranBetween(runs.filter(({ to }) => to !== undefined), 0, now()), ...(detail === undefined ? {} : { detail }), ...(runsSince === undefined ? {} : { runsSince }) }
    }),
    today() {
      const at = now()
      const midnight = midnightBefore(at)
      const regions = new Map<string, { ranMs: number; running: number }>()
      const add = (region: string, ranMs: number, running: number): void => {
        // A region that adds nothing needs no price.
        if (ranMs === 0 && running === 0) return
        const sum = regions.get(region) ?? { ranMs: 0, running: 0 }
        regions.set(region, { ranMs: sum.ranMs + ranMs, running: sum.running + running })
      }
      for (const { ended, machines } of projects.values()) {
        if (ended.day === midnight) for (const [region, ranMs] of Object.entries(ended.ranMs)) add(region, ranMs, 0)
        // Also a machine that AWS ended already: its time moves to `ended` only when a runtime learns of the end.
        for (const machine of Object.values(machines)) {
          const stands = standing(machine, at)
          add(machine.region, ranBetween(runsAt(machine, at), midnight, Math.min(at, overAt(machine, at))), stands && stands.runs.at(-1)?.to === undefined ? 1 : 0)
        }
      }
      return [...regions].map(([region, sum]) => ({ region, ...sum }))
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refusal: ({ account, region }) => [...projects.values()].find(({ refused }) => refused?.account === account && refused.region === region)?.refused?.message,
    outdated: () => new Map([...projects].flatMap(([addressName, { outdated }]) => outdated ? [[addressName, outdated]] : [])),
    [Symbol.dispose]() {
      clearTimeout(settling)
      clearTimeout(nextChange)
      stopFollowing()
    },
  }
}
