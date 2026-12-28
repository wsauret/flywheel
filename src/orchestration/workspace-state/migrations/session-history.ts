import { Schema } from "effect"
import type { SessionContentNodeRow } from "../../../infra/substrate/session-content.js"
import { inlineEntrySchema } from "../../session/conversation/conversation-entry-schemas.js"
import { parseConversationTreeFact } from "../../session/conversation/conversation-facts.js"
import { storeEntryImages } from "../../session/conversation/tree/conversation-tree-content-extraction.js"
import { parseSessionRuntimeFact } from "../../session/runtime-facts/session-runtime-event-types.js"
import { parseSessionMetadataFact } from "../../session/metadata/session-metadata-facts.js"
import { withRoleSpeed } from "../../config/conversion/retired-config-names.js"
import { isRecord } from "../../../infra/guards/record.js"
import { migrateFactVersions, restateAs, unreadableWhenRefused } from "./engine.js"
import { roleSpeedUpgrade, snapshotWithSpeed } from "./role-speed.js"
import { untitledSessionUpgrade } from "./untitled-session.js"

/** Upgrade entry batches without re-extracting text or changing the call inputs they contain. */
function entriesUpgrade(type: "chat.entries.appended" | "chat.entries.corrected", fromVersion: 1 | 3 | 5 | 6 | 7 | 8) {
  const decodeEntries = Schema.decodeUnknownSync(Schema.Array(inlineEntrySchema(fromVersion === 1 ? 8 : fromVersion)), { onExcessProperty: "error" })
  return unreadableWhenRefused({
    type, fromVersion,
    ...(type === "chat.entries.appended" ? { mark: '"type":"image"' } : {}),
    rebuild(payload, actor) {
      const sessionContentNodes: SessionContentNodeRow[] = []
      const entries = decodeEntries(payload.entries).map(entry => storeEntryImages(entry, sessionContentNodes))
      if (type === "chat.entries.appended" && !sessionContentNodes.length) return { kind: "unreadable" }
      const version = type === "chat.entries.appended" ? 9 : 2
      const fact = parseConversationTreeFact({ type, version, actor, payload: { ...payload, entries } })
      return { version, actor, payload: fact.payload, sessionContentNodes }
    },
  })
}

/** The session facts that hold a role setting, whose speed was a provider option. */
const sessionRoleSpeedUpgrades = [
  roleSpeedUpgrade("session.created", 6, (payload) => {
    const roleAssignments = snapshotWithSpeed(payload.roleAssignments)
    return roleAssignments && { ...payload, roleAssignments }
  }, parseSessionMetadataFact),
  roleSpeedUpgrade("session.roles.snapshotted", 4, (payload) => {
    const roles = snapshotWithSpeed(payload.roles)
    return roles && { ...payload, roles }
  }, parseSessionMetadataFact),
  roleSpeedUpgrade("session.roles.updated", 4, (payload) => {
    const assignment = isRecord(payload.assignment) ? withRoleSpeed(payload.assignment, "providerOptions") : undefined
    return assignment && { ...payload, assignment }
  }, parseSessionMetadataFact),
]

/** Kernel passes run before any reader of session history. */
export const sessionHistoryMigrations = [
  // Compatibility: last written by v0.1.7.
  { label: "tool results v3 and corrections v2", run: ({ dbFile }: { dbFile: string }) => migrateFactVersions(dbFile, "results-v3-corrections-v2", [
    restateAs("tool.result.recorded", 1, 3, parseSessionRuntimeFact),
    entriesUpgrade("chat.entries.corrected", 1),
  ]) },
  // Compatibility: last written by v0.1.5.
  { label: "conversation images v9", run: ({ dbFile }: { dbFile: string }) => migrateFactVersions(dbFile, "conversation-images-v9",
    ([3, 5, 6, 7, 8] as const).map(version => entriesUpgrade("chat.entries.appended", version))) },
  // Compatibility: last written by v0.1.7.
  { label: "session role speeds", run: ({ dbFile }: { dbFile: string }) => migrateFactVersions(dbFile, "session-role-speed", sessionRoleSpeedUpgrades) },
  // Compatibility: last written by v0.1.7.
  { label: "untitled sessions", run: ({ dbFile }: { dbFile: string }) => migrateFactVersions(dbFile, "untitled-session", [untitledSessionUpgrade]) },
]
