import { canonicalDirectory } from "../../../../infra/platform/files/directory-authorities.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { errorDetail, errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { AsyncEventStateReadSurface, EventStoreAppend, GuardedEventStoreAppend } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { startupTrace } from "../../../../infra/diagnostics/startup-trace.js"
import type { WorkflowSessionFact } from "../../../../workflows/vm/facts/session-facts.js"
import { workflowAggregateId, type WorkflowCapabilityBoundary } from "../../../../workflows/run/run-facts.js"
import { workflowRunOwner } from "../../../module-contract/module-catalog.js"
import { hostedWorkflowPut } from "../hosted-workflow-cell.js"
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import { chatInputContent, type ChatInputLike } from "../../../../infra/substrate/events/chat-input.js"
import { createConversationMessageEntries } from "../../conversation/tree/conversation-message-entry.js"
import { ConversationTreeStorage } from "../../conversation/tree/conversation-tree-storage.js"
import { prepareChildExecutionOwner } from "./child-execution-owner.js"
import type { SessionLaunchedFrom } from "../../metadata/catalog/session-catalog-types.js"
import { sessionDisplayName, type RoleSettings as RoleAssignments, type Session } from "../../metadata/schemas.js"
import { recordedExecutionCwd } from "../../metadata/session-execution-directory.js"
import { buildSessionAuthProfileSelectedFact, buildSessionChildLinkedFact, buildSessionCreatedFact, buildSessionRolesSnapshottedFact } from "../../metadata/session-metadata-facts.js"
import { buildSessionMetadataAppend, type createSessionMetadataStore } from "../../metadata/catalog/session-metadata-store.js"
import { readInheritedCheckpointIntent } from "../../conversation-records/conversation-checkpoint.js"
import { parseSessionIntentInheritedFact } from "../../persistence/conversation-checkpoint-facts.js"
import { WorkflowParentRefusal } from "./publication-refusals.js"

const MAX_SUBAGENT_DEPTH = 3
const log = Log.create({ service: "child-session-publication" })

/** The parent chat call that owns a published workflow (ARCH-WORKFLOWS-015): every
 *  workflow publishes under one chat conversation and one tool call of it. */
export interface WorkflowLaunchBinding extends SessionLaunchedFrom {
  readonly conversationId: string
  readonly toolUseId: string
}

/** Complete workflow creation material passed through the state-worker boundary. */
export interface WorkflowPublication {
  /** A served host reserved this fresh run before publication. Its duty
   *  starts in the registration transaction, not in a subsequent write. */
  readonly host?: "fresh-served"
  readonly id: string
  readonly description: string
  /** The short title the launch gave. Registration stores it as the run's
   *  name, so Flywheel generates no name for this run. */
  readonly summary?: string
  readonly workflowDefinitionId: string
  readonly executionCwd?: string
  readonly launchedFrom: WorkflowLaunchBinding
  /** The launching agent's capability boundary, which registration records for every later start of the run. */
  readonly capabilityBoundary?: WorkflowCapabilityBoundary
  readonly initialRoles: RoleAssignments
  readonly authProfileId?: string
  readonly facts: readonly WorkflowSessionFact[]
}

/** Expected next sequence for one session aggregate in an atomic publication. */
interface SessionSequenceGuard {
  readonly sessionId: string
  readonly expectedSeq: number
}

/** Child-owned events plus every session aggregate that must remain unchanged. */
export interface ChildSessionPublicationInput {
  readonly childSessionId: string
  readonly events: readonly GuardedEventStoreAppend[]
  readonly sessionGuards: readonly SessionSequenceGuard[]
}

/**
 * Validates one atomic child publication and applies each session aggregate
 * sequence fence. Child-owned sibling aggregates retain their own guards.
 */
export function prepareChildSessionPublication(input: ChildSessionPublicationInput): readonly GuardedEventStoreAppend[] {
  if (input.childSessionId.length === 0) throw new Error("Child session publication requires a child session id")
  const guards = new Map<string, number>()
  for (const guard of input.sessionGuards) {
    if (guard.sessionId.length === 0 || !Number.isSafeInteger(guard.expectedSeq) || guard.expectedSeq < 0) {
      throw new Error("Child session publication received an invalid session sequence guard")
    }
    if (guards.has(guard.sessionId)) throw new Error(`Child session publication has duplicate guard for ${guard.sessionId}`)
    guards.set(guard.sessionId, guard.expectedSeq)
  }
  if (!guards.has(input.childSessionId)) {
    throw new Error(`Child session publication is missing its child guard for ${input.childSessionId}`)
  }

  const guardedIndexes = new Map<number, number>()
  for (const [sessionId, expectedSeq] of guards) {
    const aggregateId = `session:${sessionId}`
    const index = input.events.findIndex((event) => event.sessionId === sessionId && event.aggregateId === aggregateId)
    if (index < 0) throw new Error(`Child session publication has no metadata event for ${sessionId}`)
    const existing = input.events[index]?.expectedSeq
    if (existing !== undefined && existing !== expectedSeq) {
      throw new Error(`Child session publication guard for ${sessionId} conflicts with the prepared event`)
    }
    guardedIndexes.set(index, expectedSeq)
  }

  return input.events.map((event, index) => {
    if (event.sessionId === input.childSessionId) {
      if (event.aggregateId.startsWith("session:") && event.aggregateId !== `session:${input.childSessionId}`) {
        throw new Error(`Child session publication event ${event.type} targets another session aggregate`)
      }
    } else {
      const expectedAggregate = `session:${event.sessionId}`
      const guardedCompanion = event.aggregateId.startsWith("conversation:") && event.expectedSeq !== undefined
      if (!guards.has(event.sessionId) || (!guardedCompanion && event.aggregateId !== expectedAggregate)) {
        throw new Error(`Child session publication event ${event.type} has unrelated identity ${event.sessionId}`)
      }
    }
    const expectedSeq = guardedIndexes.get(index)
    return expectedSeq === undefined ? event : { ...event, expectedSeq }
  })
}

/** Complete subagent creation material. The subagents module builds and
 *  validates the child-owned facts. They target `session:<id>`; the guarded
 *  creation fact proves that aggregate was empty before the atomic
 *  publication. */
export interface SubagentSessionPublication {
  id: string
  conversationId: string
  description: string
  /** The child's canonical directory, which its launch checked in the parent's execution environment, so it can be
   *  absent from the project's computer. Without it, the child takes the parent's recorded directory. */
  executionCwd?: string
  launchedFrom: SessionLaunchedFrom & { toolUseId: string }
  initialRoles: RoleAssignments
  authProfileId?: string
  runBinding: GuardedEventStoreAppend
  promptFact: GuardedEventStoreAppend
  /** The parent conversation that a fork starts from. */
  forkHistory?: readonly ConversationMessage[]
  /** The words of the launching call that the child works on, with the
   *  images that the call forwarded. The child's conversation starts with
   *  them as a message from the parent. */
  assignment: ChatInputLike
  /** The approved intent that the parent inherited, which the child inherits
   *  when the parent's own checkpoint holds none (PI-AGENT-092). */
  inheritedIntent?: string
  /** The words of the person that the parent selected, which the assignment
   *  message carries beside its text (PI-AGENT-187). */
  personWords?: string
}

interface ChildSessionPublicationPorts {
  readonly stateDir: ProjectStateDir
  readonly executionCwd: string
  readonly reader: AsyncEventStateReadSurface
  readonly metadata: Pick<ReturnType<typeof createSessionMetadataStore>, "read" | "readOrThrow" | "allocateId">
  readonly blocksLaunch: (sessionId: string) => Promise<boolean>
  /** The manager's guarded append, which fences every parent aggregate. */
  readonly append: (
    childSessionId: string,
    parentSessionIds: readonly string[],
    prepareEvents: () => Promise<readonly EventStoreAppend[]>,
    operation: string,
    childConflictMessage: string,
  ) => Promise<void>
  readonly notifyChanged: (sessionIds: readonly string[]) => void
  readonly appendWorkflow: (workflowId: string, parentSessionId: string, events: readonly GuardedEventStoreAppend[]) => Promise<void>
}

export interface ChildSessionPublisher {
  workflow(input: WorkflowPublication): Promise<string>
  subagent(input: SubagentSessionPublication): Promise<string>
}

/** Prepares and publishes each child kind under SessionManager's structural
 *  mutation fence. The manager keeps that fence, the guarded append, and
 *  notification; this module owns what a child's publication contains and
 *  which parent admits it. */
export function createChildSessionPublication(ports: ChildSessionPublicationPorts): ChildSessionPublisher {
  const { metadata, stateDir } = ports

  /** Prepares the child's owner directory before the atomic append. An abort
   *  removes the directory only when this publication created it. */
  async function publish(
    child: { readonly id: string; readonly parentId: string; readonly now: string },
    operation: string,
    childConflictMessage: string,
    events: () => Promise<readonly EventStoreAppend[]>,
  ): Promise<string> {
    const { id, parentId, now } = child
    const owner = prepareChildExecutionOwner(id, stateDir)
    try {
      await ports.append(id, [parentId], async () => [
        ...await events(),
        buildSessionMetadataAppend(parentId, buildSessionChildLinkedFact(id, now), Date.parse(now)),
      ], operation, childConflictMessage)
    } catch (error) {
      owner.rollback()
      throw error
    }
    try {
      ports.notifyChanged([id, parentId])
    } catch (error) {
      // The append is committed. A subscriber failure cannot turn it into an abort.
      log.warn("committed child publication notification failed", { sessionId: id, parentSessionId: parentId, error: errorMessage(error), errorDetail: errorDetail(error) })
    }
    return id
  }

  async function workflow(input: WorkflowPublication): Promise<string> {
    if (await ports.reader.aggregateSeq(workflowAggregateId(input.id)) >= 0) throw new Error(`Workflow already exists: ${input.id}`)
    const parentId = input.launchedFrom.parentSessionId
    if (await ports.blocksLaunch(parentId)) {
      throw new Error(`Cannot publish a workflow below session ${parentId} while deletion is in progress`)
    }
    // ARCH-WORKFLOWS-015, PI-INTERACTION-022: a workflow's owner is a chat. This boundary owns the rule, so
    // no publisher can create an orphan or a workflow below a workflow. A
    // session's kind and conversation never change, so this read needs no guard.
    const parent = await metadata.read(parentId)
    if (parent?.kind !== "chat" || parent.conversationId !== input.launchedFrom.conversationId) {
      throw new WorkflowParentRefusal(`Workflow parent ${parentId} is not the host-attested chat conversation`)
    }
    const now = new Date().toISOString()
    const timestamp = Date.parse(now)
    const facts = workflowRunOwner().registration(input,
      canonicalDirectory(input.executionCwd ?? recordedExecutionCwd(parent, ports.executionCwd), "workflow execution directory"), now)
    const childEvents: EventStoreAppend[] = facts.map((fact, index) => ({
      aggregateId: workflowAggregateId(input.id),
      type: fact.type,
      version: fact.version,
      timestamp,
      actor: fact.actor,
      sessionId: input.id,
      payload: fact.payload,
      ...(index === 0 ? {
        expectedSeq: 0,
        ...(input.host === "fresh-served" ? { inFlight: [hostedWorkflowPut] } : {}),
      } : {}),
    }))
    await ports.appendWorkflow(input.id, parentId, childEvents)
    try { ports.notifyChanged([parentId]) } catch (error) {
      log.warn("committed workflow publication notification failed", { workflowId: input.id, parentSessionId: parentId, error: errorMessage(error) })
    }
    startupTrace("workflow aggregate publication persisted")
    return input.id
  }

  /** Counts the subagents above a new child, refusing past the depth limit. */
  async function subagentDepth(parentSessionId: string): Promise<number> {
    let depth = 1
    let ancestor = await metadata.readOrThrow(parentSessionId)
    while (ancestor.kind === "subagent") {
      depth += 1
      if (depth > MAX_SUBAGENT_DEPTH) throw new Error(`Subagent depth ${depth} exceeds the maximum depth ${MAX_SUBAGENT_DEPTH}`)
      ancestor = await metadata.readOrThrow(ancestor.launchedFrom.parentSessionId)
    }
    return depth
  }

  async function subagent(input: SubagentSessionPublication): Promise<string> {
    if (input.runBinding.sessionId !== input.id) {
      throw new Error(`Subagent run binding session ${input.runBinding.sessionId} does not match child session ${input.id}`)
    }
    if (input.runBinding.aggregateId !== `session:${input.id}`) {
      throw new Error(`Subagent run binding aggregate ${input.runBinding.aggregateId} does not belong to child session ${input.id}`)
    }
    if (input.promptFact.sessionId !== input.id || input.promptFact.aggregateId !== `session:${input.id}`) {
      throw new Error(`Subagent prompt fact does not belong to child session ${input.id}`)
    }
    if (await metadata.read(input.id)) throw new Error(`Session already exists: ${input.id}`)
    const parentId = input.launchedFrom.parentSessionId
    if (await ports.blocksLaunch(parentId)) throw new Error(`Cannot launch a subagent below session ${parentId} while deletion is in progress`)
    const parent = await metadata.readOrThrow(parentId)
    await subagentDepth(parentId)

    const now = new Date().toISOString()
    const timestamp = Date.parse(now)
    const sessionData: Session = {
      name: input.description,
      label: input.description,
      lastUpdated: now,
      createdAt: now,
      activatedAt: now,
      lifecycleState: "active",
      executionCwd: input.executionCwd ?? canonicalDirectory(recordedExecutionCwd(parent, ports.executionCwd), "session execution directory"),
      launchedFrom: {
        parentSessionId: input.launchedFrom.parentSessionId,
        toolUseId: input.launchedFrom.toolUseId,
        ...(input.launchedFrom.conversationId !== undefined ? { conversationId: input.launchedFrom.conversationId } : {}),
        ...(input.launchedFrom.description !== undefined ? { description: input.launchedFrom.description } : {}),
      },
      kind: "subagent",
      command: "subagent",
      conversationId: input.conversationId,
      ...(input.authProfileId !== undefined ? { authProfileId: input.authProfileId } : {}),
    }
    const assignment: ConversationMessage = {
      kind: "user",
      content: chatInputContent(input.assignment),
      producer: { kind: "launch", sessionId: parentId, toolUseId: input.launchedFrom.toolUseId, name: sessionDisplayName({ id: parentId, session: parent }), ...(input.personWords === undefined ? {} : { personWords: input.personWords }) },
    }
    const inheritedIntent = (input.launchedFrom.conversationId === undefined ? undefined
      : await readInheritedCheckpointIntent(ports.reader, parentId, input.launchedFrom.conversationId))
      ?? input.inheritedIntent
    const initialEntries = await createConversationMessageEntries([...input.forkHistory ?? [], assignment], null, () => metadata.allocateId(), () => now)
    const conversationEvents = ConversationTreeStorage.prepareCreateWithEntries({ conversationId: input.conversationId, sessionId: input.id, createdAt: now, entries: initialEntries })
    return publish({ id: input.id, parentId, now }, "subagent publication", "subagent publication destination changed before publication", async () => [
      ...conversationEvents,
      { ...buildSessionMetadataAppend(input.id, buildSessionCreatedFact(sessionData), timestamp), expectedSeq: 0 },
      ...(input.authProfileId !== undefined
        ? [buildSessionMetadataAppend(input.id, buildSessionAuthProfileSelectedFact(input.authProfileId), timestamp)]
        : []),
      buildSessionMetadataAppend(input.id, buildSessionRolesSnapshottedFact({}, now, input.initialRoles), timestamp),
      ...(inheritedIntent === undefined ? [] : [{
        aggregateId: `session:${input.id}`, sessionId: input.id, timestamp,
        ...parseSessionIntentInheritedFact({ type: "session.intent.inherited", version: 1, actor: "flywheel", payload: { intent: inheritedIntent } }),
      }]),
      input.runBinding,
      input.promptFact,
    ])
  }

  return { workflow, subagent }
}
