import { parseProjectionFact } from "../../infra/substrate/projection/event-projection.js"
import type { StoredFact } from "../../infra/substrate/store/event-store-types.js"
import { parseSessionRuntimeFact } from "../../infra/substrate/runtime-facts/runtime-fact-parser.js"
import type { OutputProjectionEvent } from "../../infra/substrate/output/output-projection-events.js"

/** Strictly decodes one durable runtime fact and maps nested tool facts to live output events. A call that was refused
 *  at validation has only that one fact, so it gives both its row and the error of the row. */
export function nestedFactProjectionEvents(event: StoredFact): OutputProjectionEvent[] {
  const fact = parseProjectionFact(event, parseSessionRuntimeFact)
  const parentToolUseId = "parentToolUseId" in fact.payload ? fact.payload.parentToolUseId : undefined
  if (parentToolUseId === undefined) return []

  switch (fact.type) {
    case "tool.input.completed":
      return [{
        type: "tool-input-complete",
        toolUseId: fact.payload.toolUseId,
        name: fact.payload.toolName,
        input: fact.payload.input,
        timestamp: event.timestamp,
        parentToolUseId,
        nestedInCode: true,
      }]
    case "tool.result.recorded":
      return [{
        type: "tool-result",
        toolUseId: fact.payload.toolUseId,
        outcome: fact.payload.outcome,
        content: [{ type: "text", text: fact.payload.content ?? fact.payload.contentPreview ?? "" }],
        source: "render",
        timestamp: event.timestamp,
        parentToolUseId,
        ...(fact.payload.details !== undefined ? { details: fact.payload.details } : {}),
      }]
    case "tool.validation.failed":
      return [{
        type: "tool-input-complete",
        toolUseId: fact.payload.toolUseId,
        name: fact.payload.toolName,
        input: fact.payload.input,
        timestamp: event.timestamp,
        parentToolUseId,
        nestedInCode: true,
      }, {
        type: "tool-result",
        toolUseId: fact.payload.toolUseId,
        outcome: "error",
        content: [{ type: "text", text: fact.payload.reason }],
        source: "render",
        timestamp: event.timestamp,
        parentToolUseId,
      }]
    case "tool.execution_output.recorded":
      return [{
        type: "tool-execution-output-recorded",
        toolUseId: fact.payload.toolUseId,
        output: fact.payload.output,
        ...("mutationEvidence" in fact.payload && fact.payload.mutationEvidence !== undefined ? { mutationEvidence: fact.payload.mutationEvidence } : {}),
        parentToolUseId,
      }]
    default:
      return []
  }
}
