import { Schema } from "effect"
import { AccountFeedChatSchema } from "./account-feed.js"
import { ProjectHolderSchema } from "../runtime/project-holder.js"

/** What the caller holds of one closed project. `version` names the list it
 *  holds, and `position` the newest fact that its rows cover, from whichever
 *  owner gave them. */
export const ClosedChatsRequestSchema = Schema.Struct({
  /** Names the project's entry, which can hold its store. */
  id: Schema.NonEmptyString,
  /** A repository brought the store in the project's folder, so nobody reads it. */
  storeTracked: Schema.optionalKey(Schema.Literal(true)),
  projectRoot: Schema.NonEmptyString,
  holder: Schema.optionalKey(ProjectHolderSchema),
  version: Schema.optionalKey(Schema.String),
  position: Schema.optionalKey(Schema.Number),
})
export type ClosedChatsRequest = typeof ClosedChatsRequestSchema.Type

const ListFields = { version: Schema.String, position: Schema.Number, rows: Schema.Array(AccountFeedChatSchema) }

/** What is new of a closed project's chats. `changed` applies to the list
 *  that the request named, and `whole` replaces any other. `reading` is a
 *  read that goes on; the next request takes its result. `deferred` could
 *  not validate the list and waits for the next regular check. */
const ClosedChatsNewsSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["same", "reading", "deferred", "project-gone"]) }),
  Schema.Struct({ kind: Schema.Literal("whole"), ...ListFields }),
  Schema.Struct({ kind: Schema.Literal("changed"), ...ListFields, removed: Schema.Array(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("unreadable"), reason: Schema.String }),
])
export type ClosedChatsNews = typeof ClosedChatsNewsSchema.Type

/** `holder` names the other process that has the project open now, if one has. */
export const ClosedChatsAnswerSchema = Schema.Struct({
  projectRoot: Schema.NonEmptyString,
  holder: Schema.optionalKey(ProjectHolderSchema),
  chats: ClosedChatsNewsSchema,
})
export type ClosedChatsAnswer = typeof ClosedChatsAnswerSchema.Type
