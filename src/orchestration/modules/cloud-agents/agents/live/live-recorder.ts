/** Tells the account service of the machines of one project, from the runtime that uses them. */

import { coalescedRuns } from "../../../../../infra/async/coalesced-runs.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import type { CloudPlace } from "../../aws/identity/identity-store.js"
import type { RefreshReason } from "../../image/refresh-rule.js"
import { midnightBefore, ranBetween, runsAt, type LiveMachine, type LiveProject, type LiveStore } from "./live-store.js"

const log = Log.create({ service: "cloud-agents" })

/** What a machine does now. `starting` and `working` run, and `resting` gets nothing from this computer. */
type MachineActivity = "starting" | "working" | "resting" | "ending"

export interface LiveRecorder {
  /** A machine was requested, or found again after a restart. */
  add(token: string, machine: Pick<LiveMachine, "agent" | "region"> & { readonly id?: string | undefined; readonly startedAt: number }, activity: MachineActivity): void
  change(token: string, change: { readonly id?: string; readonly memory?: NonNullable<LiveMachine["memory"]>; readonly activity?: MachineActivity; readonly detail?: string | undefined }): void
  /** Last report, including one from before a restart when the machine can no longer answer. */
  memory(token: string): LiveMachine["memory"]
  /** AWS confirmed the end of a machine, or never started it. */
  ended(token: string): void
  /** AWS refuses the identity, or accepts it again. */
  refused(place: CloudPlace, message: string): void
  accepted(place: CloudPlace): void
  /** The place whose identity AWS refuses, as the last runtime left it too. */
  readonly refusal: CloudPlace | undefined
  outdated(reasons: readonly RefreshReason[]): void
  /** The runtime leaves, so nothing reaches its machines until the next one comes. Settles once the file says so. */
  leave(): Promise<void>
}

export function createLiveRecorder({ store, projectRoot, now = Date.now }: { readonly store: LiveStore; readonly projectRoot: string; readonly now?: () => number }): LiveRecorder {
  const before = store.read().get(projectRoot)
  const machines = new Map<string, LiveMachine>()
  let { ended, refused, outdated } = before ?? { ended: { day: midnightBefore(now()), ranMs: {} }, refused: undefined, outdated: undefined }
  let written = before !== undefined

  const save = coalescedRuns(async () => {
    const project: LiveProject = { machines: Object.fromEntries(machines), ended: endedToday(), ...(refused ? { refused } : {}), ...(outdated ? { outdated } : {}) }
    written = true
    // The view is no authority, so a file that cannot be written stops no agent.
    await store.write(projectRoot, project).catch((error: unknown) => log.warn("the live view of cloud machines could not be written", { error: errorMessage(error) }))
  })
  const changed = (): void => { void save() }

  function endedToday(): LiveProject["ended"] {
    const day = midnightBefore(now())
    if (ended.day !== day) ended = { day, ranMs: {} }
    return ended
  }

  const settle = (machine: LiveMachine): void => {
    const { region } = machine
    const { day, ranMs } = endedToday()
    ended = { day, ranMs: { ...ranMs, [region]: (ranMs[region] ?? 0) + ranBetween(runsAt(machine, now()), day, now()) } }
  }

  const acting = (machine: LiveMachine, activity: MachineActivity): LiveMachine => {
    const { restsSince, ...rest } = machine
    if (activity === "resting") return { ...rest, phase: "working", restsSince: restsSince ?? now() }
    const runs = runsAt(machine, now())
    return { ...rest, phase: activity, runs: runs.at(-1)?.to === undefined || activity === "ending" ? runs : [...runs, { from: now() }] }
  }

  return {
    add(token, { agent, region, id, startedAt }, activity) {
      // What an earlier runtime told of the machine holds the times that it did not run.
      const { runs, restsSince, memory } = machines.get(token) ?? before?.machines[token] ?? { runs: [{ from: startedAt }] }
      machines.set(token, acting({ ...(id === undefined ? {} : { id }), agent, region, phase: "working", runs, ...(memory === undefined ? {} : { memory }), ...(restsSince === undefined ? {} : { restsSince }) }, activity))
      changed()
    },
    change(token, { id, activity, memory, ...told }) {
      const known = machines.get(token)
      if (!known) return
      const { detail, ...machine } = activity === undefined ? known : acting(known, activity)
      const next = "detail" in told ? told.detail : detail
      machines.set(token, { ...machine, ...(memory === undefined ? {} : { memory }), ...(id === undefined ? {} : { id }), ...(next === undefined ? {} : { detail: next }) })
      changed()
    },
    memory: (token) => (machines.get(token) ?? before?.machines[token])?.memory,
    ended(token) {
      const machine = machines.get(token)
      if (!machine) return
      settle(machine)
      machines.delete(token)
      changed()
    },
    refused(place, message) {
      if (refused?.message === message) return
      refused = { ...place, message }
      changed()
    },
    accepted({ account, region }) {
      if (refused?.account !== account || refused.region !== region) return
      refused = undefined
      changed()
    },
    get refusal() { return refused },
    outdated(reasons) {
      outdated = { reasons: [...reasons], at: now() }
      changed()
    },
    async leave() {
      if (!written && machines.size === 0) return
      for (const [token, machine] of machines) if (machine.phase !== "ending") machines.set(token, acting(machine, "resting"))
      await save()
    },
  }
}
