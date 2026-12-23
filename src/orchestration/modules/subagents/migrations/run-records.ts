import { Schema, SchemaTransformation } from "effect"
import { canonicalModuleIds, ModuleIdSchema, type ModuleId } from "../../../../protocol/runtime/module-ids.js"
import { migrateFactVersions, restateAs, unreadableWhenRefused } from "../../../workspace-state/migrations/engine.js"
import { ChildRunCreatedV4Schema, parseSubagentRunFact } from "../facts.js"

// Compatibility: last written by v0.1.4.
/** Each retired module id that a child run recorded, and the module that replaced it. */
const RETIRED_MODULE_IDS = [
  // The Agent SDK provider replaced this module.
  ["provider-claude-subscription", "provider-claude-agent-sdk"],
  ["adhoc-workflows", "workflows"], // Workflows absorbed this retired module.
] as const
const CURRENT_MODULE_IDS: ReadonlyMap<string, ModuleId> = new Map(RETIRED_MODULE_IDS)

/** A module id list as a child run recorded it. Writers record each list in
 *  vocabulary order, so a list that names a retired id reads with its
 *  replacement in vocabulary order, each id once. */
const RecordedModuleIdsSchema = Schema.Array(Schema.Union([ModuleIdSchema, Schema.Literals(RETIRED_MODULE_IDS.map(([retired]) => retired))])).pipe(Schema.decodeTo(
  Schema.Array(ModuleIdSchema),
  SchemaTransformation.transform({
    decode: (ids) => canonicalModuleIds(ids.map((id) => CURRENT_MODULE_IDS.get(id) ?? id)),
    encode: (ids) => ids,
  }),
))

const fields = ChildRunCreatedV4Schema.fields.payload.fields
const grant = Schema.Struct({
  ...fields.capabilityGrant.fields,
  required: RecordedModuleIdsSchema,
  capabilities: RecordedModuleIdsSchema,
  moduleIds: RecordedModuleIdsSchema,
})

const decodeRunV3 = Schema.decodeUnknownSync(Schema.Struct({
  ...fields, capabilityGrant: grant, admittedModuleIds: RecordedModuleIdsSchema,
  budget: Schema.Struct({ ...fields.budget.fields, maxTurns: Schema.Int.check(Schema.isGreaterThan(0)) }),
}), { onExcessProperty: "error" })

/** Preserve the original grant identity and the absence of a Resume budget. */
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
