import type { EventBus, Unsubscribe } from "../../infra/substrate/events/event-bus.js"
import { FLYWHEEL_EVENT_TYPES, type FlywheelEvent, toRuntimeEvent } from "../../infra/substrate/events/events.js"
import type { OutputProjectionEvent } from "../../infra/substrate/output/output-projection-events.js"
import { RUNTIME_EVENT_TYPES, type RuntimeEvent } from "../../infra/substrate/runtime-facts/runtime-event-types.js"
import { formatCompactionReport } from "../session/conversation/transcript/entry-rows.js"
import { subscribeNestedToolFacts, type SessionFactWriter } from "../session/persistence/session-fact-writer.js"
import type { SessionToolExecutionStore } from "../session/runtime-facts/tool-execution-types.js"
import { nestedFactProjectionEvents } from "./nested-fact-projection.js"
import type { OutputSession } from "./output-session.js"
import type { ChatEntryPatch } from "./types.js"

const compactionTypes = new Set<RuntimeEvent["type"]>(["agent.compaction.started", "agent.compaction.completed"])
const passThroughTypes: ReadonlySet<FlywheelEvent["type"]> = new Set(RUNTIME_EVENT_TYPES.filter((type) => !compactionTypes.has(type)))
function passThrough(event: FlywheelEvent): event is Extract<FlywheelEvent, { type: Exclude<RuntimeEvent["type"], "agent.compaction.started" | "agent.compaction.completed"> }> {
  return passThroughTypes.has(event.type)
}

interface SessionOutputSources {
  readonly bus: EventBus
  readonly writer: SessionFactWriter
  /** A chat tracks its active tools separately from its display. */
  readonly toolExecutionStore?: Pick<SessionToolExecutionStore, "applyStoredFact">
}

interface SessionOutputSink {
  onEvent(event: FlywheelEvent): void
  applyProjectionEvent(event: OutputProjectionEvent): void
}

/** Connects one live transcript. A script commits its calls directly to the
 *  writer. Putting them back on the bus would record them twice. The returned
 *  function detaches both sources. */
export function connectSessionOutput(sources: SessionOutputSources, sink: SessionOutputSink, label: string): Unsubscribe {
  const unsubscribeEvents = sources.bus.subscribeToTypes(FLYWHEEL_EVENT_TYPES, (event) => sink.onEvent(event), {
    delivery: "direct", deliveryClass: "critical", label,
  })
  const releaseNestedToolFacts = subscribeNestedToolFacts(sources.writer, async (fact) => {
    if (sources.toolExecutionStore) await sources.toolExecutionStore.applyStoredFact(fact)
    for (const event of nestedFactProjectionEvents(fact)) sink.applyProjectionEvent(event)
  })
  return () => {
    unsubscribeEvents()
    releaseNestedToolFacts()
  }
}

/** Projects one ordinary conversation. Its execution lease owns all persistence. */
export class SessionEventAdapter implements SessionOutputSink {
  constructor(private readonly options: {
    readonly outputSession: OutputSession
    readonly updateEntry: (patch: ChatEntryPatch) => void
  }) {}

  applyProjectionEvent(event: OutputProjectionEvent): void {
    this.options.outputSession.applyProjectionEvent(event)
  }

  flush(): void { this.options.outputSession.flush() }

  /** Projects one event. A sole producer calls it directly, in emit order. */
  onEvent(event: FlywheelEvent): void {
    const { outputSession: output, updateEntry } = this.options
    if (passThrough(event)) {
      output.dispatchRuntimeEvent(toRuntimeEvent(event), event.timestamp)
      if (event.type === "model.user_message.recorded" && event.data.message?.origin === "user") {
        // A later message still waits in the mailbox and can be recalled, so
        // only the rows this message names are read (PI-INTERACTION-227). A
        // message that names none reads every queued row.
        const { submissionIds, dispatchIds } = event.data.message
        output.drainQueued(submissionIds?.length || dispatchIds?.length ? { submissionIds, dispatchIds } : undefined)
        output.flush()
      }
      return
    }
    switch (event.type) {
      // An interrupt shows at its cut. The loop parks only after the cut
      // turn unwinds and its record is saved, and then changes nothing here.
      // The cut turn reports no more connection state, so its reconnect ends here.
      case "agent.turn.interrupted":
        updateEntry({ runnerState: "idle", streamingStartedAt: null, waitingOnBackgroundWork: false, connectionState: "connected" })
        break
      case "agent.turn.parked":
        updateEntry({
          runnerState: "idle",
          ...(event.data.park === "waiting_on_work" ? {} : { streamingStartedAt: null }),
          waitingOnBackgroundWork: event.data.park === "waiting_on_work",
        })
        break
      case "agent.user_input.awaiting":
        updateEntry({ runnerState: "awaiting_user", streamingStartedAt: null, waitingOnBackgroundWork: false })
        break
      case "agent.turn.resumed":
      case "agent.user_input.resumed":
        updateEntry({ runnerState: "streaming", streamingStartedAt: event.timestamp, waitingOnBackgroundWork: false })
        break
      case "agent.logical_turn.started":
        updateEntry({ runnerState: "streaming", streamingStartedAt: event.timestamp, waitingOnBackgroundWork: false })
        output.beginTurn()
        break
      case "agent.logical_turn.ended":
        output.endTurn(event.data.status === "paused" ? "paused" : "completed")
        break
      case "agent.message.injected":
        output.pushUserMessage(event.data.message, event.timestamp, {
          entryId: event.data.dispatchIds?.[0],
          queued: event.data.pending, injected: event.data.origin === "system",
          ...(event.data.submissionIds ? { submissionIds: event.data.submissionIds } : {}),
          ...(event.data.dispatchIds ? { dispatchIds: event.data.dispatchIds } : {}),
          ...(event.data.from ? { from: event.data.from } : {}),
          ...(event.data.images ? { images: event.data.images } : {}),
        })
        break
      case "agent.system_message.recorded":
        output.pushSystemMessage(event.data.message, event.timestamp, {
          ...("id" in event.data ? { id: event.data.id } : {}),
          level: event.data.level,
          ...("mutationEvidence" in event.data ? { mutationEvidence: event.data.mutationEvidence } : {}),
        })
        output.flush()
        break
      case "agent.notice.changed":
        updateEntry({ noticeOperation: { operation: event.data.operation, timestamp: event.timestamp } })
        break
      case "agent.compaction.started":
        if (!event.data.parent_tool_use_id) updateEntry({ compactionStartedAt: Date.now() })
        break
      case "agent.compaction.completed":
        if (event.data.parent_tool_use_id) break
        updateEntry({ compactionStartedAt: null })
        if (event.data.status === "completed") {
          output.pushSystemMessage(formatCompactionReport(event.data.tokens_before, event.data.tokens_after), event.timestamp)
          output.flush()
        }
        break
    }
  }
}
