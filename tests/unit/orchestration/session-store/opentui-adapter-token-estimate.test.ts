import { expect, it, spyOn } from "bun:test"
import { EventBus, createEmit } from "../../../../src/infra/substrate/events/event-bus.js"
import { createRuntimeEvent } from "../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js"
import type { RuntimeEvent } from "../../../../src/infra/substrate/runtime-facts/runtime-event-types.js"
import type { ChatEntryPatch } from "../../../../src/orchestration/session-store/types.js"
import { connectSessionOutput, SessionEventAdapter } from "../../../../src/orchestration/session-store/event-adapter.js"
import { discardingSessionFactWriter } from "../../../helpers/event-writer-doubles.js"
import { createOutputSession } from "../../../../src/orchestration/session-store/output-session.js"

type Emit = ReturnType<typeof createEmit>

function emitRuntime(emit: Emit, sessionId: string, event: RuntimeEvent): void {
  emit(event.type, { sessionId, data: event.data })
}

const publishedChars = (patches: readonly ChatEntryPatch[]): number | undefined =>
  patches.map((patch) => patch.streamingOutputChars).filter((chars) => chars !== undefined).at(-1)

it("counts across tool results and follow-up messages until the next logical turn", () => {
  // A live stream's events arrive more than one 16 ms store frame apart, so
  // each one syncs the store as it lands. The case steps a frozen clock one
  // frame before each event, so that timing does not depend on how fast
  // this process runs.
  let now = 1_000
  const nextFrame = (): void => { now += 20 }
  const bus = new EventBus()
  const emit = createEmit(bus)
  const patches: ChatEntryPatch[] = []

  const push = (patch: ChatEntryPatch) => { patches.push(patch) }
  const outputSession = createOutputSession({ executionCwd: "/workspace", updateEntry: push })
  const adapter = new SessionEventAdapter({ updateEntry: push, outputSession })
  const disconnect = connectSessionOutput({ bus, writer: discardingSessionFactWriter() }, adapter, "test-session-output")
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  try {
    nextFrame()
    emitRuntime(emit, "wf-1", createRuntimeEvent("model.content.delta", {
      type: "model.content.delta",
      delta: { type: "text_delta", text: "before" },
      block_key: "answer",
    }))
    adapter.flush()
    expect(publishedChars(patches)).toBe(6)

    nextFrame()
    emitRuntime(emit, "wf-1", createRuntimeEvent("model.user_message.recorded", {
      type: "model.user_message.recorded",
      message: {
        content: [
          {
            type: "tool.result.recorded",
            tool_use_id: "tool-1",
            content: [{ type: "text", text: "ok" }],
          },
        ],
      },
    }))
    adapter.flush()
    expect(publishedChars(patches)).toBe(6)

    nextFrame()
    emitRuntime(emit, "wf-1", createRuntimeEvent("model.content.delta", {
      type: "model.content.delta",
      delta: { type: "text_delta", text: "after" },
      block_key: "answer",
    }))
    adapter.flush()
    // The phase change into thinking publishes the count the generating
    // phase ended on plus the thinking text of the event that changed it:
    // cumulative across the tool result.
    nextFrame()
    emitRuntime(emit, "wf-1", createRuntimeEvent("model.content.delta", {
      type: "model.content.delta",
      delta: { type: "thinking_delta", thinking: "hm" },
      block_key: "thinking",
    }))
    adapter.flush()
    expect(publishedChars(patches)).toBe(13)

    nextFrame()
    emitRuntime(emit, "wf-1", createRuntimeEvent("model.user_message.recorded", {
      type: "model.user_message.recorded",
      message: {
        origin: "user",
        content: [{ type: "text", text: "follow up" }],
      },
    }))
    adapter.flush()
    expect(publishedChars(patches)).toBe(13)

    emit("agent.logical_turn.started", {
      sessionId: "wf-1",
      data: { origin: "user", reason: "queued_input" },
    })
    adapter.flush()
    expect(publishedChars(patches)).toBe(0)
  } finally {
    clock.mockRestore()
    disconnect()
    outputSession.dispose()
  }
})
