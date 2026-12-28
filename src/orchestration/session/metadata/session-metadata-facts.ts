import { Schema } from "effect"
import { AuthProfileIdSchema } from "../../../infra/platform/auth-profile-id-schema.js"
import { defineFact, type FactFolder } from "../../../infra/substrate/facts/event-registry.js"
import { SessionSchema, type RoleSettingEntry, type RoleSettings, type Session } from "./schemas.js"
import { normalizeRoleAssignments } from "../../config/conversion/retired-config-names.js"
import { RoleAssignmentSnapshotSchema, RoleSettingEntrySchema } from "../../../infra/providers/role-settings.js"
import { SessionLifecycleStateSchema } from "./types.js"
import { isRecord } from "../../../infra/guards/record.js"

const DateTimeStringSchema = Schema.String.check(
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)) || "Expected ISO datetime string"),
)

const SessionCreatedSchema = defineFact({
  type: "session.created",
  version: 6,
  actor: Schema.Literal("flywheel"),
  payload: SessionSchema,
})

const SessionAuthProfileSelectedSchema = defineFact({
  type: "session.auth.profile.selected",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ authProfileId: AuthProfileIdSchema }),
})

const SessionLabelUpdatedSchema = defineFact({
  type: "session.label.updated",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    label: Schema.String,
    shortLabel: Schema.String,
    name: Schema.String,
    lastUpdated: DateTimeStringSchema,
    /** Present only on user renames; marks the session user-named. */
    userNamed: Schema.optionalKey(Schema.Literal(true)),
  }),
})

const SessionLifecycleChangedSchema = defineFact({
  type: "session.lifecycle.changed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    lifecycleState: SessionLifecycleStateSchema,
    activatedAt: Schema.optionalKey(DateTimeStringSchema),
    lastUpdated: DateTimeStringSchema,
  }),
})

const SessionChatMetadataUpdatedSchema = defineFact({
  type: "session.chat_metadata.updated",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    providerConversationId: Schema.optionalKey(Schema.String),
    lastUpdated: DateTimeStringSchema,
  }),
})

// The directory that each move of a chat named (ARCH-DIRECTORIES-027), keyed by
// the toolResult entry of the call that moved it, written in the batch of the
// entries fact that stores that entry. It is its own fact, for the reason that
// `chat.reasoning.reported` is: an earlier build's fold selects only the fact
// types it knows, so it still reads every entries fact, and its chat keeps the
// directory that its metadata records. The conversation fold and the
// metadata's current-directory view both read it; it lives here, below the
// conversation module, so that the view needs no conversation import.
export const ChatExecutionDirectoryMovedFactSchema = defineFact({
  type: "chat.execution_directory.moved",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    conversationId: Schema.NonEmptyString,
    moves: Schema.mutable(Schema.Array(Schema.Struct({
      entryId: Schema.NonEmptyString,
      directory: Schema.NonEmptyString,
    }))).check(Schema.isNonEmpty()),
  }),
})

const SessionRolesSnapshottedSchema = defineFact({
  type: "session.roles.snapshotted",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ roles: RoleAssignmentSnapshotSchema, lastUpdated: DateTimeStringSchema }),
})

const SessionRolesUpdatedSchema = defineFact({
  type: "session.roles.updated",
  version: 4,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({ roleId: Schema.NonEmptyString, assignment: RoleSettingEntrySchema, lastUpdated: DateTimeStringSchema }),
})

const SessionRolesRemovedSchema = defineFact({
  type: "session.roles.removed",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    roleId: Schema.NonEmptyString,
    lastUpdated: DateTimeStringSchema,
  }),
})

const SessionChildLinkedSchema = defineFact({
  type: "session.child.linked",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childSessionId: Schema.NonEmptyString,
    lastUpdated: DateTimeStringSchema,
  }),
})

const SessionChildUnlinkedSchema = defineFact({
  type: "session.child.unlinked",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    childSessionId: Schema.NonEmptyString,
    lastUpdated: DateTimeStringSchema,
  }),
})

const SessionOwnershipAdoptedSchema = defineFact({
  type: "session.ownership.adopted",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    parentSessionId: Schema.NonEmptyString,
    parentConversationId: Schema.NonEmptyString,
    toolUseId: Schema.NonEmptyString,
    lastUpdated: DateTimeStringSchema,
  }),
})

const SessionDeletedSchema = defineFact({
  type: "session.deleted",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    lastUpdated: DateTimeStringSchema,
  }),
})

export const SESSION_FACT_FOLDERS: readonly FactFolder[] = [
  { type: "session.created", path: ["executionCwd"] },
  { type: "chat.execution_directory.moved", path: ["moves", "*", "directory"] },
]

export const SessionMetadataFactSchemas = [
  SessionCreatedSchema,
  SessionAuthProfileSelectedSchema,
  SessionLabelUpdatedSchema,
  SessionLifecycleChangedSchema,
  SessionChatMetadataUpdatedSchema,
  SessionRolesSnapshottedSchema,
  SessionRolesUpdatedSchema,
  SessionRolesRemovedSchema,
  SessionChildLinkedSchema,
  SessionChildUnlinkedSchema,
  SessionOwnershipAdoptedSchema,
  SessionDeletedSchema,
] as const

const SessionMetadataFactSchema = Schema.Union(SessionMetadataFactSchemas)

export type SessionMetadataFact = typeof SessionMetadataFactSchema.Type

export function parseSessionMetadataFact(value: unknown): SessionMetadataFact {
  return Schema.decodeUnknownSync(SessionMetadataFactSchema, { onExcessProperty: "error" })(value)
}

const decodeCurrent = Schema.decodeUnknownSync(SessionMetadataFactSchema)

/** Decodes one stored metadata row for the catalog against its registered
 *  version, with retired excess fields ignored; auth profile and
 *  ownership-adoption facts have no retired field and stay strict. Returns
 *  undefined for a row that no registered version reads, and the reducer
 *  reports it. */
export function decodeSessionMetadataFactForReplay(value: unknown): SessionMetadataFact | undefined {
  const strict = isRecord(value) && (value.type === "session.auth.profile.selected" || value.type === "session.ownership.adopted")
  try {
    return strict ? parseSessionMetadataFact(value) : decodeCurrent(value)
  } catch {
    return undefined
  }
}

type MetadataFact<T extends SessionMetadataFact["type"]> = Extract<SessionMetadataFact, { type: T }>

export function buildSessionCreatedFact(session: Session): MetadataFact<"session.created"> {
  return { type: "session.created", version: 6, actor: "flywheel", payload: session }
}

export function buildSessionAuthProfileSelectedFact(authProfileId: string): MetadataFact<"session.auth.profile.selected"> {
  return { type: "session.auth.profile.selected", version: 1, actor: "flywheel", payload: { authProfileId } }
}

export function buildSessionRolesSnapshottedFact(
  roles: RoleSettings,
  lastUpdated: string,
  overrides: RoleSettings = {},
): typeof SessionRolesSnapshottedSchema.Type {
  return { type: "session.roles.snapshotted", version: 4, actor: "flywheel", payload: { roles: { defaults: roles, overrides: normalizeRoleAssignments(overrides) }, lastUpdated } }
}

export function buildSessionRolesUpdatedFact(
  roleId: string,
  assignment: RoleSettingEntry,
  lastUpdated: string,
): typeof SessionRolesUpdatedSchema.Type {
  return { type: "session.roles.updated", version: 4, actor: "flywheel", payload: { roleId, assignment: normalizeRoleAssignments({ [roleId]: assignment })[roleId] ?? {}, lastUpdated } }
}

export function buildSessionChildLinkedFact(
  childSessionId: string,
  lastUpdated: string,
): MetadataFact<"session.child.linked"> {
  return { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId, lastUpdated } }
}

export function buildSessionChildUnlinkedFact(
  childSessionId: string,
  lastUpdated: string,
): MetadataFact<"session.child.unlinked"> {
  return { type: "session.child.unlinked", version: 1, actor: "flywheel", payload: { childSessionId, lastUpdated } }
}
