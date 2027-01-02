import { Schema } from "effect"
import { defineProtocolDomain, defineProtocolModule, defineProtocolMutation } from "../../protocol-module.js"

/** The most lines of each group, and the most characters of the headline, which two lines of a 390 px phone
 *  hold for all but the widest letters. */
export const CATCH_UP_LIMITS = { needsYou: 4, done: 4, open: 3, headline: 85 } as const

const id = Schema.NonEmptyString
/** What a line opens: a message of the conversation by its entry, or an agent that the session started. */
const CatchUpSourceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("message"), entryId: id }),
  Schema.Struct({ kind: Schema.Literal("session"), sessionId: id }),
  Schema.Struct({ kind: Schema.Literal("workflow"), workflowId: id }),
])
export type CatchUpSource = typeof CatchUpSourceSchema.Type

const CatchUpLineSchema = Schema.Struct({ text: Schema.NonEmptyString, source: CatchUpSourceSchema })
export type CatchUpLine = typeof CatchUpLineSchema.Type

/** What a catch-up says. An empty group does not show. */
export const CatchUpContentSchema = Schema.Struct({
  headline: Schema.NonEmptyString,
  needsYou: Schema.Array(CatchUpLineSchema),
  done: Schema.Array(CatchUpLineSchema),
  open: Schema.Array(CatchUpLineSchema),
})
export type CatchUpContent = typeof CatchUpContentSchema.Type

/** The newest row of the conversation when the catch-up was made, which the box stands below: the id of a chat entry,
 *  or of its last tool use, and its time in epoch milliseconds, for a window that does not hold it. */
export const CatchUpAnchorSchema = Schema.Struct({ entryId: id, at: Schema.Number })
export type CatchUpAnchor = typeof CatchUpAnchorSchema.Type

/** The catch-up of one session. `id` names this catch-up, and it stays the same from the writing to the text. `since`
 *  is the start of its range, in epoch milliseconds. No `content` while it is written. */
const CatchUpViewSchema = Schema.Struct({
  id, since: Schema.Number, anchor: CatchUpAnchorSchema, content: Schema.optionalKey(CatchUpContentSchema),
})
export type CatchUpView = typeof CatchUpViewSchema.Type

export const catchUpDomain = defineProtocolDomain({
  domain: "catch-up",
  scope: "session",
  delivery: "latest-collapsible",
  content: "whole-value",
  snapshot: {
    query: "catchUpSnapshot",
    result: Schema.Struct({ snapshotPosition: Schema.Number, view: Schema.NullOr(CatchUpViewSchema) }),
    deadline: "control",
  },
  patch: Schema.Struct({ kind: Schema.Literal("catch-up.changed"), view: Schema.NullOr(CatchUpViewSchema) }),
  view: { snapshot: (result) => result.view, patch: (payload) => payload.view },
})

export const catchUpProtocol = defineProtocolModule({
  id: "catch-up",
  domains: [catchUpDomain],
  mutations: [
    /** Removes the catch-up that `id` names on every client. One that is gone already changes nothing. */
    defineProtocolMutation({
      type: "catch-up.dismiss",
      fields: { sessionId: id, id },
      result: Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })]),
    }),
  ],
})
