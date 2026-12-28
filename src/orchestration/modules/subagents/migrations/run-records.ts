import { Schema } from "effect"
import { isRecord } from "../../../../infra/guards/record.js"
import { migrateFactVersions, restateAs, unreadableWhenRefused } from "../../../workspace-state/migrations/engine.js"
import { ChildRunCreatedV4Schema, parseSubagentRunFact } from "../facts.js"

const fields = ChildRunCreatedV4Schema.fields.payload.fields

const decodeRunV3 = Schema.decodeUnknownSync(Schema.Struct({
  ...fields,
  budget: Schema.Struct({ ...fields.budget.fields, maxTurns: Schema.Int.check(Schema.isGreaterThan(0)) }),
}), { onExcessProperty: "error" })

/** Only the module lists changed. The grant identity still names the original dispatch.
 * Compatibility: last written by v0.1.7. */
const FORMER_CLOUD_MODULE = "cloud-machines"
const decodeModuleNames = Schema.decodeUnknownSync(Schema.Array(Schema.String))
const cloudModuleUpgrade = unreadableWhenRefused({
  type: "child_run.created", fromVersion: 4, mark: JSON.stringify(FORMER_CLOUD_MODULE),
  rebuild(payload, actor) {
    const grant = payload.capabilityGrant
    if (!isRecord(grant)) return { kind: "unreadable" }
    let changed = false
    function rename(value: unknown): readonly string[] {
      const ids = decodeModuleNames(value)
      if (!ids.includes(FORMER_CLOUD_MODULE)) return ids
      changed = true
      return ids.map(id => id === FORMER_CLOUD_MODULE ? "cloud-agents" : id)
    }
    const updated = {
      ...payload,
      capabilityGrant: {
        ...grant,
        required: rename(grant.required),
        capabilities: rename(grant.capabilities),
        moduleIds: rename(grant.moduleIds),
      },
      admittedModuleIds: rename(payload.admittedModuleIds),
    }
    if (!changed) return { kind: "unreadable" }
    return parseSubagentRunFact({ type: "child_run.created", version: 4, actor, payload: updated })
  },
})

/** Preserve the original grant identity and the absence of a Resume budget.
 * Compatibility: last written by v0.1.4. */
export function migrateRunRecords(dbFile: string) {
  return migrateFactVersions(dbFile, "child-runs-v4-cloud-agents-resumes-v2", [
    cloudModuleUpgrade,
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
