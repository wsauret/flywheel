import { Result, Schema } from "effect"
import type { AsyncEventStateReadSurface, InFlightPayload, InFlightPut, InFlightRecord, InFlightSwap } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { CAPACITY_WAIT_REASONS } from "../../../../infra/substrate/events/error-presentation.js"
import type { CapacityWaitReason } from "../../../../infra/substrate/events/session-notice.js"
import type { RetainedOperationContinuation, RetainedOperationContinuationTarget } from "../../../module-contract/module-seams.js"
import { pendingTurnEndEntry, questionExchangeOf, waitsAtRuntimeInterrupt, type TurnEndEntry } from "../turn-end-record.js"

const log = Log.create({ service: "planned-session-continuation" })

export const PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND = "session.planned_continuation"

/** The session kinds a planned replacement interrupts and its successor resumes. */
type PlannedContinuationKind = "chat" | "workflow" | "subagent"

/** One session's authority to be continued after a planned replacement
 *  (ARCH-SESSIONS-039). A replacement writes it just before the runtime interrupts the
 *  session, and the successor that consumes the replacement's handoff
 *  resumes the session and retires the row once that resume has settled, so
 *  every process reads the session as owed its continuation until then. It
 *  is in-flight state, never history. Proven owner loss writes it with
 *  the new crash record, and a graceful stop writes it before the cut. The row
 *  holds the authority only, never the progress of a resume: whether a
 *  resume already began is read from the conversation it continues
 *  (`waitsAtRuntimeInterrupt`), which is the ledger of what ran (ARCH-SUBSTRATE-038).
 *  - `handoffId` names the replacement that wrote the row; only the successor
 *    that consumes that handoff resumes the session automatically. A row
 *    without one is resumable by hand only.
 *  - `runId` is the child run a `subagent` row continues; the run's own facts
 *    remain the authority for its parent binding.
 *  - `operations` identifies module-owned deterministic work at the safe point
 *    the cut observed. The retained cell or published child remains the work
 *    evidence; this row only authorizes the successor to continue it.
 *  - `continuesAt` marks the row of a capacity wait (PI-MODEL-039): the
 *    agent of the session waits for model capacity until that
 *    epoch-millisecond time. It names no handoff; the executor that serves
 *    the project next continues the session (`capacity-wait.ts`). An agent
 *    of a workflow holds its own row, as a `workflow-agent` target, so a
 *    continuation resumes only the agents that waited.
 *  - `unserved` names the model that a capacity wait waits for and why it
 *    cannot serve, which the wait's notice states after a restart
 *    (PI-MODEL-063). A row that a build before 2026-11-19 wrote has none, and
 *    its notice names no model. */
export interface PlannedSessionContinuation {
  readonly version: 3
  readonly target: PlannedContinuationTarget
  readonly handoffId?: string
  readonly runId?: string
  readonly boundary?: ContinuationBoundary
  readonly operations?: readonly RetainedOperationContinuation[]
  readonly continuesAt?: number
  readonly unserved?: { readonly model: string; readonly reason: CapacityWaitReason }
}

export type ContinuationBoundary =
  | { readonly kind: "cut" | "question"; readonly conversationId: string; readonly entryId: string }
  | { readonly kind: "workflow"; readonly sequence: number }

/** The work a row continues: a replacement's target, or the one agent of a
 *  workflow that a capacity wait names. */
export type PlannedContinuationTarget = RetainedOperationContinuationTarget | { readonly kind: "workflow-agent"; readonly sessionId: string }

const KINDS: readonly PlannedContinuationKind[] = ["chat", "workflow", "subagent"]

export function continuationTargetId(target: PlannedContinuationTarget): string {
  return target.kind === "workflow" ? target.workflowId : target.sessionId
}

/** Known rows only. The decoder reports an unknown shape and leaves it in place. */
export function decodedContinuations(rows: readonly InFlightRecord[], sessionId: string): { readonly row: InFlightRecord; readonly continuation: PlannedSessionContinuation }[] {
  return rows.flatMap((row) => {
    const continuation = decodePlannedSessionContinuation(row, sessionId)
    return continuation ? [{ row, continuation }] : []
  })
}

/** The exact conversation boundary the successor may continue. */
export function conversationContinuationBoundary(conversationId: string, tail: readonly TurnEndEntry[]): ContinuationBoundary | undefined {
  if (waitsAtRuntimeInterrupt(tail)) {
    const entry = pendingTurnEndEntry(tail)
    if (entry) return { kind: "cut", conversationId, entryId: entry.id }
  }
  if (questionExchangeOf(tail) === "settled") {
    const ask = tail.findLast((entry) => entry.message?.kind === "assistant")
    if (ask) return { kind: "question", conversationId, entryId: ask.id }
  }
  return undefined
}

/** Legacy rows name the runtime cut, never an independently settled question. */
export function authorizesConversationBoundary(continuation: PlannedSessionContinuation, boundary: ContinuationBoundary | undefined): boolean {
  if (!boundary || boundary.kind === "workflow") return false
  const authorized = continuation.boundary
  if (!authorized) return boundary.kind === "cut"
  return authorized.kind !== "workflow" && authorized.kind === boundary.kind
    && authorized.conversationId === boundary.conversationId && authorized.entryId === boundary.entryId
}

/** Swaps only the exact authority observed by the caller. */
export function plannedContinuationSwap(row: InFlightRecord | undefined, next: PlannedSessionContinuation | null): InFlightSwap & { readonly payload: InFlightPayload | null } {
  const write = next ? plannedContinuationWrite(next) : undefined
  const key = write?.key ?? row?.key
  if (key === undefined) throw new Error("A continuation swap requires a row or a replacement")
  return { op: "swap", kind: PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND, key, expectedRaw: row?.raw ?? null, payload: write?.payload ?? null }
}

/** The session's continuation authority, or null when it holds none this
 *  release can read. */
export async function readPlannedSessionContinuationAsync(
  reader: Pick<AsyncEventStateReadSurface, "readInFlight">,
  sessionId: string,
): Promise<PlannedSessionContinuation | null> {
  return (await readPlannedContinuationCell(reader, sessionId))?.continuation ?? null
}

export async function readPlannedContinuationCell(reader: Pick<AsyncEventStateReadSurface, "readInFlight">, sessionId: string) {
  const stored = decodedContinuations(await reader.readInFlight(sessionId, PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND), sessionId)
  if (stored.length > 1) throw new Error(`Session ${sessionId} has multiple planned continuation authorizations`)
  return stored[0]
}

/** The validated cell for an authorization committed with its crash record
 *  or written before a graceful cut. */
export function plannedContinuationWrite(continuation: PlannedSessionContinuation): InFlightPut {
  const payload = Schema.decodeUnknownSync(PlannedContinuationSchema, { onExcessProperty: "error" })(continuation)
  return { op: "put", kind: PLANNED_SESSION_CONTINUATION_IN_FLIGHT_KIND, key: continuationTargetId(continuation.target), payload }
}

/** Reads one stored row as the current shape. A version 1 row is a child
 *  authorized at an ordinary shutdown, which no build writes now; it
 *  converts to a version 2 row with no handoff, which a person's Resume
 *  consumes and no successor resumes automatically. Conversion added
 *  2026-09-22; remove it after 2027-03-22. A row of an unknown version or
 *  shape is reported and treated as absent, never dropped. */
export function decodePlannedSessionContinuation(row: InFlightRecord, sessionId: string): PlannedSessionContinuation | undefined {
  const value = row.payload
  if (value.version === 3) {
    const decoded = Schema.decodeUnknownResult(PlannedContinuationSchema, { onExcessProperty: "error" })(withRetiredCapacityReason(value))
    if (Result.isSuccess(decoded) && continuationTargetId(decoded.success.target) === sessionId && row.key === sessionId) return decoded.success
  }
  if (value.version === 1) {
    if (value.sessionId === sessionId && row.key === value.runId && typeof value.runId === "string") {
      return { version: 3, target: { sessionId, kind: "subagent" }, runId: value.runId }
    }
  } else if (value.version === 2) {
    const kind = KINDS.find((candidate) => candidate === value.kind)
    const operations = value.operations === undefined
      ? undefined
      : Array.isArray(value.operations)
        ? value.operations.map(decodeRetainedOperationContinuation)
        : [undefined]
    const known = Object.keys(value).every((key) => key === "version" || key === "sessionId" || key === "kind" || key === "handoffId" || key === "runId" || key === "operations")
    if (
      known && kind && value.sessionId === sessionId && row.key === sessionId
      && (value.handoffId === undefined || (typeof value.handoffId === "string" && value.handoffId.length > 0))
      && (kind === "subagent" ? typeof value.runId === "string" && value.runId.length > 0 : value.runId === undefined)
      && (operations === undefined || operations.every((operation) => operation !== undefined))
    ) {
      return {
        version: 3,
        target: kind === "workflow" ? { kind, workflowId: sessionId } : { kind, sessionId },
        ...(typeof value.handoffId === "string" ? { handoffId: value.handoffId } : {}),
        ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
        ...(operations && operations.length > 0
          ? { operations: operations.filter((operation): operation is RetainedOperationContinuation => operation !== undefined) }
          : {}),
      }
    }
  }
  log.warn("planned continuation row has a shape this release cannot read; it is left in place", { sessionId, key: row.key, version: String(value.version) })
  return undefined
}

/** One retained operation a planned continuation names. Its module supplies
 *  the kind of session the operation continues. */
const RetainedOperationContinuationSchema = Schema.Struct({
  kind: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  ownerSessionId: Schema.NonEmptyString,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("workflow"), workflowId: Schema.NonEmptyString }),
    Schema.Struct({ kind: Schema.Literals(["chat", "subagent"]), sessionId: Schema.NonEmptyString }),
  ]),
  bindingId: Schema.NonEmptyString,
}) satisfies Schema.Codec<RetainedOperationContinuation>
const decodeOperation = Schema.decodeUnknownResult(RetainedOperationContinuationSchema, { onExcessProperty: "error" })
const PlannedContinuationSchema = Schema.Struct({
  version: Schema.Literal(3),
  target: Schema.Union([...RetainedOperationContinuationSchema.fields.target.members, Schema.Struct({ kind: Schema.Literal("workflow-agent"), sessionId: Schema.NonEmptyString })]),
  handoffId: Schema.optionalKey(Schema.NonEmptyString),
  runId: Schema.optionalKey(Schema.NonEmptyString),
  // Through 2027-06-21 an earlier build's rows without a boundary retain
  // their legacy cut semantics. Graceful preauthorization also has no
  // boundary until the cut and binding commit together.
  boundary: Schema.optionalKey(Schema.Union([
    Schema.Struct({ kind: Schema.Literals(["cut", "question"]), conversationId: Schema.NonEmptyString, entryId: Schema.NonEmptyString }),
    Schema.Struct({ kind: Schema.Literal("workflow"), sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  ])),
  operations: Schema.optionalKey(Schema.Array(RetainedOperationContinuationSchema)),
  continuesAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  unserved: Schema.optionalKey(Schema.Struct({ model: Schema.NonEmptyString, reason: Schema.Literals(CAPACITY_WAIT_REASONS) })),
})

/** A capacity wait stored with the reason `turned_off`, which a build that switched Google Antigravity per auth
 *  profile wrote for a model whose only provider the profile kept off, reads as `not_offered`: the module switch that
 *  replaced it on 2026-11-28 leaves such a model with no enabled provider. Remove after 2027-05-28. */
function withRetiredCapacityReason(value: InFlightRecord["payload"]): InFlightRecord["payload"] {
  const unserved = value.unserved
  if (typeof unserved !== "object" || unserved === null || Array.isArray(unserved) || !("reason" in unserved) || unserved.reason !== "turned_off") return value
  return { ...value, unserved: { ...unserved, reason: "not_offered" } }
}

function decodeRetainedOperationContinuation(value: unknown): RetainedOperationContinuation | undefined {
  const decoded = decodeOperation(value)
  if (Result.isSuccess(decoded)) return decoded.success
  // Remove after 2027-10-17. Version 2 addressed workflow containers using
  // a session identifier. Current writers store an explicit work target.
  const previous = Schema.decodeUnknownResult(Schema.Struct({
    kind: Schema.NonEmptyString, key: Schema.NonEmptyString, ownerSessionId: Schema.NonEmptyString,
    targetSessionId: Schema.NonEmptyString, targetKind: Schema.Literals(["workflow", "chat", "subagent"]), bindingId: Schema.NonEmptyString,
  }), { onExcessProperty: "error" })(value)
  if (Result.isFailure(previous)) return undefined
  const { targetKind: kind, targetSessionId: id, ...rest } = previous.success
  return { ...rest, target: kind === "workflow" ? { kind, workflowId: id } : { kind, sessionId: id } }
}
