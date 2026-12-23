import { Schema } from "effect"
import { migrateFactVersions, restateAs, unreadableWhenRefused } from "../../../workspace-state/migrations/engine.js"
import { ChildRunCreatedV4Schema, parseSubagentRunFact } from "../facts.js"

const fields = ChildRunCreatedV4Schema.fields.payload.fields

const decodeRunV3 = Schema.decodeUnknownSync(Schema.Struct({
  ...fields,
  budget: Schema.Struct({ ...fields.budget.fields, maxTurns: Schema.Int.check(Schema.isGreaterThan(0)) }),
}), { onExcessProperty: "error" })

/** Preserve the original grant identity and the absence of a Resume budget.
 * Compatibility: last written by v0.1.4. */
export function migrateRunRecords(dbFile: string) {
  return migrateFactVersions(dbFile, "child-runs-v4-resumes-v2", [
    unreadableWhenRefused({ type: "child_run.created", fromVersion: 3, rebuild: (payload, actor) =>
      parseSubagentRunFact({ type: "child_run.created", version: 4, actor, payload: decodeRunV3(payload) }) }),
    restateAs("subagent.resumed", 1, 2, parseSubagentRunFact, "maxTurns"),
  ])
}

/** Version 5 recorded no publication list, because its run published nothing.
 * Compatibility: last written by v0.1.7. */
export function migrateCompletions(dbFile: string) {
  return migrateFactVersions(dbFile, "subagent-completions-v6", [unreadableWhenRefused({
    type: "subagent.completed", fromVersion: 5,
    rebuild: (payload, actor) => parseSubagentRunFact({ type: "subagent.completed", version: 6, actor, payload: { ...payload, publications: [] } }),
  })])
}
