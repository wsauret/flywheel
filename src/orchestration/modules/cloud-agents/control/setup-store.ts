import { Schema } from "effect"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { ProblemSchema } from "../../../../protocol/modules/cloud-agents.js"
import { lockedJsonStorePath, mutateLockedJsonStore, readLockedJsonStore, type LockedJsonStoreOptions } from "../../../../infra/providers/auth/store/locked-json-store.js"

const SetupSchema = Schema.Struct({
  /** The AWS account and region that the person confirmed. */
  account: Schema.String,
  region: Schema.String,
  /** The untracked environment files that the person let go there. No other one goes with this setup. */
  environmentFiles: Schema.Array(Schema.String),
  /** The AWS CLI profile that sets up the account. Absent once the account is ready. */
  profile: Schema.optionalKey(Schema.String),
  /** The person confirmed a global default in the account setup. Consumed with the profile. */
  automatic: Schema.optionalKey(Schema.Literal(true)),
  /** This setup started on project open and requires the same active default until it ends. */
  inherited: Schema.optionalKey(Schema.Literal(true)),
  // Compatibility: last written by v0.1.7.
  // Older entries have no guidance check. They resume as ordinary confirmed setups.
  /** A passive assessment's revision. Null means inspection failed before any model request. */
  guidance: Schema.optionalKey(Schema.NullOr(Schema.String)),
  startedAt: Schema.Number,
  /** How many builds it started, counted before each one starts, so that no restart gives it more. */
  builds: Schema.Number,
  /** The name of the last counted build in the image store, which tells how that build ended. */
  attempt: Schema.optionalKey(Schema.String),
  /** Why it stopped. Absent while it runs, also after an exit of Flywheel, from which it goes on. */
  failure: Schema.optionalKey(Schema.Struct({
    at: Schema.Number,
    problem: ProblemSchema,
    /** Whether the log of the last image build shows the cause. */
    hasLog: Schema.Boolean,
  })),
})
export type StoredSetup = typeof SetupSchema.Type

const StoreSchema = Schema.Struct({ version: Schema.Literal(1), projects: Schema.Record(Schema.String, SetupSchema) })
const decodeStore = Schema.decodeUnknownSync(StoreSchema)

/** The unattended setups of one lane, by the project's `address.name` (ARCH-RUNTIME-107). A setup that made its image has no
 *  entry. The account service alone writes it. It holds no credential and no log. */
export interface SetupStore {
  /** Throws for a file that this release cannot read. */
  read(): ReadonlyMap<string, StoredSetup>
  /** Undefined forgets the setup of the project. */
  write(addressName: string, setup: StoredSetup | undefined): Promise<void>
}

export function createSetupStore(userDataRoot: string, lane: ServeLane): SetupStore {
  const options: LockedJsonStoreOptions<Map<string, StoredSetup>> = {
    location: { baseDir: userDataRoot, relativePath: `cloud-agents/setup-${lane}.json` },
    empty: () => new Map(),
    decode: (value) => new Map(Object.entries(decodeStore(value).projects)),
    encode: (projects) => ({ version: 1, projects: Object.fromEntries(projects) }),
  }
  return {
    read() {
      const state = readLockedJsonStore(options)
      if (state.tag === "malformed") throw new Error(`This release of Flywheel cannot read ${lockedJsonStorePath(options.location)}.`)
      return state.tag === "valid" ? state.value : new Map()
    },
    async write(addressName, setup) {
      await mutateLockedJsonStore(options, (projects) => {
        if (setup === undefined) projects.delete(addressName)
        else projects.set(addressName, setup)
      })
    },
  }
}
