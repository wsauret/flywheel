import { Schema } from "effect";
import { isAbsolute, resolve } from "node:path";
import { AuthProfileIdSchema } from "../../../infra/platform/auth-profile-id-schema.js";
import { normalizeRoleAssignments } from "../../config/conversion/retired-config-names.js";
import { SessionLifecycleStateSchema } from "./types.js";
import { RoleAssignmentSnapshotSchema, RoleSettingEntrySchema, RoleSettingsSchema } from "../../../infra/providers/role-settings.js";
import { WorkflowMembershipSchema } from "../../../infra/definitions/workflow/session-workflow-membership.js";

const NonEmptyString = Schema.NonEmptyString;

const LaunchedFromSchema = Schema.Struct({
  parentSessionId: NonEmptyString,
  conversationId: Schema.optionalKey(NonEmptyString),
  workflowDefinitionId: Schema.optionalKey(NonEmptyString),
  toolUseId: Schema.optionalKey(NonEmptyString),
  description: Schema.optionalKey(Schema.String),
});
const SubagentLaunchedFromSchema = Schema.Struct({
  parentSessionId: NonEmptyString,
  conversationId: Schema.optionalKey(NonEmptyString),
  workflowDefinitionId: Schema.optionalKey(NonEmptyString),
  toolUseId: NonEmptyString,
  description: Schema.optionalKey(Schema.String),
});

export type RoleSettingEntry = typeof RoleSettingEntrySchema.Type;
export type RoleSettings = typeof RoleSettingsSchema.Type;

/** A role's whole selection, as a captured default states it. Its effort is absent when the model takes none. */
export interface RoleAssignmentEntry extends RoleSettingEntry {
  readonly model: string;
}

export interface RoleAssignments {
  readonly [roleId: string]: RoleAssignmentEntry;
}

export type RoleAssignmentSnapshot = typeof RoleAssignmentSnapshotSchema.Type;

export function normalizeRoleAssignmentSnapshot(snapshot: RoleAssignmentSnapshot): RoleAssignmentSnapshot {
  return {
    defaults: snapshot.defaults,
    overrides: normalizeRoleAssignments(snapshot.overrides),
  };
}

/** A directory authority as this project's startup boundary canonicalized it
 *  (ARCH-DIRECTORIES-003): absolute, and equal to its own resolution, so no reader has to
 *  normalize it or resolve it against a process directory again. */
const CanonicalDirectorySchema = NonEmptyString.check(
  Schema.makeFilter((value) => (isAbsolute(value) && resolve(value) === value) || "Expected a canonical absolute directory path"),
);

const baseFields = {
  label: Schema.String,
  shortLabel: Schema.optionalKey(Schema.String),
  lastUpdated: Schema.String,
  authProfileId: Schema.optionalKey(AuthProfileIdSchema),
  lifecycleState: SessionLifecycleStateSchema,
  /** Directory this session's tools execute in. Session metadata is the only
   *  execution-directory authority: a reader takes this value as written and
   *  never falls back to the directory its own process started in. */
  executionCwd: CanonicalDirectorySchema,
  /** User- or generator-provided session name; absent means unnamed. */
  name: Schema.optionalKey(Schema.String),
  /** Set by an explicit user rename; generated titles never overwrite it. */
  userNamed: Schema.optionalKey(Schema.Literal(true)),
  createdAt: Schema.optionalKey(Schema.String),
  activatedAt: Schema.optionalKey(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  childSessionIds: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(NonEmptyString)))),
  launchedFrom: Schema.optionalKey(LaunchedFromSchema),
  roleAssignments: Schema.optionalKey(RoleAssignmentSnapshotSchema),
};

const conversationFields = {
  /** Stable Flywheel key for this conversation-backed session's durable tree
   *  (`conversation:<conversationId>`). Minted at session creation. */
  conversationId: NonEmptyString,
  /** Provider-side continuation/cache token (OpenAI thread, Anthropic
   *  conversation). Adapter metadata only; never the tree key. */
  providerConversationId: Schema.optionalKey(Schema.String),
};

const ChatSessionSchema = Schema.Struct({
  ...baseFields,
  ...conversationFields,
  kind: Schema.Literal("chat"),
  command: Schema.Literal("chat"),
});

const SubagentSessionSchema = Schema.Struct({
  ...baseFields,
  ...conversationFields,
  kind: Schema.Literal("subagent"),
  command: Schema.Literal("subagent"),
  launchedFrom: SubagentLaunchedFromSchema,
});

const { executionCwd: _memberDirectory, ...memberBaseFields } = baseFields;
const WorkflowAgentSessionSchema = Schema.Struct({
  ...memberBaseFields,
  ...conversationFields,
  kind: Schema.Literal("workflow-agent"),
  command: Schema.Literal("workflow-agent"),
  launchedFrom: SubagentLaunchedFromSchema,
  workflowMembership: WorkflowMembershipSchema,
});

export const SessionSchema = Schema.Union([
  WorkflowAgentSessionSchema,
  ChatSessionSchema,
  SubagentSessionSchema,
]);

export type Session = typeof SessionSchema.Type;

/** The single-session metadata read that the session manager answers. */
export interface SessionMetadataReader {
  /** Single-session metadata read for existence checks and narrow field access. */
  read(id: string): Promise<Session | null>
}

/** The name a session shows to the person, which other sessions read too. */
export function sessionDisplayName({ id, session }: { readonly id: string; readonly session: Pick<Session, "label" | "name"> }): string {
  return session.label || session.name || id
}
