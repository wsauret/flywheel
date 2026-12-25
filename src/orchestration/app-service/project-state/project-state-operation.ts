import type { EventStoreWriteItem, FactQuery, FoldEvidenceRequest } from "../../../infra/substrate/store/event-store-types.js"
import type { SessionContentNodeRow, SessionContentReference } from "../../../infra/substrate/session-content.js"
import type { ToolContentReference } from "../../../infra/substrate/runtime-facts/tool-content.js"
import type { StaleHeldNode } from "../../session/persistence/storage/staged-content-sweep.js"
import type { ProjectStateSessionCommand } from "./project-state-sessions.js"

/** The operations a project state client asks of the state Worker and the read
 *  Worker, in their canonical in-memory shape. The request codec and the
 *  payload codec both read them, so they live below both. */

interface ProjectStateFactPageRequest {
  readonly kind: "facts.page"
  readonly query: FactQuery
  readonly upperPosition?: number
  readonly content?: "eager" | "deferred"
  readonly afterPosition?: number
  readonly maxRows: number
  readonly maxBytes: number
  readonly tolerant?: boolean
  /** Asks for the fold evidence of `query` with the page (ARCH-SUBSTRATE-046). */
  readonly evidence?: FoldEvidenceRequest
}

export interface ProjectStateContentReference {
  readonly sessionId: string
  readonly reference: ToolContentReference
  readonly fact: {
    readonly eventType: string
    readonly eventPosition: number
    readonly aggregateId: string
  }
}

export type ProjectStateControlOperation =
  | { readonly kind: "position.capture" }
  | { readonly kind: "facts.latest-position"; readonly type: string }
  | { readonly kind: "facts.latest-payload"; readonly aggregateId: string; readonly type: string }
  | { readonly kind: "facts.latest-by-types"; readonly aggregateId: string; readonly types: readonly string[] }
  | { readonly kind: "facts.slice"; readonly query: FactQuery; readonly tolerant?: boolean; readonly maxRows: number; readonly maxBytes: number }
  | { readonly kind: "in-flight.read"; readonly sessionId: string; readonly kinds: readonly string[]; readonly keyPrefix?: string }
  | { readonly kind: "in-flight.sessions"; readonly inFlightKind: string }
  | { readonly kind: "in-flight.profile"; readonly inFlightKind: string; readonly profileId: string }
  | { readonly kind: "aggregate.count"; readonly aggregateId: string }
  | { readonly kind: "aggregate.sequence"; readonly aggregateId: string }
  | ProjectStateFactPageRequest
  | { readonly kind: "content.page"; readonly references: readonly ProjectStateContentReference[]; readonly offset?: number; readonly maxRows: number; readonly maxBytes: number }
  | { readonly kind: "content.stage"; readonly sessionId: string; readonly nodes: readonly SessionContentNodeRow[] }
  /** Reads the named nodes of one session in order. The answer holds the
   *  nodes that fit `maxBytes`, and the index of the first node it does not
   *  hold, so a reader can fetch a whole tree a level at a time. */
  | { readonly kind: "content.node"; readonly sessionId: string; readonly sha256s: readonly string[]; readonly maxBytes: number }
  /** Names those of the given nodes that the session stores and that no sweep
   *  can remove, so a stager need not send them. */
  | { readonly kind: "content.proven"; readonly sessionId: string; readonly sha256s: readonly string[] }
  | { readonly kind: "content.range"; readonly sessionId: string; readonly reference: SessionContentReference; readonly offset: number; readonly length: number; readonly maxBytes: number }
  | { readonly kind: "append"; readonly item: EventStoreWriteItem }
  | { readonly kind: "append.batch"; readonly items: readonly EventStoreWriteItem[] }
  | { readonly kind: "maintenance.prune"; readonly aggregateId: string; readonly eventType: string }
  | { readonly kind: "maintenance.prune-keyed"; readonly aggregateId: string; readonly eventType: string; readonly payloadKey: string }
  /** Idle reclaim's store upkeep, which the sole writer runs in bounded
   *  steps: rows of the named deleted sessions, one page of superseded rows of
   *  one family, or one incremental-vacuum step. */
  | { readonly kind: "maintenance.erase-deleted"; readonly sessionIds: readonly string[] }
  | { readonly kind: "maintenance.prune-superseded"; readonly eventType: string; readonly positions: readonly number[] }
  | { readonly kind: "maintenance.incremental-vacuum"; readonly pages: number }
  /** Idle reclaim's sweep of staged content: who can still name what it
   *  staged, and the removal of one page of planned nodes. */
  | { readonly kind: "maintenance.live-stagers" }
  | { readonly kind: "maintenance.remove-staged"; readonly nodes: readonly StaleHeldNode[] }
  /** Idle reclaim's move of inline prompt text to the shared text store: one
   *  page of planned facts, and the end of the search through `examined`. */
  | { readonly kind: "maintenance.share-text"; readonly positions: readonly number[] }
  | { readonly kind: "maintenance.share-text-settle"; readonly examined: number }
  | { readonly kind: "session.control"; readonly command: ProjectStateSessionCommand }
  /** Makes one conversation read corrected before its reader reads it
   *  (ARCH-SUBSTRATE-048); startup maintenance asks it of each candidate. */
  | { readonly kind: "history.correct"; readonly conversationId: string; readonly sessionId: string }

const READ_KINDS = [
  "facts.page", "facts.slice", "facts.latest-position", "facts.latest-payload", "facts.latest-by-types",
  "in-flight.read", "in-flight.sessions", "aggregate.count", "content.page", "content.node", "content.range",
] as const satisfies readonly ProjectStateControlOperation["kind"][]

/** The questions that guard a later write, which only the state Worker
 *  answers. */
const GUARD_KINDS = [
  "position.capture", "aggregate.sequence", "in-flight.profile", "content.proven",
] as const satisfies readonly ProjectStateControlOperation["kind"][]

/** A read of stored facts or content that guards no later write, so any
 *  connection to the store may answer it. */
export type ProjectStateReadOperation = Extract<ProjectStateControlOperation, { kind: (typeof READ_KINDS)[number] }>

const readKinds: ReadonlySet<string> = new Set(READ_KINDS)
const guardKinds: ReadonlySet<string> = new Set(GUARD_KINDS)

export function isProjectStateRead(operation: ProjectStateOperation): operation is ProjectStateReadOperation {
  return readKinds.has(operation.kind)
}

/** Whether a control request can commit what its sender asked for: every kind
 *  but the reads, the questions that guard a later write, and a batch of
 *  session reads. */
export function isProjectStateControlWrite(operation: ProjectStateOperation): boolean {
  if (operation.kind === "session.control") return operation.command.kind !== "session.read-batch"
  return !readKinds.has(operation.kind) && !guardKinds.has(operation.kind)
}

export type ProjectStateExecutionOperation =
  | { readonly kind: "generation.admit"; readonly projectId: string; readonly generation: number }
  | { readonly kind: "execution.operation"; readonly projectId: string; readonly generation: number; readonly operation: ProjectStateControlOperation }
  | { readonly kind: "generation.close"; readonly projectId: string; readonly generation: number }
  /** Claims the repair of what a closed generation left. */
  | { readonly kind: "generation.recover"; readonly projectId: string; readonly generation: number }

export type ProjectStateOperation = ProjectStateControlOperation | ProjectStateExecutionOperation

/** The existing sessions a command writes or copies. A session that owes
 *  recovery recovers before such a command reads it, so a guard the command
 *  computes from that read stays current. Reads name none: list, detail, and
 *  render append nothing (ARCH-SESSIONS-038). A fork names its source, because it
 *  copies the source's history. The captures a runner start makes name none
 *  either: they run beside a deferred repair (`withoutRepair`), and their own
 *  guard reads settle every other owed recovery. */
export function sessionsWrittenBy(command: ProjectStateSessionCommand): readonly string[] {
  switch (command.kind) {
    case "session.settle-recovery":
      return command.ids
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
    case "session.close-owed":
      return [command.id]
    case "session.fork-chat":
    case "session.create-chat-from-context":
      return [command.sourceSessionId]
    case "session.unlink-child":
      return [command.parentId, command.childId]
    case "session.publish-workflow":
    case "session.commit-workflow":
    case "session.capture-roles":
    case "session.capture-profile":
    case "session.select-profile-roles":
    case "session.publish-subagent":
    case "session.create-chat":
    case "session.read-batch":
    case "session.finalize-child-deletion-target":
    case "session.recover-orphaned-runs":
    case "session.defer-recovery":
      return []
  }
}
