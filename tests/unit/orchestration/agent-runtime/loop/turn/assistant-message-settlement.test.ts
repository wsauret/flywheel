import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Exit } from "effect"
import { DebugLog, type DebugLogRecordInput } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { isRecord } from "../../../../../../src/infra/guards/record.js"
import { createAssistantMessageSettlement } from "../../../../../../src/orchestration/agent-runtime/loop/turn/assistant-message-settlement.js"
import type { AssistantTurnResult, TurnOutcome } from "../../../../../../src/orchestration/agent-runtime/loop/turn/assistant-turn-result.js"
import { StreamStalled } from "../../../../../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js"
import type { ContentBlock } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"

function turn(outcome: TurnOutcome): AssistantTurnResult {
  return {
    outcome,
    assistantContent: [{ type: "text", text: "step-4 is running" }],
    toolCalls: [],
    assistantMetadata: undefined,
    lastAssistantMetadata: undefined,
    usageAnchor: undefined,
    terminalEvent: undefined,
    transportContext: undefined,
  }
}

const records: DebugLogRecordInput[] = []
beforeEach(async () => {
  records.length = 0
  await DebugLog.forward((record) => { records.push(record) })
})
afterEach(async () => { await DebugLog.close() })

interface Pushed {
  readonly content: readonly ContentBlock[]
  readonly incomplete: true | undefined
}

const warnings = (): unknown[] => records
  .filter((record) => record.type === "log.warn" || record.type === "log.error")
  .map((record) => isRecord(record.payload) ? record.payload.message : undefined)

describe("assistant message settlement", () => {
  test("an interruption keeps text on both sides of the tool call for resume without a warning", async () => {
    const call = { id: "call", name: "read", input: { path: "file.ts" } }
    const content: ContentBlock[] = [
      { type: "text", text: "before" },
      { type: "tool_use", ...call },
      { type: "text", text: "after" },
    ]
    const pushed: Pushed[] = []
    const commit = createAssistantMessageSettlement({
      interruptSignal: new AbortController().signal,
      observedCalls: () => [call],
      pushAssistant: (parts, _metadata, incomplete) => { pushed.push({ content: parts, incomplete }) },
    })
    await commit(Exit.succeed({ ...turn({ kind: "aborted" }), assistantContent: content, toolCalls: [call] }))
    expect(pushed).toEqual([{ content, incomplete: true }])
    expect(warnings()).toEqual([])
  })

  test("a provider that failed mid-turn keeps its partial output and records the failure", async () => {
    const pushed: Pushed[] = []
    const commit = createAssistantMessageSettlement({
      interruptSignal: new AbortController().signal,
      observedCalls: () => [],
      pushAssistant: (content, _metadata, incomplete) => { pushed.push({ content, incomplete }) },
    })
    const error = new StreamStalled({ message: "stream stalled", attribution: { kind: "provider", provider: "anthropic_api" } })
    await commit(Exit.succeed(turn({ kind: "stream_error", error })))
    expect(pushed).toEqual([{ content: [{ type: "text", text: "step-4 is running" }], incomplete: true }])
    expect(warnings()).toEqual(["provider failed mid-turn, persisting partial output for resume"])
  })
})
