import { Schema } from "effect"
import { defineProtocolDomain, defineProtocolModule, defineProtocolMutation } from "../protocol-module.js"

const row = Schema.Struct({
  id: Schema.NonEmptyString,
  ownerId: Schema.NonEmptyString,
  targetId: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  rule: Schema.NonEmptyString,
  instructions: Schema.NonEmptyString,
  paused: Schema.Boolean,
  lastEvent: Schema.NullOr(Schema.String),
  nextAt: Schema.NullOr(Schema.Int),
})
export type TriggerRow = typeof row.Type

export const triggersDomain = defineProtocolDomain({
  domain: "triggers",
  scope: "workspace",
  delivery: "durable-resnapshot",
  content: "change",
  snapshot: {
    query: "triggerSnapshot",
    result: Schema.Struct({ snapshotPosition: Schema.Number, triggers: Schema.Array(row) }),
    deadline: "control",
  },
  patch: Schema.Struct({ kind: Schema.Literal("triggers.changed"), id: Schema.NonEmptyString, row: Schema.NullOr(row) }),
  view: {
    snapshot: (result) => result.triggers,
    patch: (change, current): readonly TriggerRow[] => {
      const rows = current ?? []
      if (change.row === null) return rows.filter((item) => item.id !== change.id)
      const at = rows.findIndex((item) => item.id === change.id)
      return at === -1 ? [...rows, change.row] : rows.with(at, change.row)
    },
  },
})

export const triggersProtocol = defineProtocolModule({
  id: "triggers",
  domains: [triggersDomain],
  mutations: [defineProtocolMutation({
    type: "triggers.control",
    asker: "person",
    fields: {
      id: Schema.NonEmptyString,
      action: Schema.Literals(["pause", "resume", "stop", "edit"]),
      instructions: Schema.optionalKey(Schema.NonEmptyString),
    },
    result: Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })]),
  })],
})
