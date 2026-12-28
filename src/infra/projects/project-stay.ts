/** Why the last open of a project left its data where it was, as the project's
 *  record keeps it (ARCH-DIRECTORIES-040). The Projects view and the Sessions
 *  list say it in words (`src/protocol/client/projects/project-data-copy.ts`). */

/** - `unproven-build`: the running build did not open a project here before.
 *  - `git-silent`: Git cannot say now which files it tracks there.
 *  - `open-elsewhere`: another process has the project or its store open.
 *  - `another-system`: a Flywheel on another system may have it open.
 *  - `file-held`: a program holds a file of it, which `file` names.
 *  - `no-links`: the file system refuses the step that a move begins with.
 *  - `settings-unreadable`: the account's `flywheel.toml` cannot be read, and the move brings the project's settings from it.
 *  - `command-runs`: a command that an earlier build handed over still writes there.
 *  - `earlier-chats-elsewhere`: another Flywheel folder has the earlier chats of the project.
 *  - `store-unreadable`: this release does not read the store. */
export const PROJECT_STAY_REASONS = [
  "unproven-build", "git-silent", "open-elsewhere", "another-system", "file-held",
  "no-links", "settings-unreadable", "command-runs", "earlier-chats-elsewhere", "store-unreadable",
] as const

export interface ProjectStay {
  readonly reason: (typeof PROJECT_STAY_REASONS)[number]
  /** The name of the held file, for `file-held`. */
  readonly file?: string
  /** The chats of a second store that did not join, for `another-system`. */
  readonly waiting?: WaitingChats
}

/** Chats in the project's folder that join once the Flywheel on another
 *  system that may have them open ended (PI-INTERACTION-258). */
export interface WaitingChats {
  /** How many there were at the last open. Absent when they could not be counted. */
  readonly count?: number
  /** When the newest such Flywheel opened them, in Unix milliseconds. */
  readonly since: number
  /** The kernel proves that Flywheel to run, so no person is asked whether it ended. */
  readonly running: boolean
  /** A person said that it ended, and the chats join once no agent works in the project. */
  readonly ended?: true
}

/** The stay that a record states, or undefined for a shape that this release does not know. */
export function decodeStay(value: unknown): ProjectStay | undefined {
  if (!isObject(value)) return undefined
  const { reason, file, waiting } = value
  const known = PROJECT_STAY_REASONS.find((candidate) => candidate === reason)
  if (known === undefined) return undefined
  const chats = decodeWaiting(waiting)
  return { reason: known, ...(typeof file === "string" ? { file } : {}), ...(chats === undefined ? {} : { waiting: chats }) }
}

function decodeWaiting(value: unknown): WaitingChats | undefined {
  if (!isObject(value) || typeof value.since !== "number" || typeof value.running !== "boolean") return undefined
  return { since: value.since, running: value.running, ...(typeof value.count === "number" ? { count: value.count } : {}), ...(value.ended === true ? { ended: true } : {}) }
}

function isObject(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
