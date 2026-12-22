import { Result, Schema } from "effect"
import { CAPACITY_WAIT_REASONS } from "../../../infra/substrate/events/error-presentation.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, InFlightRecord } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { readWorkflowRecovery } from "../../../workflows/vm/recovery/recovery-fold.js"
import { putCapacityWait } from "../control/capacity-wait-cell.js"
import { putHostedWorkflow } from "../control/hosted-workflow-cell.js"
import type { createSessionManager } from "../manager.js"
import type { WorkflowRunReader } from "../metadata/workflow-run-record.js"
import { readToolExecution } from "../runtime-facts/tool-execution-projection.js"

const log = Log.create({ service: "continuation-row-conversion" })

const EARLIER_CONTINUATION_KIND = "session.planned_continuation"

const WorkflowTarget = Schema.Struct({ kind: Schema.Literal("workflow"), workflowId: Schema.NonEmptyString })
const SessionTarget = Schema.Struct({ kind: Schema.Literals(["chat", "subagent"]), sessionId: Schema.NonEmptyString })
const OperationIdentity = {
  kind: Schema.Literal("workflow.launch"),
  key: Schema.NonEmptyString,
  ownerSessionId: Schema.NonEmptyString,
  bindingId: Schema.NonEmptyString,
}
const AddressedOperation = Schema.Struct({ ...OperationIdentity, target: WorkflowTarget })
const EarlierOperation = Schema.Struct({
  ...OperationIdentity, targetKind: Schema.Literal("workflow"), targetSessionId: Schema.NonEmptyString,
})
const decodeEarlierRow = Schema.decodeUnknownResult(Schema.Union([
  Schema.Struct({ version: Schema.Literal(1), sessionId: Schema.NonEmptyString, runId: Schema.NonEmptyString }),
  Schema.Struct({
    version: Schema.Literal(2), sessionId: Schema.NonEmptyString, kind: Schema.Literals(["workflow", "chat", "subagent"]),
    runId: Schema.optionalKey(Schema.NonEmptyString), handoffId: Schema.optionalKey(Schema.NonEmptyString),
    operations: Schema.optionalKey(Schema.Array(Schema.Union([AddressedOperation, EarlierOperation]))),
  }),
  Schema.Struct({
    version: Schema.Literal(3),
    target: Schema.Union([WorkflowTarget, SessionTarget, Schema.Struct({ kind: Schema.Literal("workflow-agent"), sessionId: Schema.NonEmptyString })]),
    runId: Schema.optionalKey(Schema.NonEmptyString), handoffId: Schema.optionalKey(Schema.NonEmptyString),
    continuesAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    unserved: Schema.optionalKey(Schema.Struct({ model: Schema.NonEmptyString, reason: Schema.Literals([...CAPACITY_WAIT_REASONS, "turned_off"]) })),
    operations: Schema.optionalKey(Schema.Array(AddressedOperation)),
  }),
]), { onExcessProperty: "error" })

function readEarlierRow(stored: InFlightRecord, id: string) {
  const decoded = decodeEarlierRow(stored.payload)
  if (Result.isFailure(decoded)) return undefined
  const row = decoded.success
  if (row.version === 1) return row.sessionId === id && row.runId === stored.key ? row : undefined
  if (stored.key !== id) return undefined
  if (row.operations?.some((operation) => operation.ownerSessionId !== id)) return undefined
  if (row.version === 2) return row.sessionId === id && (row.kind === "subagent") === (row.runId !== undefined) ? row : undefined
  const owner = row.target.kind === "workflow" ? row.target.workflowId : row.target.sessionId
  return owner === id ? row : undefined
}

/** Converts the continuation rows that builds before 2026-12-21 wrote. A row
 *  of a capacity wait becomes the wait's own cell. A row of a planned
 *  replacement becomes the state that owes the same work its continuation:
 *  the session is active again, and a workflow has its hosted cell. A row that
 *  authorized only a person's Resume goes, because Resume needs none. The new
 *  state lands before the row goes, so an exit between the two converts the
 *  row again. A row that this build cannot read is reported and left in place.
 *  Remove after 2027-06-21. */
export async function convertContinuationRows(input: {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly manager: Pick<ReturnType<typeof createSessionManager>, "read" | "isPendingDeletion" | "updateLifecycleState">
  readonly runs: Pick<WorkflowRunReader, "readOpen">
}): Promise<void> {
  const { reader, writer, manager, runs } = input
  for (const id of await reader.sessionsWithInFlight(EARLIER_CONTINUATION_KIND)) {
    for (const stored of await reader.readInFlight(id, EARLIER_CONTINUATION_KIND)) {
      const row = readEarlierRow(stored, id)
      if (row === undefined) {
        log.warn("a continuation row has a shape this release cannot convert; it is left in place", { sessionId: id, version: String(stored.payload.version) })
        continue
      }
      const capacity = row.version === 3 && row.continuesAt !== undefined
        ? { continuesAt: row.continuesAt, unserved: row.unserved }
        : undefined
      const owed = row.version !== 1 && row.handoffId !== undefined
      if ((capacity !== undefined || owed) && await manager.isPendingDeletion(id)) continue
      const kind = row.version === 3 ? row.target.kind : row.version === 2 ? row.kind : "subagent"
      if (capacity !== undefined) {
        if (kind !== "workflow" && (await manager.read(id))?.kind === kind) {
          const { continuesAt, unserved } = capacity
          await putCapacityWait(writer, { sessionId: id, continuesAt, ...(unserved === undefined ? {} : { unserved: { model: unserved.model, reason: unserved.reason === "turned_off" ? "not_offered" : unserved.reason } }) })
        }
      } else if (owed && kind === "workflow") {
        if (await runs.readOpen(id)) await putHostedWorkflow(writer, id)
      } else if (owed && (kind === "chat" || kind === "subagent") && (await manager.read(id))?.kind === kind) {
        await manager.updateLifecycleState(id, "active")
        for (const operation of row.operations ?? []) {
          const workflowId = "target" in operation ? operation.target.workflowId : operation.targetSessionId
          const launch = (await runs.readOpen(workflowId))?.launchedFrom
          // An unpublished launch still belongs to the conversation writer.
          if (launch?.parentSessionId !== id || launch.toolUseId !== operation.bindingId || await manager.isPendingDeletion(workflowId)) continue
          const invocation = (await readToolExecution(reader, id, operation.bindingId))?.runtimeOrigin
          if (invocation?.operation.kind !== "launch" || invocation.parentConversationId !== launch.conversationId) continue
          const { plan } = await readWorkflowRecovery(reader, workflowId)
          if (plan.executable && plan.control.status === "ready" && plan.control.attempts.every((attempt) => attempt.state._tag === "pending" && attempt.conversationId === null)) {
            await putHostedWorkflow(writer, workflowId)
          }
        }
      }
      await writer.dropInFlight(id, EARLIER_CONTINUATION_KIND, stored.key)
      log.info("an earlier continuation row was converted", { sessionId: id, capacity: capacity !== undefined, owed })
    }
  }
}
