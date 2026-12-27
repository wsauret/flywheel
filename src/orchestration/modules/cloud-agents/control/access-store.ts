import { createHash } from "node:crypto"
import { Option, Schema } from "effect"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { lockedJsonStorePath, mutateLockedJsonStore, readLockedJsonStore, type LockedJsonStoreOptions } from "../../../../infra/providers/auth/store/locked-json-store.js"
import { AccessAssessmentSchema, type AccessAssessment } from "../../../../protocol/modules/cloud-agents/access.js"
import { sameDestination } from "../config.js"

const Entry = Schema.Struct({
  version: Schema.Literal(1), projectRoot: Schema.NonEmptyString,
  account: Schema.NonEmptyString, region: Schema.NonEmptyString, assessment: AccessAssessmentSchema,
})
type Destination = Pick<typeof Entry.Type, "account" | "region">
const decode = Schema.decodeUnknownOption(Entry, { onExcessProperty: "error" })
const fileOf = (root: string) => `${createHash("sha256").update(root).digest("hex")}.json`

/** The account service is the sole writer. Each machine reads only its own project's current assessment. */
export interface AccessStore {
  /** Another destination has no assessment. Unreadable metadata throws. */
  read(projectRoot: string, destination: Destination): AccessAssessment | undefined
  /** Replace the assessment, rejecting invalid metadata without publishing it. */
  assess(projectRoot: string, destination: Destination, assessment: AccessAssessment): Promise<void>
  /** Forget every project of a removed account. */
  remove(account: string): Promise<void>
}

export function createAccessStore(userDataRoot: string, lane: ServeLane): AccessStore {
  const folder = ["cloud-agents", `access-${lane}`]
  function options(file: string): LockedJsonStoreOptions<{ entry?: typeof Entry.Type }> {
    return {
      location: { baseDir: userDataRoot, relativePath: [...folder, file].join("/") },
      empty: () => ({}),
      decode(value) {
        const entry = decode(value)
        if (Option.isNone(entry) || fileOf(entry.value.projectRoot) !== file) throw new Error("Invalid project access metadata.")
        return { entry: entry.value }
      },
      encode: ({ entry }) => {
        if (!entry) throw new Error("Missing project access assessment.")
        return entry
      },
    }
  }
  function read(file: string) {
    const store = options(file)
    const state = readLockedJsonStore(store)
    if (state.tag === "malformed") throw new Error(`This release of Flywheel cannot read ${lockedJsonStorePath(store.location)}.`)
    return state.tag === "valid" ? state.value.entry : undefined
  }
  return {
    read(root, destination) {
      const entry = read(fileOf(root))
      return entry && sameDestination(destination, entry) ? entry.assessment : undefined
    },
    async assess(root, { account, region }, assessment) {
      const entry = decode({ version: 1, projectRoot: root, account, region, assessment })
      if (Option.isNone(entry)) throw new Error("Invalid credential assessment.")
      await mutateLockedJsonStore(options(fileOf(root)), state => { state.entry = entry.value })
    },
    async remove(account) {
      const directory = openExistingContainedDirectory(userDataRoot, folder, { noFollowBase: true })
      if (!directory) return
      try {
        for (const name of directory.entryNames()) {
          if (/^[a-f0-9]{64}\.json$/.test(name) && read(name)?.account === account) directory.removeFile(name)
        }
      } finally { directory.close() }
    },
  }
}
