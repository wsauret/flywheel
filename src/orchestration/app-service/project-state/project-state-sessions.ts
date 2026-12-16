import { ChatInputObjectSchema } from "../../../infra/substrate/events/chat-input-schema.js"
import { Schema } from "effect"
import { RuntimeWorkflowInvocationPayloadSchema } from "../../../infra/substrate/runtime-facts/runtime-fact-types.js"
import type { SessionManager, SessionMetadataChange } from "../../session/manager.js"
import { ReplayedSessionSchema } from "../../session/metadata/schemas.js"
import { WorkflowMembershipSchema } from "../../../infra/definitions/workflow/session-workflow-membership.js"
import { RoleSettingEntrySchema as RoleAssignmentEntrySchema, RoleSettingsSchema as RoleAssignmentsSchema } from "../../../infra/providers/role-settings.js"
import { SessionLifecycleStateSchema } from "../../session/metadata/types.js"
import { ImageReferenceAgentMessageSchema } from "../../session/conversation/conversation-entry-schemas.js"
import { planStoredAttachment, planStoredImages, readStoredAttachment, readStoredImages, StoredAttachmentSchema } from "../../../infra/substrate/stored-images.js"
import type { SessionContentNodeRow } from "../../../infra/substrate/session-content.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { ChatInput, ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import { persistedToConversationMessage } from "../../session/conversation/tree/conversation-tree-context.js"
import { WorkflowSessionFactSchema } from "../../../workflows/vm/facts/session-facts.js"
import { WorkflowCapabilityBoundarySchema } from "../../../workflows/run/run-facts.js"
import type { ChildSessionDeletionTarget } from "../../session/control/children/child-session-deletion.js"
import { generateSessionId } from "../../../infra/substrate/session-id.js"
import { fromStateError, StateErrorSchema, toStateError } from "./project-state-errors.js"
import { createMicrotaskBatch } from "../../../infra/async/microtask-batch.js"

import type { DeferredRecovery } from "../../session/history/tool-exchange-recovery.js"

const Id = Schema.NonEmptyString
const Natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const OptionalString = Schema.optional(Schema.String)
const LaunchedFromSchema = Schema.Struct({
  parentSessionId: Id,
  conversationId: Schema.optionalKey(Id),
  workflowDefinitionId: Schema.optionalKey(Id),
  toolUseId: Schema.optionalKey(Id),
  description: OptionalString,
})
const ForkSelectionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("active_branch") }),
  Schema.Struct({ kind: Schema.Literal("entry"), entryId: Id, position: Schema.Literals(["at", "before"]) }),
])
const ForkRecordSchema = Schema.Struct({
  eventId: Schema.String,
  eventPosition: Natural,
  timestamp: Schema.Number,
  sourceSessionId: Schema.String,
  targetSessionId: Schema.String,
  selection: ForkSelectionSchema,
  sourceEventPrefixPosition: Natural,
  copiedEntryCount: Natural,
  copiedRootEntryId: OptionalString,
  copiedLeafEntryId: OptionalString,
  publishedAt: Schema.String,
})
const DiffStatsSchema = Schema.Struct({ added: Schema.Number, modified: Schema.Number, removed: Schema.Number })
const catalogFields = {
  id: Schema.String,
  name: OptionalString,
  label: Schema.String,
  shortLabel: OptionalString,
  workflowDefinitionId: OptionalString,
  lifecycleState: SessionLifecycleStateSchema,
  authProfileId: OptionalString,
  command: Schema.String,
  totalCost: Schema.optionalKey(Schema.Number),
  totalBilledCost: Schema.optionalKey(Schema.Number),
  priceUnavailable: Schema.optionalKey(Schema.Boolean),
  totalTokens: Schema.optionalKey(Schema.Number),
  contextPercent: Schema.optionalKey(Schema.Number),
  contextPromptTokens: Schema.optionalKey(Schema.Number),
  compactionTriggerTokens: Schema.optionalKey(Schema.Number),
  durationMs: Schema.optionalKey(Schema.Number),
  diffStats: Schema.optionalKey(DiffStatsSchema),
  lastUpdated: Schema.String,
  createdAt: OptionalString,
  executionCwd: Schema.String,
  activatedAt: OptionalString,
  repo: OptionalString,
  branch: OptionalString,
  conversationId: OptionalString,
  providerConversationId: OptionalString,
  parentSessionId: OptionalString,
  childSessionIds: Schema.optionalKey(Schema.Array(Schema.String)),
  launchedFrom: Schema.optionalKey(LaunchedFromSchema),
  fork: Schema.optionalKey(ForkRecordSchema),
  degraded: Schema.optionalKey(Schema.Literal(true)),
  unavailableFields: Schema.optionalKey(Schema.Array(Schema.String)),
}
const CatalogRowSchema = Schema.Union([
  Schema.Struct({ ...catalogFields, kind: Schema.Literals(["chat", "subagent"]) }),
  Schema.Struct({ ...catalogFields, kind: Schema.Literal("workflow-agent"), workflowMembership: WorkflowMembershipSchema }),
])
const CatalogSchema = Schema.Struct({
  sessions: Schema.Array(CatalogRowSchema),
  errors: Schema.Array(Schema.Struct({
    sessionId: Schema.String,
    scope: Schema.Literals(["metadata", "budget", "duration", "diffStats", "fork", "output"]),
    reason: Schema.String,
  })),
})

export const InFlightSwapSchema = Schema.Struct({ op: Schema.Literal("swap"), kind: Schema.String, key: Schema.String, expectedRaw: Schema.NullOr(Schema.String), payload: Schema.Unknown, payloadJson: Schema.optionalKey(Schema.NullOr(Schema.String)), sessionId: Schema.optionalKey(Schema.String) })
const RuntimeWorkflowInvocationSchema = Schema.Struct({
  payload: RuntimeWorkflowInvocationPayloadSchema,
  anchor: Schema.Struct({ kind: Schema.Literal("user"), content: Schema.String, origin: Schema.Literals(["human", "system"]) }),
})
/** Every workflow publishes under one chat call (ARCH-WORKFLOWS-015). */
const WorkflowLaunchBindingSchema = Schema.Struct({
  parentSessionId: Id,
  conversationId: Id,
  workflowDefinitionId: Schema.optionalKey(Id),
  toolUseId: Id,
  description: OptionalString,
})
export const PublishWorkflowInputSchema = Schema.Struct({
  id: Id,
  description: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  workflowDefinitionId: Schema.String,
  executionCwd: Schema.optionalKey(Schema.String),
  launchedFrom: WorkflowLaunchBindingSchema,
  capabilityBoundary: Schema.optionalKey(WorkflowCapabilityBoundarySchema),
  initialRoles: RoleAssignmentsSchema,
  authProfileId: Schema.optionalKey(Schema.String),
  facts: Schema.Array(WorkflowSessionFactSchema),
  runtimeInvocation: Schema.optionalKey(RuntimeWorkflowInvocationSchema),
  retainedOperation: Schema.optionalKey(InFlightSwapSchema),
})
const InFlightWriteSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("put"), kind: Schema.String, key: Schema.String, payload: Schema.Unknown, payloadJson: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ op: Schema.Literal("drop"), kind: Schema.String, key: Schema.String, sessionId: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ op: Schema.Literal("clear"), kind: Schema.String }),
  Schema.Struct({ op: Schema.Literal("clear_session") }),
  InFlightSwapSchema,
])
export const EventStoreAppendSchema = Schema.Struct({
  aggregateId: Schema.String,
  type: Schema.String,
  version: Natural,
  timestamp: Schema.Number,
  actor: Schema.String,
  sessionId: Schema.String,
  payload: Schema.Record(Schema.String, Schema.Unknown),
  runId: Schema.optionalKey(Schema.String),
  expectedSeq: Schema.optionalKey(Natural),
  aggregateGuards: Schema.optionalKey(Schema.Array(Schema.Struct({ aggregateId: Id, expectedSeq: Natural }))),
  payloadJson: Schema.optionalKey(Schema.String),
  contentRows: Schema.optionalKey(Schema.Array(Schema.Struct({
    sha256: Schema.String,
    content: Schema.String,
    bytes: Natural,
  }))),
  inFlight: Schema.optionalKey(Schema.Array(InFlightWriteSchema)),
})
/** A chat input whose attachments are references in the sender's content tree. */
const ImageReferenceChatInputSchema = Schema.Struct({
  ...ChatInputObjectSchema.fields,
  attachments: Schema.optionalKey(Schema.Array(StoredAttachmentSchema)),
})

export const PublishSubagentInputSchema = Schema.Struct({
  id: Id,
  conversationId: Id,
  description: Schema.String,
  executionCwd: Schema.optionalKey(Schema.String),
  launchedFrom: Schema.Struct({
    parentSessionId: Id,
    conversationId: Id,
    toolUseId: Id,
    description: OptionalString,
  }),
  initialRoles: RoleAssignmentsSchema,
  authProfileId: Schema.optionalKey(Schema.String),
  runBinding: EventStoreAppendSchema,
  promptFact: EventStoreAppendSchema,
  // Images cross as references in the parent's content tree, so the
  // command frame stays small (ARCH-SUBSTRATE-021).
  forkHistory: Schema.optionalKey(Schema.Array(ImageReferenceAgentMessageSchema)),
  assignment: Schema.Union([Schema.String, ImageReferenceChatInputSchema]),
})
const CreateChatInputSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  conversationId: Schema.optionalKey(Schema.String),
  name: OptionalString,
  executionCwd: Schema.optionalKey(Schema.String),
  initialState: Schema.optionalKey(SessionLifecycleStateSchema),
  initialRoles: Schema.optionalKey(RoleAssignmentsSchema),
  authProfileId: Schema.optionalKey(Schema.String),
})
const ChildSessionDeletionTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("workflow"), rootSessionId: Id, workflowId: Id, parentSessionId: Id }),
  Schema.Struct({
    kind: Schema.Literal("child"),
    rootSessionId: Id,
    parentSessionId: Id,
    sessionId: Id,
  }),
  Schema.Struct({
    kind: Schema.Literal("root"),
    rootSessionId: Id,
    sessionId: Id,
  }),
])
const ChildSessionDeletionPlanSchema = Schema.Struct({
  rootSessionId: Id,
  targets: Schema.Array(ChildSessionDeletionTargetSchema),
})
const ReturnedNoticeSchema = Schema.Struct({
  senderSessionId: Id,
  notification: Schema.Struct({ key: Id, text: Schema.String }),
})
/** The read-only session commands. They reach the state Worker only inside a
 *  `session.read-batch`, which carries the reads issued in one tick. */
const SessionReadSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("session.list-metadata") }),
  Schema.Struct({ kind: Schema.Literal("session.list-active") }),
  Schema.Struct({ kind: Schema.Literal("session.list-for-ids"), ids: Schema.Array(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("session.read"), id: Schema.String }),
])
type SessionRead = typeof SessionReadSchema.Type
export function projectStateSessionCommandSchema<W extends Schema.Top, S extends Schema.Top, A extends Schema.Top>(workflow: W, subagent: S, append: A) {
  return Schema.Union([
  Schema.Struct({ kind: Schema.Literal("session.publish-workflow"), input: workflow }),
  Schema.Struct({ kind: Schema.Literal("session.adopt-workflow"), input: Schema.Struct({ workflowId: Id, launchedFrom: WorkflowLaunchBindingSchema }) }),
  Schema.Struct({ kind: Schema.Literal("session.commit-workflow"), input: Schema.Struct({
    workflowId: Id,
    events: Schema.Array(append),
    localRoles: Schema.optionalKey(RoleAssignmentsSchema),
  }) }),
  Schema.Struct({ kind: Schema.Literal("session.publish-subagent"), input: subagent }),
  Schema.Struct({ kind: Schema.Literal("session.create-chat"), input: CreateChatInputSchema }),
  Schema.Struct({ kind: Schema.Literal("session.fork-chat"), sourceSessionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.create-chat-from-context"), sourceSessionId: Schema.String, messages: Schema.Array(ImageReferenceAgentMessageSchema) }),
  Schema.Struct({ kind: Schema.Literal("session.read-batch"), reads: Schema.Array(SessionReadSchema) }),
  Schema.Struct({ kind: Schema.Literal("session.update-lifecycle"), id: Schema.String, lifecycleState: SessionLifecycleStateSchema }),
  Schema.Struct({ kind: Schema.Literal("session.publish-activation"), id: Schema.String, facts: Schema.Array(append) }),
  Schema.Struct({ kind: Schema.Literal("session.update-label"), id: Schema.String, labels: Schema.Struct({ label: Schema.optionalKey(Schema.String), shortLabel: Schema.optionalKey(Schema.String) }), source: Schema.Literals(["user", "generated"]) }),
  Schema.Struct({ kind: Schema.Literal("session.update-chat-metadata"), id: Schema.String, patch: Schema.Struct({ providerConversationId: OptionalString, seedContext: OptionalString }) }),
  Schema.Struct({ kind: Schema.Literal("session.capture-roles"), id: Schema.String, roles: RoleAssignmentsSchema }),
  Schema.Struct({ kind: Schema.Literal("session.capture-profile"), id: Schema.String, authProfileId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.select-profile"), id: Schema.String, authProfileId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.select-profile-roles"), id: Schema.String, authProfileId: Schema.String, roles: RoleAssignmentsSchema, expected: Schema.optionalKey(Schema.Struct({ authProfileId: OptionalString })) }),
  Schema.Struct({ kind: Schema.Literal("session.replace-roles"), id: Schema.String, roles: RoleAssignmentsSchema, overrides: Schema.optionalKey(RoleAssignmentsSchema) }),
  Schema.Struct({ kind: Schema.Literal("session.update-role"), id: Schema.String, roleId: Schema.String, assignment: RoleAssignmentEntrySchema }),
  Schema.Struct({ kind: Schema.Literal("session.remove-role"), id: Schema.String, roleId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.unlink-child"), parentId: Schema.String, childId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.admit-child-deletion"), id: Schema.String, inactiveBefore: Schema.optionalKey(Schema.Number) }),
  Schema.Struct({ kind: Schema.Literal("session.finalize-child-deletion-target"), target: ChildSessionDeletionTargetSchema }),
  Schema.Struct({ kind: Schema.Literal("session.recover-stale") }),
  Schema.Struct({ kind: Schema.Literal("session.defer-recovery"), id: Id, conversationId: Id, owner: Schema.Literals(["idle", "gone"]) }),
  Schema.Struct({ kind: Schema.Literal("session.interrupt-owed"), id: Id }),
  ])
}
const ProjectStateSessionCommandSchema = projectStateSessionCommandSchema(PublishWorkflowInputSchema, PublishSubagentInputSchema, EventStoreAppendSchema)
export type ProjectStateSessionCommand = typeof ProjectStateSessionCommandSchema.Type

/** The existing sessions a command writes or copies. A session that owes
 *  recovery recovers before such a command reads it, so a guard the command
 *  computes from that read stays current. Reads name none: list, detail, and
 *  render append nothing (ARCH-SESSIONS-038). A fork names its source, because it
 *  copies the source's history. The captures a runner start makes name none
 *  either: they run beside a deferred repair (`withoutRepair`), and their own
 *  guard reads settle every other owed recovery. */
export function sessionsWrittenBy(command: ProjectStateSessionCommand): readonly string[] {
  switch (command.kind) {
    case "session.update-lifecycle":
    case "session.publish-activation":
    case "session.update-label":
    case "session.update-chat-metadata":
    case "session.select-profile":
    case "session.replace-roles":
    case "session.update-role":
    case "session.remove-role":
    case "session.admit-child-deletion":
    case "session.interrupt-owed":
      return [command.id]
    case "session.fork-chat":
    case "session.create-chat-from-context":
      return [command.sourceSessionId]
    case "session.unlink-child":
      return [command.parentId, command.childId]
    case "session.adopt-workflow":
      return [command.input.launchedFrom.parentSessionId]
    case "session.publish-workflow":
    case "session.commit-workflow":
    case "session.capture-roles":
    case "session.capture-profile":
    case "session.select-profile-roles":
    case "session.publish-subagent":
    case "session.create-chat":
    case "session.read-batch":
    case "session.finalize-child-deletion-target":
    case "session.recover-stale":
    case "session.defer-recovery":
      return []
  }
}

const SessionReadResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("session.list-metadata.result"), value: CatalogSchema }),
  Schema.Struct({ kind: Schema.Literal("session.list-active.result"), value: CatalogSchema }),
  Schema.Struct({ kind: Schema.Literal("session.list-for-ids.result"), value: CatalogSchema }),
  Schema.Struct({ kind: Schema.Literal("session.read.result"), value: Schema.NullOr(ReplayedSessionSchema) }),
])
type SessionReadResult = typeof SessionReadResultSchema.Type
/** One read of a batch: its result, or the failure that fails only its own callers. */
const SessionReadOutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("read"), result: SessionReadResultSchema }),
  Schema.Struct({ kind: Schema.Literal("failed"), error: StateErrorSchema }),
])
type SessionReadOutcome = typeof SessionReadOutcomeSchema.Type

export const ProjectStateSessionResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("session.adopt-workflow.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.commit-workflow.result"), value: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("stored"), events: Schema.Array(Schema.Struct({
      ...EventStoreAppendSchema.fields, position: Natural, id: Id, seq: Natural,
    })) }),
    Schema.Struct({ kind: Schema.Literal("conflict"), conflict: Schema.Struct({ aggregateId: Id, expectedSeq: Natural, actualSeq: Natural }) }),
  ]) }),
  Schema.Struct({ kind: Schema.Literal("session.publish-workflow.result"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.publish-subagent.result"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.create-chat.result"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.fork-chat.result"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.create-chat-from-context.result"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("session.read-batch.result"), outcomes: Schema.Array(SessionReadOutcomeSchema) }),
  Schema.Struct({ kind: Schema.Literal("session.update-lifecycle.result") }),
  Schema.Struct({ kind: Schema.Literal("session.publish-activation.result") }),
  Schema.Struct({ kind: Schema.Literal("session.update-chat-metadata.result") }),
  Schema.Struct({ kind: Schema.Literal("session.unlink-child.result") }),
  Schema.Struct({ kind: Schema.Literal("session.admit-child-deletion.result"), value: ChildSessionDeletionPlanSchema }),
  Schema.Struct({ kind: Schema.Literal("session.finalize-child-deletion-target.result"), value: Schema.Array(ReturnedNoticeSchema) }),
  Schema.Struct({ kind: Schema.Literal("session.update-label.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.capture-roles.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.capture-profile.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.select-profile.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.select-profile-roles.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.replace-roles.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.update-role.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.remove-role.result"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("session.recover-stale.result"), value: Natural }),
  Schema.Struct({ kind: Schema.Literal("session.defer-recovery.result") }),
  Schema.Struct({ kind: Schema.Literal("session.interrupt-owed.result"), value: Schema.Boolean }),
])
export type ProjectStateSessionResult = typeof ProjectStateSessionResultSchema.Type

export const SessionMetadataChangeSchema: Schema.Codec<SessionMetadataChange> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("changed"), sessionIds: Schema.Array(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("deleted"), sessionId: Schema.String }),
])

const decodeCommand = Schema.decodeUnknownSync(ProjectStateSessionCommandSchema, { onExcessProperty: "error" })
const decodeResult = Schema.decodeUnknownSync(ProjectStateSessionResultSchema, { onExcessProperty: "error" })
const decodeChange = Schema.decodeUnknownSync(SessionMetadataChangeSchema, { onExcessProperty: "error" })

export interface ProjectStateSessionsTransport {
  request(command: ProjectStateSessionCommand): Promise<ProjectStateSessionResult>
  subscribe(listener: (change: SessionMetadataChange) => void): () => void
  /** Stores the content trees of `nodes` in the session before a command
   *  references them. Without it, a command that carries an image refuses. */
  stageContent?(sessionId: string, nodes: readonly SessionContentNodeRow[]): Promise<void>
}

export interface ProjectStateSessionsService {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a session command that the project state Worker received over its channel, decoded again here
  request(value: unknown): Promise<ProjectStateSessionResult>
  subscribe(listener: (change: SessionMetadataChange) => void): () => void
}

/** The session work the state Worker runs beside its session manager. */
interface ProjectStateSessionWork {
  /** Joins the deferred stale-session pass: it settles child runs an
   *  earlier process left open, after the manager has settled the sessions
   *  themselves. */
  readonly recoverOrphanedRuns?: () => Promise<number>
  readonly deferRecovery?: (id: string, owner: "idle" | "gone") => void
  /** Runs a capture that a runner start makes, of a role snapshot or an auth
   *  profile, beside a repair deferred to first use: no conversation history
   *  decides or changes what it writes (`SessionRecoveryGate.withoutRepair`). */
  readonly withoutRepair?: <T>(sessionIds: readonly string[], run: () => Promise<T>) => Promise<T>
  /** A person's interrupt of a session that no executor holds, which a
   *  successor may owe its continuation (`recordOwedPersonInterrupt`):
   *  whether it recorded the person's turn end over the planned cut. */
  readonly interruptOwed?: (sessionId: string) => Promise<boolean>
  /** Resolves the images that a command carries as references. Without it,
   *  a command that carries an image refuses. */
  readonly content?: Pick<AsyncEventStateReadSurface, "readSessionContentText">
}

/** A session manager and the session work the state Worker owns beside it. */
export interface ProjectStateSessionManager extends SessionManager, DeferredRecovery {
  /** Records, through the state Worker's conversation writer, a person's
   *  interrupt of a session that no executor holds and a successor owes its
   *  continuation, and retires the session's row. Whether it recorded one. */
  interruptOwed(sessionId: string): Promise<boolean>
}

/** Validates state-worker commands before invoking the sole durable session
 *  manager and the session work the state Worker runs beside it. */
export function createProjectStateSessionsService(manager: SessionManager, work: ProjectStateSessionWork = {}): ProjectStateSessionsService {
  const { recoverOrphanedRuns, withoutRepair = (_sessionIds, run) => run() } = work
  const content = work.content ?? {}
  async function inlineMessages(sessionId: string, messages: readonly ImageReferenceMessage[]): Promise<ConversationMessage[]> {
    return Promise.all(messages.map(async (message) => persistedToConversationMessage(await inlineMessage(sessionId, message))))
  }
  async function inlineMessage(sessionId: string, message: ImageReferenceMessage): Promise<PersistedMessage> {
    if (message.kind === "user") {
      if (typeof message.content === "string") return { ...message, content: message.content }
      return { ...message, content: await readStoredImages(content, sessionId, message.content) }
    }
    if (message.kind === "toolResult") return { ...message, content: await readStoredImages(content, sessionId, message.content) }
    return message
  }
  async function inlineInput(sessionId: string, input: typeof ImageReferenceChatInputSchema.Type): Promise<ChatInput> {
    const { attachments, ...rest } = input
    if (!attachments) return rest
    return { ...rest, attachments: await Promise.all(attachments.map((attachment) => readStoredAttachment(content, sessionId, attachment))) }
  }
  async function read(command: SessionRead): Promise<SessionReadResult> {
    switch (command.kind) {
      case "session.list-metadata": return { kind: "session.list-metadata.result", value: await manager.listMetadata() }
      case "session.list-active": return { kind: "session.list-active.result", value: await manager.listActive() }
      case "session.list-for-ids": return { kind: "session.list-for-ids.result", value: await manager.listForIds(command.ids) }
      case "session.read": return { kind: "session.read.result", value: await manager.read(command.id) }
    }
  }
  return {
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a session command that the project state Worker received over its channel, decoded again here
    async request(value: unknown): Promise<ProjectStateSessionResult> {
      const command = decodeCommand(value)
      switch (command.kind) {
        case "session.adopt-workflow": return { kind: "session.adopt-workflow.result", value: await manager.adoptWorkflow(command.input) }
        case "session.commit-workflow": return { kind: "session.commit-workflow.result", value: await manager.commitWorkflow(command.input) }
        case "session.publish-workflow": {
          return {
            kind: "session.publish-workflow.result",
            value: await manager.publishWorkflow(command.input),
          }
        }
        case "session.publish-subagent": {
          const { forkHistory, assignment, ...input } = command.input
          const sender = input.launchedFrom.parentSessionId
          return {
            kind: "session.publish-subagent.result",
            value: await manager.publishSubagent({
              ...input,
              assignment: typeof assignment === "string" ? assignment : await inlineInput(sender, assignment),
              ...(forkHistory ? { forkHistory: await inlineMessages(sender, forkHistory) } : {}),
            }),
          }
        }
        case "session.create-chat": return { kind: "session.create-chat.result", value: await manager.createChat(command.input) }
        case "session.fork-chat": return { kind: "session.fork-chat.result", value: await manager.forkChat(command.sourceSessionId) }
        case "session.create-chat-from-context": return {
          kind: "session.create-chat-from-context.result",
          value: await manager.createChatFromContext(command.sourceSessionId, await inlineMessages(command.sourceSessionId, command.messages)),
        }
        case "session.read-batch": {
          // One after another, as separate requests were served: concurrent
          // catalog reads can order sessions of one timestamp differently.
          const outcomes: SessionReadOutcome[] = []
          for (const each of command.reads) {
            outcomes.push(await read(each).then(
              (result): SessionReadOutcome => ({ kind: "read", result }),
              (error: unknown): SessionReadOutcome => ({ kind: "failed", error: toStateError(error) }),
            ))
          }
          return { kind: "session.read-batch.result", outcomes }
        }
        case "session.update-lifecycle": await manager.updateLifecycleState(command.id, command.lifecycleState); return { kind: "session.update-lifecycle.result" }
        case "session.publish-activation": await manager.publishActivation(command.id, command.facts); return { kind: "session.publish-activation.result" }
        case "session.update-label": return { kind: "session.update-label.result", value: await manager.updateLabel(command.id, command.labels, command.source) }
        case "session.update-chat-metadata": await manager.updateChatMetadata(command.id, command.patch); return { kind: "session.update-chat-metadata.result" }
        case "session.capture-roles": return { kind: "session.capture-roles.result", value: await withoutRepair([command.id], () => manager.captureRolesIfAbsent(command.id, command.roles)) }
        case "session.capture-profile": return { kind: "session.capture-profile.result", value: await withoutRepair([command.id], () => manager.captureAuthProfileIfAbsent(command.id, command.authProfileId)) }
        case "session.select-profile": return { kind: "session.select-profile.result", value: await manager.selectAuthProfile(command.id, command.authProfileId) }
        case "session.select-profile-roles": return { kind: "session.select-profile-roles.result", value: await withoutRepair([command.id], () => manager.selectAuthProfileWithRoleSnapshot(command.id, command.authProfileId, command.roles, command.expected === undefined ? undefined : { authProfileId: command.expected.authProfileId })) }
        case "session.replace-roles": return { kind: "session.replace-roles.result", value: await manager.replaceRoleSnapshot(command.id, command.roles, command.overrides) }
        case "session.update-role": return { kind: "session.update-role.result", value: await manager.updateRoleAssignment(command.id, command.roleId, command.assignment) }
        case "session.remove-role": return { kind: "session.remove-role.result", value: await manager.removeRoleAssignment(command.id, command.roleId) }
        case "session.unlink-child": await manager.unlinkChild(command.parentId, command.childId); return { kind: "session.unlink-child.result" }
        case "session.admit-child-deletion": {
          return {
            kind: "session.admit-child-deletion.result",
            value: await manager.admitDeletion(command.id, command.inactiveBefore),
          }
        }
        case "session.finalize-child-deletion-target": {
          return { kind: "session.finalize-child-deletion-target.result", value: await manager.finalizeDeletionTarget(command.target) }
        }
        case "session.recover-stale": {
          const sessions = await manager.recoverStaleSessions()
          return { kind: "session.recover-stale.result", value: sessions + (await recoverOrphanedRuns?.() ?? 0) }
        }
        case "session.defer-recovery": {
          if (!work.deferRecovery) throw new Error("This state Worker has no session recovery gate")
          work.deferRecovery(command.id, command.owner)
          return { kind: "session.defer-recovery.result" }
        }
        case "session.interrupt-owed": {
          if (!work.interruptOwed) throw new Error("This state Worker records no person's interrupt of an owed session")
          return { kind: "session.interrupt-owed.result", value: await work.interruptOwed(command.id) }
        }
      }
    },
    subscribe(listener: (change: SessionMetadataChange) => void): () => void {
      return manager.subscribe((change) => listener(decodeChange(change)))
    },
  }
}

type ImageReferenceMessage = typeof ImageReferenceAgentMessageSchema.Type
type PersistedMessage = Parameters<typeof persistedToConversationMessage>[0]

/** The message with each user and toolResult image a reference, whose
 *  nodes this adds to `nodes`. */
function referenceMessage(message: ConversationMessage, nodes: SessionContentNodeRow[]): ImageReferenceMessage {
  const content = message.kind === "user" && typeof message.content !== "string" ? planStoredImages(message.content, nodes)
    : message.kind === "toolResult" ? planStoredImages(message.content, nodes)
    : message.content
  return decodeImageReferenceMessage({ ...message, content })
}

const decodeImageReferenceMessage = Schema.decodeUnknownSync(ImageReferenceAgentMessageSchema, { onExcessProperty: "error" })

/** The input with each attachment a reference, whose nodes this adds to `nodes`. */
function referenceInput(input: ChatInputLike, nodes: SessionContentNodeRow[]): string | typeof ImageReferenceChatInputSchema.Type {
  if (typeof input === "string") return input
  const { attachments, ...rest } = input
  if (!attachments?.length) return rest
  return { ...rest, attachments: attachments.map((attachment) => {
    const planned = planStoredAttachment(attachment)
    nodes.push(...planned.nodes)
    return planned.stored
  }) }
}

/** Equal reads ask one question, so a batch asks it once. A `session.list-for-ids`
 *  keeps its own id list: the manager orders sessions of one timestamp by the
 *  order of the ids it receives. */
function readKey(read: SessionRead): string {
  return JSON.stringify(read)
}

/** Creates a stateless SessionManager proxy over the state worker session port.
 *  The reads issued in one tick travel as one request, sent at the next
 *  microtask or before the next write, whichever comes first, so a write
 *  never overtakes a read issued before it and a read issued after a write
 *  sees it. */
export function createProjectStateSessionManager(transport: ProjectStateSessionsTransport): ProjectStateSessionManager {
  const readBatch = createMicrotaskBatch(async (reads: readonly SessionRead[]) => {
    const distinct = new Map(reads.map((read) => [readKey(read), read]))
    const result = await send({ kind: "session.read-batch", reads: [...distinct.values()] })
    if (result.kind !== "session.read-batch.result") throw new Error(`Unexpected session result: ${result.kind}`)
    const { outcomes } = result
    const outcomeOf = new Map([...distinct.keys()].map((key, index) => [key, outcomes[index]]))
    return new Map(reads.flatMap((read) => {
      const outcome = outcomeOf.get(readKey(read))
      return outcome ? [[read, outcome] as const] : []
    }))
  })

  async function send(command: ProjectStateSessionCommand): Promise<ProjectStateSessionResult> {
    return decodeResult(await transport.request(command))
  }
  function request(command: ProjectStateSessionCommand): Promise<ProjectStateSessionResult> {
    readBatch.flush()
    return send(command)
  }
  async function readSession(read: SessionRead): Promise<SessionReadResult> {
    const outcome = await readBatch(read)
    if (outcome.kind === "failed") throw fromStateError(outcome.error)
    return outcome.result
  }
  async function stringValue(command: ProjectStateSessionCommand, kind: Extract<ProjectStateSessionResult, { value: string }>["kind"]): Promise<string> {
    const result = await request(command)
    if (result.kind !== kind || !("value" in result)) throw new Error(`Unexpected session result: ${result.kind}`)
    return result.value
  }
  async function booleanValue(command: ProjectStateSessionCommand, kind: Extract<ProjectStateSessionResult, { value: boolean }>["kind"]): Promise<boolean> {
    const result = await request(command)
    if (result.kind !== kind || !("value" in result)) throw new Error(`Unexpected session result: ${result.kind}`)
    return result.value
  }
  async function catalogValue(command: SessionRead, kind: "session.list-metadata.result" | "session.list-active.result" | "session.list-for-ids.result") {
    const result = await readSession(command)
    if (result.kind !== kind) throw new Error(`Unexpected session result: ${result.kind}`)
    return result.value
  }
  async function done(command: ProjectStateSessionCommand, kind: ProjectStateSessionResult["kind"]): Promise<void> {
    const result = await request(command)
    if (result.kind !== kind) throw new Error(`Unexpected session result: ${result.kind}`)
  }
  /** The images of a command as references in the sender's content tree,
   *  which this stores there first. Images that the sender's history holds
   *  are present already, so they cost a probe and no transfer. */
  async function stageImages<T>(sessionId: string, plan: (nodes: SessionContentNodeRow[]) => T): Promise<T> {
    const nodes: SessionContentNodeRow[] = []
    const planned = plan(nodes)
    if (nodes.length === 0) return planned
    if (!transport.stageContent) throw new Error("This session port cannot carry images")
    await transport.stageContent(sessionId, nodes)
    return planned
  }
  async function publishSubagent(input: Parameters<SessionManager["publishSubagent"]>[0]): Promise<string> {
    const conversationId = input.launchedFrom.conversationId
    if (!conversationId) throw new Error("Subagent publication requires the dispatching conversation id")
    const { forkHistory, assignment, ...rest } = input
    const references = await stageImages(input.launchedFrom.parentSessionId, (nodes) => ({
      assignment: referenceInput(assignment, nodes),
      ...(forkHistory ? { forkHistory: forkHistory.map((message) => referenceMessage(message, nodes)) } : {}),
    }))
    return stringValue({
      kind: "session.publish-subagent",
      input: { ...rest, ...references, launchedFrom: { ...input.launchedFrom, conversationId } },
    }, "session.publish-subagent.result")
  }
  return {
    allocateId: generateSessionId,
    publishWorkflow: (input) => stringValue({ kind: "session.publish-workflow", input }, "session.publish-workflow.result"),
    adoptWorkflow: (input) => booleanValue({ kind: "session.adopt-workflow", input }, "session.adopt-workflow.result"),
    async commitWorkflow(input) {
      const result = await request({ kind: "session.commit-workflow", input })
      if (result.kind !== "session.commit-workflow.result") throw new Error(`Unexpected session result: ${result.kind}`)
      return result.value
    },
    publishSubagent,
    createChat: (input) => stringValue({ kind: "session.create-chat", input }, "session.create-chat.result"),
    forkChat: (sourceSessionId) => stringValue({ kind: "session.fork-chat", sourceSessionId }, "session.fork-chat.result"),
    createChatFromContext: async (sourceSessionId, messages) => stringValue({
      kind: "session.create-chat-from-context",
      sourceSessionId,
      messages: await stageImages(sourceSessionId, (nodes) => messages.map((message) => referenceMessage(message, nodes))),
    }, "session.create-chat-from-context.result"),
    listMetadata: () => catalogValue({ kind: "session.list-metadata" }, "session.list-metadata.result"),
    listActive: () => catalogValue({ kind: "session.list-active" }, "session.list-active.result"),
    listForIds: (ids) => catalogValue({ kind: "session.list-for-ids", ids }, "session.list-for-ids.result"),
    async read(id) {
      const result = await readSession({ kind: "session.read", id })
      if (result.kind !== "session.read.result") throw new Error(`Unexpected session result: ${result.kind}`)
      return result.value
    },
    updateLifecycleState: (id, lifecycleState) => done({ kind: "session.update-lifecycle", id, lifecycleState }, "session.update-lifecycle.result"),
    publishActivation: (id, facts) => done({ kind: "session.publish-activation", id, facts }, "session.publish-activation.result"),
    updateLabel: (id, labels, source) => booleanValue({ kind: "session.update-label", id, labels, source }, "session.update-label.result"),
    updateChatMetadata: (id, patch) => done({ kind: "session.update-chat-metadata", id, patch }, "session.update-chat-metadata.result"),
    captureRolesIfAbsent: (id, roles) => booleanValue({ kind: "session.capture-roles", id, roles }, "session.capture-roles.result"),
    captureAuthProfileIfAbsent: (id, authProfileId) => booleanValue({ kind: "session.capture-profile", id, authProfileId }, "session.capture-profile.result"),
    selectAuthProfile: (id, authProfileId) => booleanValue({ kind: "session.select-profile", id, authProfileId }, "session.select-profile.result"),
    selectAuthProfileWithRoleSnapshot: (id, authProfileId, roles, expected) => booleanValue({ kind: "session.select-profile-roles", id, authProfileId, roles, ...(expected === undefined ? {} : { expected }) }, "session.select-profile-roles.result"),
    replaceRoleSnapshot: (id, roles, overrides) => booleanValue({ kind: "session.replace-roles", id, roles, ...(overrides ? { overrides } : {}) }, "session.replace-roles.result"),
    updateRoleAssignment: (id, roleId, assignment) => booleanValue({ kind: "session.update-role", id, roleId, assignment }, "session.update-role.result"),
    removeRoleAssignment: (id, roleId) => booleanValue({ kind: "session.remove-role", id, roleId }, "session.remove-role.result"),
    unlinkChild: (parentId, childId) => done({ kind: "session.unlink-child", parentId, childId }, "session.unlink-child.result"),
    async admitDeletion(id, inactiveBefore) {
      const result = await request({ kind: "session.admit-child-deletion", id, ...(inactiveBefore === undefined ? {} : { inactiveBefore }) })
      if (result.kind !== "session.admit-child-deletion.result") throw new Error(`Unexpected session result: ${result.kind}`)
      return result.value
    },
    async finalizeDeletionTarget(target: ChildSessionDeletionTarget) {
      const result = await request({ kind: "session.finalize-child-deletion-target", target })
      if (result.kind !== "session.finalize-child-deletion-target.result") throw new Error(`Unexpected session result: ${result.kind}`)
      return result.value
    },
    async recoverStaleSessions() {
      const result = await request({ kind: "session.recover-stale" })
      if (result.kind !== "session.recover-stale.result") throw new Error(`Unexpected session result: ${result.kind}`)
      return result.value
    },
    interruptOwed: (id) => booleanValue({ kind: "session.interrupt-owed", id }, "session.interrupt-owed.result"),
    deferRecovery: (id, conversationId, owner) => done({ kind: "session.defer-recovery", id, conversationId, owner }, "session.defer-recovery.result"),
    subscribe(listener) {
      return transport.subscribe((change) => listener(decodeChange(change)))
    },
  }
}
