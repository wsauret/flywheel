import { Option, Schema } from "effect"

import { isProjectColorSlot } from "../../infra/projects/project-color.js"
import { ProjectHolderSchema } from "./project-holder.js"

/** One act on the projects of this account, which a `project` attach carries.
 *  Every project is named by its id, except by `data-folder`.
 *  - `data-folder`: where the data of the project at the folder `root` is now,
 *    for a client that knows only the folder. Changes nothing.
 *  - `about`: what a terminal says about a project that it just opened:
 *    earlier chats that this Flywheel cannot reach, and for a project that is
 *    `empty`, which has no chat, the project that its folder looks like.
 *    Changes nothing.
 *  - `connect`: the folder of `project` is the folder of the earlier project
 *    `into`. `project` ends, and its chats join `into`.
 *  - `decline`: the folder of `project` is not that of `other`, so `about` never names `other` for it again.
 *  - `place`: gives `project` the folder `folder`. When a folder that holds
 *    chats is named without `joins`, nothing changes and the answer says so.
 *  - `join-waiting`: the Flywheel on another system that opened the second
 *    store of `project` until `since` has ended, so its chats join now, or
 *    after the agents that work in the project.
 *  - `color`: changes the preset in the account without opening the project.
 *  - `delete`: deletes all data of `project`. */
const AccountProjectRequestSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("data-folder"), root: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("about"), project: Schema.NonEmptyString, empty: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("connect"), project: Schema.NonEmptyString, into: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("decline"), project: Schema.NonEmptyString, other: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("place"), project: Schema.NonEmptyString, folder: Schema.NonEmptyString, joins: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ kind: Schema.Literal("join-waiting"), project: Schema.NonEmptyString, since: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("color"), project: Schema.NonEmptyString, slot: Schema.Number.check(Schema.makeFilter(isProjectColorSlot)) }),
  Schema.Struct({ kind: Schema.Literal("delete"), project: Schema.NonEmptyString }),
])
export type AccountProjectRequest = typeof AccountProjectRequestSchema.Type

/** Why an act was refused. It changed nothing then. Only a `join-waiting`
 *  keeps the person's word also then, so the next open tries the join again. */
const ProjectRefusalSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals([
      /** No project has that id any more. */
      "unknown",
      /** A window of this service has the project open. */
      "open-here",
      /** An agent or a command works in the project. */
      "working",
      /** The account home as a project. */
      "account-home",
      /** The named folder is no directory that this user can reach. */
      "no-directory",
      /** The named folder is the account home. */
      "folder-is-home",
      /** The named folder is the Flywheel folder, or is in it. */
      "folder-is-flywheel",
      /** The data is in the project's own folder, so it cannot go with another folder. */
      "data-in-folder",
    ]),
    /** The project that the refusal is about, when it is not the one that the request names first. */
    label: Schema.optionalKey(Schema.String),
  }),
  /** Another Flywheel process has the project open. */
  Schema.Struct({ kind: Schema.Literal("held"), by: ProjectHolderSchema, label: Schema.optionalKey(Schema.String) }),
  /** What the system or a check said, in its words. */
  Schema.Struct({ kind: Schema.Literal("failed"), message: Schema.String }),
])
export type ProjectRefusal = typeof ProjectRefusalSchema.Type

const EarlierProjectSchema = Schema.Struct({ project: Schema.String, label: Schema.String, root: Schema.String, chats: Schema.Number })
/** A project whose folder is gone and that a new folder looks like, with where it was. */
export type EarlierProject = typeof EarlierProjectSchema.Type

const ProjectDataFolderSchema = Schema.Struct({
  kind: Schema.Literal("data-folder"),
  directory: Schema.String,
  /** The other folders that held the data as far as the project's record says,
   *  before a move of the data or a rename of the project's folder. Sessions
   *  from that time name files there. */
  former: Schema.Array(Schema.String),
})
/** Where the data of one project is. */
export type ProjectDataFolder = typeof ProjectDataFolderSchema.Type

const AccountProjectAnswerSchema = Schema.Union([
  ProjectDataFolderSchema,
  /** The act is done. `project` is the project that the folder is now, and
   *  `joined` the one that ended with it: its chats are in `project`. */
  Schema.Struct({ kind: Schema.Literal("done"), project: Schema.optionalKey(Schema.String), joined: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("refused"), refusal: ProjectRefusalSchema }),
  Schema.Struct({
    kind: Schema.Literal("about"),
    looksLike: Schema.optionalKey(EarlierProjectSchema),
    /** Where the earlier chats are, which this Flywheel cannot reach. */
    earlierChats: Schema.optionalKey(Schema.Struct({ entry: Schema.String, computer: Schema.String })),
  }),
  /** The folder of a `place` holds chats, of the project `label` when one has it. */
  Schema.Struct({ kind: Schema.Literal("holds-chats"), chats: Schema.Number, label: Schema.String }),
])
export type AccountProjectAnswer = typeof AccountProjectAnswerSchema.Type

export const decodeAccountProjectRequest = (value: unknown): AccountProjectRequest | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(AccountProjectRequestSchema)(value))
export const decodeProjectRefusal = (value: unknown): ProjectRefusal | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(ProjectRefusalSchema)(value))
export const decodeAccountProjectAnswer = (value: unknown): AccountProjectAnswer | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(AccountProjectAnswerSchema)(value))
