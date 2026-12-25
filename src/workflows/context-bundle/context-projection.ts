import type { EventProjection } from "../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../infra/substrate/projection/projection-registry.js"
import { createEventProjection, parseProjectionFact, reduceEvents } from "../../infra/substrate/projection/event-projection.js"
import type { AsyncEventStateReadSurface, StoredFact } from "../../infra/substrate/store/event-store-types.js"
import { workflowProjectionBoundary } from "../control-facts/session-fact-source.js"
import { workflowAggregateId } from "../run/run-facts.js"
import { workflowFamilyEvents } from "../control-facts/workflow-root.js"
import {
  createContextAccumulator,
  type AccumulatedContext,
  type AccumulatorState,
  type ContextAccumulator,
  type ContextRecipient,
} from "./context.js"
import { addendumRecord, parseWorkflowContextFact, WORKFLOW_CONTEXT_FACT_TYPES, type HydrateAttachments } from "./context-facts.js"
import { hydrateStoredAttachment } from "../../infra/substrate/stored-images.js"
import type { ContentResolver } from "../../infra/substrate/runtime-facts/tool-content.js"

interface ContextProjectionState {
  readonly [key: string]: unknown
  accumulator: ContextAccumulator
}

export function createWorkflowContextProjection(
  reader: AsyncEventStateReadSurface,
  sessionId: string,
): EventProjection<ContextProjectionState> {
  const aggregateId = workflowAggregateId(sessionId)
  const projection = heldProjection(reader, `workflow-context:${sessionId}`, () => createEventProjection(reader, {
    aggregateId,
    factTypes: WORKFLOW_CONTEXT_FACT_TYPES,
    resetBoundary: workflowProjectionBoundary(reader, aggregateId),
    readsToolContent: true,
    initialState,
    reduce: reduceContextEvent,
  }))
  return projection
}

/** The context that one recipient of a session reads from its stored
 *  facts, with every record it leaves out and why, and the attachments of
 *  its records resolved through `toolContent`. Without a recipient, it is
 *  the workflow scope. */
export function loadAccumulatedContextFromEvents(events: readonly StoredFact[], toolContent: ContentResolver, recipient?: ContextRecipient): AccumulatedContext {
  return contextFromProjection(reduceEvents(workflowFamilyEvents(events), {
    initialState,
    reduce: reduceContextEvent,
    factTypes: WORKFLOW_CONTEXT_FACT_TYPES,
  }, toolContent), recipient)
}

/** Whether the workflow's context records a request addendum under `key`:
 *  the record that a commit made of a held message before it retired the
 *  message's cell. A person's message to a workflow that a client sends
 *  again finds its earlier copy here once that copy's cell is gone. */
export async function workflowContextRecordsAddendum(reader: AsyncEventStateReadSurface, sessionId: string, key: string): Promise<boolean> {
  const state = await createWorkflowContextProjection(reader, sessionId).replay()
  return state.accumulator.serialize().addenda.some((addendum) => addendum.key === key)
}

export function accumulatorStateFromProjection(state: ContextProjectionState): AccumulatorState | null {
  const serialized = state.accumulator.serialize()
  return serialized.entries.length === 0 && Object.keys(serialized.artifacts).length === 0 ? null : serialized
}

export function contextFromProjection(
  state: ContextProjectionState,
  recipient?: ContextRecipient,
): AccumulatedContext {
  return state.accumulator.getContext(recipient)
}

function initialState(): ContextProjectionState {
  return { accumulator: createContextAccumulator() }
}

/** Hydrates the stored attachments of a context fact here, so the
 *  accumulated context holds only inline attachments. */
function reduceContextEvent(state: ContextProjectionState, event: StoredFact, toolContent: ContentResolver): ContextProjectionState {
  const fact = parseProjectionFact(event, parseWorkflowContextFact)
  const at = { eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId }
  const hydrate: HydrateAttachments = ([first, ...rest]) => [
    hydrateStoredAttachment(toolContent, event.sessionId, first, at),
    ...rest.map((attachment) => hydrateStoredAttachment(toolContent, event.sessionId, attachment, at)),
  ]
  switch (fact.type) {
    case "context.input.seeded":
      if (fact.version === 5) state.accumulator.seedInput({ ...fact.payload, attachments: hydrate(fact.payload.attachments), timestamp: event.timestamp })
      else if (fact.version === 6) {
        const { attachments, ...payload } = fact.payload
        state.accumulator.seedInput({ ...payload, ...(attachments === undefined ? {} : { attachments: hydrate(attachments) }), timestamp: event.timestamp })
      } else state.accumulator.seedInput({ ...fact.payload, timestamp: event.timestamp })
      break
    case "context.accumulated":
      state.accumulator.accumulate(fact.payload.entry, fact.payload.scope)
      break
    case "step_context.input.added": {
      const record = addendumRecord(fact, hydrate)
      if (record.kind === "addressed") state.accumulator.address(record.addendum, event)
      else state.accumulator.add(record.addendum, event)
      break
    }
  }
  return state
}
