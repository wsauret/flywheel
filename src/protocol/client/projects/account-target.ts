import { Schema } from "effect"

/** One selection to deliver to the client of the chosen project. The target
 *  names a row, not permission to act on it. The destination client runs
 *  the normal session controls, including confirmation before deletion. */
export const AccountTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("new") }),
  Schema.Struct({ kind: Schema.Literal("search"), query: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("session"),
    sessionId: Schema.NonEmptyString,
    action: Schema.optionalKey(Schema.Literals(["preview", "rename", "delete", "markRead", "markUnread", "close", "interrupt", "resume"])),
  }),
])
export type AccountTarget = typeof AccountTargetSchema.Type
