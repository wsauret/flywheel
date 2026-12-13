import { Schema } from "effect"
import { defineProtocolDomain, defineProtocolModule } from "../protocol-module.js"

export const PersistentModeSchema = Schema.Literals(["auto", "on", "off"])
export type PersistentMode = typeof PersistentModeSchema.Type

const persistentDomain = defineProtocolDomain({
  domain: "persistent-mode",
  scope: "session",
  delivery: "latest-collapsible",
  content: "whole-value",
  snapshot: {
    query: "persistentSnapshot",
    result: Schema.Struct({ snapshotPosition: Schema.Number, mode: Schema.NullOr(PersistentModeSchema) }),
    deadline: "control",
  },
  patch: Schema.Struct({ kind: Schema.Literal("persistent.changed"), mode: PersistentModeSchema }),
  view: { snapshot: (result) => result.mode, patch: (payload) => payload.mode },
})

const labels = { auto: "Auto", on: "On", off: "Off" }

/** A missing view is not Auto: only a chat snapshot or a committed choice supplies the mode. */
export const persistentProtocol = defineProtocolModule({
  id: "persistent-mode",
  domains: [persistentDomain],
  composer: {
    status(read) {
      const mode = read(persistentDomain)
      return mode === undefined ? [] : [{ id: "persistent-mode", text: `Persistent: ${labels[mode]}` }]
    },
  },
})
