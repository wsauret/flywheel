import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { extractToolContentFact, type ExtractedToolContentFact } from "../../../../infra/substrate/runtime-facts/tool-content-extraction.js"
import { contentEvidence } from "../../../../infra/substrate/runtime-facts/content-evidence.js"
import { stringField } from "../../../../infra/substrate/output/tools/json-field.js"
import { readWorkflowControlStatuses } from "../../../../workflows/vm/recovery/control-status.js"
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { readTerminalHandoff, workflowStartFailureContent, workflowStopContent } from "../../../../workflows/vm/recovery/workflow-completion.js"
import { childSessionResultFact, workflowNotificationLabel } from "./child-session-completion.js"
import { prepareSessionFactAppend } from "../../persistence/session-fact-writer.js"
import { holdsInterruptedGuess, readToolExecution } from "../../runtime-facts/tool-execution-projection.js"
import { childCallOf } from "../chat-session-run-evidence.js"
import { workflowAggregateId } from "../../../../workflows/run/run-facts.js"

const MAX_CONFLICT_RETRIES = 3

interface ChildWorkflowResultInput {
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly parentSessionId: string
  readonly toolUseId: string
  readonly childSessionId: string
  readonly workflowDefinitionId: string
}

/** Records a workflow's Cancel as its parent's terminal tool result:
 * stopped by a person or cancelled by the requesting agent. A Cancel is
 * final (PI-INTERACTION-115). Reconciliation delivers its notice. A Cancel
 * of a call that holds an earlier result, such as a failed run's, a start
 * failure's, or a Cancel that a Resume of a build before 2026-12-08 passed,
 * corrects that result without changing its fact. Returns false when the
 * workflow completed, which is final already (PI-INTERACTION-022), or the
 * call already holds a current Cancel. */
export async function recordChildWorkflowStop(input: ChildWorkflowResultInput & { readonly stoppedBy: "person" | "agent" }): Promise<boolean> {
  const handoff = await readTerminalHandoff(input.projectionReader, input.childSessionId)
  return await recordChildWorkflowResult(input, "Child workflow stop", input.stoppedBy === "person" ? "stopped" : "cancelled",
    (label) => workflowStopContent({ label, sessionId: input.childSessionId, stoppedBy: input.stoppedBy, handoff }))
}

/** Records a published workflow's start failure as its parent's error result.
 * The workflow remains paused and resumable, and a later terminal run corrects
 * that result. Reconciliation delivers its notice. Returns false when the
 * parent call already has a result. */
export async function recordChildWorkflowStartFailure(input: ChildWorkflowResultInput): Promise<boolean> {
  return await recordChildWorkflowResult(input, "Child workflow start failure", "error",
    (label) => workflowStartFailureContent({ label, sessionId: input.childSessionId }))
}

async function recordChildWorkflowResult(input: ChildWorkflowResultInput, operation: string, outcome: ToolOutcome, content: (label: string) => string): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    const reader = input.projectionReader
    const expectedSeq = await reader.aggregateSeq(`session:${input.parentSessionId}`) + 1
    const cancel = outcome === "stopped" || outcome === "cancelled"
    // A Cancel also fences the workflow's own aggregate, read before its
    // completion is: a completion that commits after that read makes the
    // append contend, and the retry refuses, so control and the parent call
    // never disagree on how the workflow ended (PI-INTERACTION-022).
    const workflowGuard = cancel ? [{ aggregateId: workflowAggregateId(input.childSessionId), expectedSeq: await reader.aggregateSeq(workflowAggregateId(input.childSessionId)) + 1 }] : []
    const tool = await readToolExecution(reader, input.parentSessionId, input.toolUseId)
    if (!tool || childCallOf(tool).stoppedBy !== undefined) return false
    const priorResultEventId = holdsInterruptedGuess(tool) ? undefined : tool.resultEventId
    // A start failure records only a missing result; a Cancel corrects any
    // earlier one, except a completed workflow's.
    if (priorResultEventId !== undefined && !cancel) return false
    if (cancel && (await readWorkflowControlStatuses(reader, [input.childSessionId])).get(input.childSessionId) === "completed") return false
    const text = content(workflowNotificationLabel(tool.input, input.workflowDefinitionId))
    const extracted: ExtractedToolContentFact = priorResultEventId !== undefined && (outcome === "stopped" || outcome === "cancelled")
      ? { fact: {
        type: "workflow.tool_result.corrected", version: 1, actor: "flywheel",
        payload: {
          toolUseId: input.toolUseId, childSessionId: input.childSessionId, workflowDefinitionId: input.workflowDefinitionId,
          description: tool.input ? stringField(tool.input, "description") ?? "" : "",
          priorResultEventId, outcome, ...contentEvidence(text),
        },
      } }
      : extractToolContentFact(childSessionResultFact(tool, text, outcome))
    const result = await input.writer.appendBatchGuarded([{
      ...prepareSessionFactAppend(input.parentSessionId, extracted.fact, extracted.contentRows),
      expectedSeq,
      ...(workflowGuard.length > 0 ? { aggregateGuards: workflowGuard } : {}),
    }])
    if (result.kind === "stored") return true
    const guarded = [`session:${input.parentSessionId}`, ...workflowGuard.map(({ aggregateId }) => aggregateId)]
    if (!guarded.includes(result.conflict.aggregateId) || attempt === MAX_CONFLICT_RETRIES) {
      throw new Error(`${operation} stayed contended`, { cause: result.conflict })
    }
  }
  return false
}
