import { isRecord } from "../../../../infra/guards/record.js"
import type { EventPayload } from "../../../../infra/substrate/store/event-store-types.js"
import { parseWorkflowRunFact } from "../../../../workflows/run/run-facts.js"
import { migrateFactVersions } from "../../../workspace-state/migrations/engine.js"
import { roleSpeedUpgrade, snapshotWithSpeed } from "../../../workspace-state/migrations/role-speed.js"

function settingsWithSpeed(payload: EventPayload): EventPayload | undefined {
  const { settings } = payload
  if (!isRecord(settings)) return undefined
  const roleAssignments = snapshotWithSpeed(settings.roleAssignments)
  return roleAssignments === undefined ? undefined : { ...payload, settings: { ...settings, roleAssignments } }
}

/** Moves the speed of a run's saved roles out of their provider options.
 *  Compatibility: last written by v0.1.7. */
export function migrateRunRoleSpeeds(dbFile: string) {
  return migrateFactVersions(dbFile, "workflow-run-role-speed", [
    roleSpeedUpgrade("workflow.run.registered", 1, settingsWithSpeed, parseWorkflowRunFact),
    roleSpeedUpgrade("workflow.run.settings.updated", 1, settingsWithSpeed, parseWorkflowRunFact),
  ])
}
