/** What the runtimes of all projects tell the account service of their machines: one file for each lane, with one entry
 *  for each project (ARCH-RUNTIME-008). The executor of a project alone writes its entry. The account service, which
 *  outlives it, only reads. The file is a view: the holds in the project's store decide what becomes of a machine. */

import { Schema } from "effect"
import { MachineMemorySchema } from "../../../../../protocol/modules/cloud-agents.js"
import type { ServeLane } from "../../../../../infra/platform/cli-subprocess.js"
import { mutateLockedJsonStore, readLockedJsonStore, type LockedJsonStoreOptions } from "../../../../../infra/providers/auth/store/locked-json-store.js"
import { RefreshReasonSchema } from "../../image/refresh-rule.js"
import { IDLE } from "../machine-limits.js"

const RunSchema = Schema.Struct({ from: Schema.Number, to: Schema.optionalKey(Schema.Number) })
const LiveMachineSchema = Schema.Struct({
  /** AWS's name of the machine, once it answered. */
  id: Schema.optionalKey(Schema.String),
  agent: Schema.String,
  memory: Schema.optionalKey(MachineMemorySchema),
  region: Schema.String,
  phase: Schema.Literals(["starting", "working", "ending"]),
  /** What the agent waits for. */
  detail: Schema.optionalKey(Schema.String),
  /** The times that it ran. The last one has no end while it runs. */
  runs: Schema.Array(RunSchema),
  /** Since when nothing reaches the machine, so that AWS suspends it and later ends it. */
  restsSince: Schema.optionalKey(Schema.Number),
})
export type LiveMachine = typeof LiveMachineSchema.Type

// Earlier runtimes also reported the age and the size of the source changes.
const RecordedReason = Schema.Union([RefreshReasonSchema, Schema.Literals(["age", "bytes", "commits"])])

const ProjectSchema = Schema.Struct({
  /** Keyed by the token of the request. */
  machines: Schema.Record(Schema.String, LiveMachineSchema),
  /** How long the machines that ended ran since the midnight that starts `day`, by region. */
  ended: Schema.Struct({ day: Schema.Number, ranMs: Schema.Record(Schema.String, Schema.Number) }),
  /** AWS refuses the cloud identity of this place. */
  refused: Schema.optionalKey(Schema.Struct({ account: Schema.String, region: Schema.String, message: Schema.String })),
  /** Why the project's image does not fit any more, and when a launch found it. */
  outdated: Schema.optionalKey(Schema.Struct({ reasons: Schema.Array(RecordedReason), at: Schema.Number })),
})
export type LiveProject = typeof ProjectSchema.Type

const StoreSchema = Schema.Struct({ version: Schema.Literal(1), projects: Schema.Record(Schema.String, ProjectSchema) })
const decodeStore = Schema.decodeUnknownSync(StoreSchema)

/** Directly in the account's data root, which is the one directory that the account service watches. */
export const liveFile = (lane: ServeLane): string => `cloud-agents-live-${lane}.json`

export interface LiveStore {
  /** Empty for a file that this release cannot read, because the executors write it again. */
  read(): ReadonlyMap<string, LiveProject>
  write(projectRoot: string, project: LiveProject): Promise<void>
}

export function createLiveStore(userDataRoot: string, lane: ServeLane): LiveStore {
  const options: LockedJsonStoreOptions<Map<string, LiveProject>> = {
    location: { baseDir: userDataRoot, relativePath: liveFile(lane) },
    empty: () => new Map(),
    decode: (value) => {
      try { return new Map(Object.entries(decodeStore(value).projects)) } catch { return new Map() }
    },
    encode: (projects) => ({ version: 1, projects: Object.fromEntries(projects) }),
  }
  return {
    read: () => {
      const state = readLockedJsonStore(options)
      return state.tag === "valid" ? state.value : new Map()
    },
    write: async (projectRoot, project) => { await mutateLockedJsonStore(options, (projects) => { projects.set(projectRoot, project) }) },
  }
}

/** When AWS suspends a machine that nothing reaches since `restsSince` (PI-CLOUD-016). */
export const suspendsAt = (restsSince: number): number => restsSince + IDLE.suspendAfterSeconds * 1_000

/** The runs of a machine at `now`, whose last one ended when AWS suspended it. */
export function runsAt({ runs, restsSince }: Pick<LiveMachine, "runs" | "restsSince">, now: number): LiveMachine["runs"] {
  if (restsSince === undefined || now < suspendsAt(restsSince)) return runs
  return runs.map((run) => run.to === undefined ? { ...run, to: suspendsAt(restsSince) } : run)
}

/** The midnight before `at` on the person's clock. */
export function midnightBefore(at: number): number {
  const day = new Date(at)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

/** How long the runs lasted between `from` and `now`. */
export const ranBetween = (runs: LiveMachine["runs"], from: number, now: number): number =>
  runs.reduce((sum, run) => sum + Math.max(0, Math.min(run.to ?? now, now) - Math.max(run.from, from)), 0)
