/** The values of the messages that move an agent's files between the two computers (ARCH-TOOLS-096). */

import { Schema } from "effect"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const CommitSchema = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/))
/** Paths in the agent's work tree, relative to it. */
const PathsSchema = Schema.Array(Schema.NonEmptyString)
const Path = Schema.NonEmptyString

/** The file of an image build that holds the `StartFiles` of the project. */
export const START_FILE = "start.json"

/** What a machine needs, beside Git objects, to become a captured directory. */
export const StartFilesSchema = Schema.Struct({
  /** The captured files. Its parent holds the project's index, and the parent of that is the project's HEAD. */
  commit: CommitSchema,
  format: Schema.Literals(["sha1", "sha256"]),
  branch: Schema.optionalKey(Schema.NonEmptyString),
  /** The commits at which a shallow history ends, as Git's own file lists them. */
  shallow: Schema.String,
  lineEndings: Schema.Struct({ "core.autocrlf": Schema.optionalKey(Schema.String), "core.eol": Schema.optionalKey(Schema.String) }),
  ignoreRules: Schema.Struct({ excludes: Schema.String, pathspecs: Schema.Array(Schema.String) }),
  /** The path of the agent's work tree on the machine. */
  workTree: Path,
  /** Whether the setup script runs, because what it installs can differ from what the machine has. */
  runsSetup: Schema.Boolean,
})
export type StartFiles = typeof StartFilesSchema.Type

/** How many changed files a capture names. */
export const MAX_CHANGED = 200

export const WORK_REQUESTS = [
  /** Brings the machine to a captured directory. Its bytes are the Git objects that the machine lacks, unless they are at
   *  an address. Every other request waits until this one ended. */
  Schema.Struct({ kind: Schema.Literal("start"), files: StartFilesSchema, objects: Schema.optionalKey(Schema.Struct({ address: Schema.String, sha256: Schema.String })) }),
  /** The agent's files as they are now. `base`: the state that the machine last received, or a later capture that landed.
   *  `since`: the capture that the project's computer holds. `conflicts`: the files of the last conflict. */
  Schema.Struct({ kind: Schema.Literal("capture"), base: CommitSchema, since: CommitSchema, conflicts: PathsSchema }),
  /** Merges newer files of the project into the agent's. Its bytes are the objects of `project` that `base` lacks. */
  Schema.Struct({ kind: Schema.Literal("merge"), base: CommitSchema, project: CommitSchema }),
  /** The repository work that no landing brings back. */
  Schema.Struct({ kind: Schema.Literal("leftovers") }),
  /** The files that commands and tools of the machine wrote below the scratch folders of the sessions since a time of the
   *  machine's clock, and all files of the `pending` entries, which stayed there the last time. */
  Schema.Struct({ kind: Schema.Literal("scratch"), sessions: Path, sinceMs: Schema.Finite, pending: Schema.Array(Path), maxBytes: Count }),
] as const

/** Files that keep the work from landing until the agent acts. */
const BlockedFields = {
  /** Files whose changes were too large to send. The capture has their base versions instead. */
  omitted: Schema.optionalKey(PathsSchema),
  /** Files of the last conflict that the agent did not resolve. */
  unresolved: PathsSchema,
  /** Files that the tool host cannot read. */
  unread: PathsSchema,
}

/** One piece of repository work. `detail`: a short fact about it, for the agent. */
const LeftoverSchema = Schema.Struct({
  kind: Schema.Literals(["worktree", "branch", "tag", "commit", "stash", "repository"]),
  name: Schema.String.check(Schema.isMaxLength(4_096)),
  detail: Schema.String.check(Schema.isMaxLength(1_000)),
})
export type Leftover = typeof LeftoverSchema.Type

export const WORK_ANSWERS = {
  /** `setupFailure`: the end of the output of a setup script that failed. The files are in place all the same. */
  start: Schema.Struct({ setupFailure: Schema.optionalKey(Schema.String) }),
  capture: Schema.Union([
    /** The bytes of the answer are the objects of `commit` that `base` lacks. `changed`: the files that differ from `base`,
     *  at most `MAX_CHANGED` of them, which a person reads when the work does not land. */
    Schema.Struct({ kind: Schema.Literal("captured"), commit: CommitSchema, changed: PathsSchema, ...BlockedFields }),
    /** The files are those of `since`. */
    Schema.Struct({ kind: Schema.Literal("unchanged"), ...BlockedFields }),
    /** The machine's files were last merged with another state, so a landing against `base` would undo newer changes. */
    Schema.Struct({ kind: Schema.Literal("other-base") }),
  ]),
  /** `conflicts`: the files that the agent must resolve. */
  merge: Schema.Struct({ conflicts: PathsSchema }),
  leftovers: Schema.Struct({ items: Schema.Array(LeftoverSchema).check(Schema.isMaxLength(1_000)) }),
  /** The bytes of the answer are the contents of `files`, one after the other. `left`: entries of a scratch folder that
   *  stay, because they hold a Git repository or do not fit in `maxBytes` with the others. */
  scratch: Schema.Struct({
    atMs: Schema.Finite,
    files: Schema.Array(Schema.Struct({ path: Path, size: Count, executable: Schema.Boolean })),
    left: Schema.Array(Schema.Struct({ path: Path, bytes: Count, reason: Schema.Literals(["size", "repository"]) })),
  }),
} as const
