import { Schema } from "effect"

import { PROJECT_STAY_REASONS } from "../../infra/projects/project-stay.js"
import { KnownProjectStateSchema, WaitingChatsSchema } from "./account-feed.js"
import { type AccountLineReader, createAccountLineReader } from "./account-lines.js"

/** Where a project's data is, and why it stays in the project's folder. */
const ProjectDataSchema = Schema.Struct({
  /** The folder that holds the data. */
  directory: Schema.String,
  /** The data is in the Flywheel folder. */
  moved: Schema.Boolean,
  /** The project's own folder holds its store, so the project cannot get
   *  another folder (the refusal `data-in-folder`). */
  keepsFolder: Schema.optionalKey(Schema.Literal(true)),
  /** Why data is not in the Flywheel folder. `tracked-store` shows on every
   *  account, also for data in the Flywheel folder, because the store that the
   *  repository tracks stays in the project's folder. `another-disk` and
   *  `account-home` show where new projects start in the Flywheel folder. The
   *  others are of a move, which only an account that chose the Flywheel folder
   *  makes: `next-open` has no obstacle that is known, so the data moves when
   *  the project opens next. */
  stays: Schema.optionalKey(Schema.Struct({
    reason: Schema.Literals([...PROJECT_STAY_REASONS, "another-disk", "tracked-store", "account-home", "next-open"]),
    file: Schema.optionalKey(Schema.String),
    /** For `another-disk`: the settings and the prompt history are in the Flywheel folder. */
    settingsMoved: Schema.optionalKey(Schema.Literal(true)),
  })),
})
export type ProjectDataStays = NonNullable<typeof ProjectDataSchema.Type["stays"]>

const AccountProjectSchema = Schema.Struct({
  /** The name of the project's entry, as the account feed names it. */
  id: Schema.String,
  label: Schema.String,
  /** Where the project's folder is, or was last when it is gone. */
  root: Schema.String,
  folderGone: Schema.Boolean,
  /** The person removed the project from the other lists, or no client opened it. */
  unlisted: Schema.Boolean,
  /** When a client last opened the project, or else when its store changed
   *  last, in epoch milliseconds. Absent for a project without either. */
  lastUsedAt: Schema.optionalKey(Schema.Number),
  state: KnownProjectStateSchema,
  /** The account home as a project, whose data is among the account's own. It cannot be deleted. */
  accountHome: Schema.optionalKey(Schema.Literal(true)),
  /** Absent when the project's folder cannot be read. */
  data: Schema.optionalKey(ProjectDataSchema),
  waiting: Schema.optionalKey(WaitingChatsSchema),
  /** What was read of the data since the view opened: absent until both
   *  numbers were read. A number that cannot be read is absent in it, and so is
   *  the size of the account home, which is not one of a project. */
  measured: Schema.optionalKey(Schema.Struct({
    chats: Schema.optionalKey(Schema.Number),
    bytes: Schema.optionalKey(Schema.Number),
  })),
})
/** One row of the Projects view: every project that has an entry. */
export type AccountProjectRow = typeof AccountProjectSchema.Type

/** One line of a `projects` attach. Each states the whole value of its row, so
 *  a later line of a project replaces the earlier one. `ready` says that this
 *  connection has named every project; their numbers follow. */
const AccountProjectLineSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), project: AccountProjectSchema }),
  Schema.Struct({ kind: Schema.Literal("project.removed"), project: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("ready") }),
])
export type AccountProjectLine = typeof AccountProjectLineSchema.Type

const LINE_KINDS: ReadonlySet<unknown> = new Set(AccountProjectLineSchema.members.map((member) => member.fields.kind.literal))
/** Two paths of 4,096 bytes, each escaped to six, and the other texts. */
const LINE_MAX_BYTES = 64 * 1024

export function encodeAccountProjectLine(line: AccountProjectLine): string {
  return `${JSON.stringify({ flywheel: "account.projects", ...line })}\n`
}

export const createAccountProjectLineReader = (): AccountLineReader<AccountProjectLine> =>
  createAccountLineReader({ stream: "account.projects", name: "Projects view", kinds: LINE_KINDS, schema: AccountProjectLineSchema, maxBytes: LINE_MAX_BYTES })
