import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import type { ContentBlock, ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { ToolCall } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import { runLoop, type ModelOutcome, type RequestUsage } from "../../../../../../src/orchestration/modules/development/minimal-agent/loop.js"
import { EditableTranscript } from "../../../../../../src/orchestration/modules/development/minimal-agent/transcript.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const tempDir = temporaryDirectories()

const usage: RequestUsage = { input: 1_234, cached: 1_000, cacheWrite: 0, output: 56, reasoning: 0, coverage: "complete", billing: "included", provider: "claude_agent_sdk", model: "claude-opus-5-5", estimatedCostUsd: 0.0123 }
const served = { usage: [usage], window: undefined }
const reply = (fields: { content: ContentBlock[]; toolCalls?: ToolCall[]; incomplete?: boolean }): ModelOutcome => ({ ...served, kind: "reply", reply: { toolCalls: [], metadata: undefined, incomplete: false, context: 1_234, entries: [], ...fields } })
const bashCall = (id: string, command = "ls"): ModelOutcome => reply({ content: [{ type: "tool_use", id, name: "bash", input: { command, description: "List files" } }], toolCalls: [{ id, name: "bash", input: { command, description: "List files" } }] })
const answer = (text: string): ModelOutcome => reply({ content: [{ type: "text", text }] })
const empty = reply({ content: [] })
const rejected: ModelOutcome = { ...served, kind: "failed", message: "messages.1.content: invalid", editRejection: "HTTP 400", contextFull: false }

const task: ConversationMessage[] = [{ kind: "user", content: "task" }]

/** A transcript in a fresh session directory holding the task, saved as the harness saves it before the first call. */
function startedTranscript(): EditableTranscript {
  const transcript = new EditableTranscript(tempDir("minimal-agent-"))
  transcript.save(task)
  return transcript
}

/** The items that transcript.json holds now. */
function savedItems(transcript: EditableTranscript): ConversationMessage[] {
  const saved: { items: ConversationMessage[] } = JSON.parse(readFileSync(transcript.path, "utf8"))
  return saved.items
}

/** A model that answers with `outcomes` in order and records the items of each call. */
function scripted(outcomes: ModelOutcome[]) {
  const calls: ConversationMessage[][] = []
  return {
    calls,
    callModel: async (items: readonly ConversationMessage[]) => {
      calls.push(structuredClone([...items]))
      const next = outcomes.shift()
      if (next === undefined) throw new Error("no scripted outcome left")
      return next
    },
  }
}

const editTranscript = (transcript: EditableTranscript, items: ConversationMessage[]) => writeFileSync(transcript.path, JSON.stringify({ items }))
const texts = (items: readonly ConversationMessage[]) => items.map((item) => item.kind === "user" && typeof item.content === "string" ? item.content : item.kind)
const instant = { now: () => 0, sleep: async () => {} }

describe("minimal agent loop", () => {
  test("an edit made before a call is adopted, with a note, and sent by that call", async () => {
    const transcript = startedTranscript()
    editTranscript(transcript, [{ kind: "user", content: "shorter task" }])
    const model = scripted([answer("done")])
    const result = await runLoop({ transcript, items: task, ...model, runBash: async () => "unused", ...instant })
    expect(result).toEqual({ status: "done", summary: "done", turns: 1 })
    expect(texts(model.calls[0] ?? [])).toEqual(["shorter task", "[harness] loaded your edited transcript.json (1 -> 1 items)."])
  })

  test("an edit made by a command of the turn keeps the items of the current turn after the edited ones", async () => {
    const transcript = startedTranscript()
    const model = scripted([bashCall("call-1"), answer("done")])
    const runBash = async () => {
      editTranscript(transcript, [{ kind: "user", content: "rewritten" }])
      return "a\n[exit 0, 0.0s]"
    }
    await runLoop({ transcript, items: task, ...model, runBash, ...instant })
    const second = model.calls[1] ?? []
    expect(texts(second).slice(0, 4)).toEqual([
      "rewritten",
      "assistant",
      "toolResult",
      "[harness] loaded your edited transcript.json (1 -> 1 items; the 2 items of the current turn were appended after them).",
    ])
    expect(second[2]).toEqual({ kind: "toolResult", toolUseId: "call-1", content: [{ type: "text", text: "a\n[exit 0, 0.0s]" }] })
    expect(texts(second)[4]).toStartWith("[harness] turn 1 | ")
  })

  test("a provider that rejects an edited transcript gets the last accepted one back with a note", async () => {
    const transcript = startedTranscript()
    const model = scripted([bashCall("call-1"), rejected, answer("done")])
    const runBash = async () => {
      editTranscript(transcript, [{ kind: "user", content: "broken edit" }])
      return "[exit 0, 0.0s]"
    }
    const result = await runLoop({ transcript, items: task, ...model, runBash, ...instant })
    expect(result.status).toBe("done")
    expect(texts(model.calls[2] ?? [])).toEqual(["task", "[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: messages.1.content: invalid"])
    expect(texts(savedItems(transcript)).slice(0, 2)).toEqual(texts(model.calls[2] ?? []))
  })

  test("an edit that a provider accepted stays when a later edit is rejected", async () => {
    const transcript = startedTranscript()
    const model = scripted([bashCall("call-1"), bashCall("call-2"), rejected, answer("done")])
    const edits = ["edit A", "edit B"]
    const runBash = async () => {
      editTranscript(transcript, [{ kind: "user", content: edits.shift() ?? "" }])
      return "[exit 0, 0.0s]"
    }
    await runLoop({ transcript, items: task, ...model, runBash, ...instant })
    expect(texts(model.calls[2] ?? [])[0]).toBe("edit B")
    const restored = texts(model.calls[3] ?? [])
    expect(restored[0]).toBe("edit A")
    expect(restored.at(-1)).toStartWith("[harness] the API rejected your edited transcript (HTTP 400)")
  })

  test("an edit before a call and another by a command of that call keep the items of the turn", async () => {
    const transcript = startedTranscript()
    editTranscript(transcript, [{ kind: "user", content: "first" }, { kind: "user", content: "second" }])
    const model = scripted([bashCall("call-1"), answer("done")])
    const runBash = async () => {
      editTranscript(transcript, [{ kind: "user", content: "rewritten" }])
      return "[exit 0, 0.0s]"
    }
    await runLoop({ transcript, items: task, ...model, runBash, ...instant })
    expect(texts(model.calls[1] ?? []).slice(0, 5)).toEqual([
      "rewritten",
      "[harness] loaded your edited transcript.json (1 -> 2 items).",
      "assistant",
      "toolResult",
      "[harness] loaded your edited transcript.json (2 -> 1 items; the 3 items of the current turn were appended after them).",
    ])
  })

  test("a rejection without a pending edit stops the run with the error", async () => {
    const model = scripted([rejected])
    expect(await runLoop({ transcript: startedTranscript(), items: task, ...model, runBash: async () => "", ...instant })).toEqual({ status: "error", summary: "messages.1.content: invalid", turns: 1 })
  })

  test("an edited transcript that does not load keeps the current items", async () => {
    const transcript = startedTranscript()
    writeFileSync(transcript.path, "{\"items\": [{\"role\": \"user\"}]}")
    const model = scripted([answer("done")])
    await runLoop({ transcript, items: task, ...model, runBash: async () => "", ...instant })
    expect(texts(model.calls[0] ?? [])[0]).toBe("task")
    expect(texts(model.calls[0] ?? [])[1]).toStartWith("[harness] transcript.json was edited but could not be loaded (expected {\"items\"")
  })

  test("each turn ends with the upstream status line, with the estimated cost labeled", async () => {
    const transcript = startedTranscript()
    const times = [0, 90_000]
    const model = scripted([answer("done")])
    await runLoop({ transcript, items: task, ...model, runBash: async () => "", now: () => times.shift() ?? 90_000, sleep: async () => {} })
    expect(texts(savedItems(transcript)).at(-1)).toBe("[harness] turn 1 | context 1,234 tokens | total in 1,234 (cached 1,000) out 56 | $0.01 (estimate) | 1.5 min elapsed")
  })

  test("the status line shows the model's context window when the route states it", async () => {
    const transcript = startedTranscript()
    const model = scripted([{ ...answer("done"), window: 1_000_000 }])
    await runLoop({ transcript, items: task, ...model, runBash: async () => "", ...instant })
    expect(texts(savedItems(transcript)).at(-1)).toBe("[harness] turn 1 | context 1,234 / 1,000,000 tokens | total in 1,234 (cached 1,000) out 56 | $0.01 (estimate) | 0.0 min elapsed")
  })

  test("every attempt of a call counts, also the attempts of a failed call", async () => {
    const counted: [number, RequestUsage][] = []
    const failed: ModelOutcome = { usage: [usage, { ...usage, coverage: "unmeasured", input: 0, cached: 0, output: 0, estimatedCostUsd: undefined }], window: undefined, kind: "failed", message: "overloaded", editRejection: undefined, contextFull: false }
    const model = scripted([failed])
    await runLoop({ transcript: startedTranscript(), items: task, ...model, runBash: async () => "", ...instant, onUsage: (turn, attempt) => { counted.push([turn, attempt]) } })
    expect(counted.map(([turn, attempt]) => [turn, attempt.coverage])).toEqual([[1, "complete"], [1, "unmeasured"]])
  })

  test("entries that the route added to a request stay in the transcript before the reply", async () => {
    const transcript = startedTranscript()
    const withEntry = bashCall("call-1")
    if (withEntry.kind !== "reply") throw new Error("unreachable")
    const model = scripted([{ ...withEntry, reply: { ...withEntry.reply, entries: [{ kind: "user", content: "route entry" }] } }, answer("done")])
    await runLoop({ transcript, items: task, ...model, runBash: async () => "[exit 0, 0.0s]", ...instant })
    expect(texts(model.calls[1] ?? []).slice(0, 4)).toEqual(["task", "route entry", "assistant", "toolResult"])
  })

  test("a call whose arguments are not valid JSON runs nothing and says so", async () => {
    const transcript = startedTranscript()
    const model = scripted([reply({ content: [], toolCalls: [{ id: "bad", name: "bash", input: {}, inputParseError: "Unexpected end of JSON input" }] }), answer("done")])
    let ran = 0
    await runLoop({ transcript, items: task, ...model, runBash: async () => { ran += 1; return "" }, ...instant })
    expect(ran).toBe(0)
    expect(model.calls[1]?.[1]).toEqual({ kind: "toolResult", toolUseId: "bad", content: [{ type: "text", text: "bash: arguments are not valid JSON (Unexpected end of JSON input)" }] })
  })

  test("the status line leaves the cost out once a request has no price", async () => {
    const transcript = startedTranscript()
    const model = scripted([{ ...answer("done"), usage: [{ ...usage, estimatedCostUsd: undefined }] }])
    await runLoop({ transcript, items: task, ...model, runBash: async () => "", ...instant })
    expect(texts(savedItems(transcript)).at(-1)).toBe("[harness] turn 1 | context 1,234 tokens | total in 1,234 (cached 1,000) out 56 | 0.0 min elapsed")
  })

  test("stop conditions: turn limit, cost cap, empty replies, and a full context", async () => {
    const loop = (outcomes: ModelOutcome[], limits: { maxTurns?: number; maxCostUsd?: number } = {}) =>
      runLoop({ transcript: startedTranscript(), items: task, ...scripted(outcomes), runBash: async () => "[exit 0, 0.0s]", ...instant, ...limits })
    expect(await loop([bashCall("a"), bashCall("b")], { maxTurns: 2 })).toEqual({ status: "stopped_max_turns", summary: "max_turns=2 reached", turns: 2 })
    expect(await loop([bashCall("a"), bashCall("b")], { maxCostUsd: 0.02 })).toEqual({ status: "stopped_max_cost", summary: "max_cost_usd=0.02 reached", turns: 2 })
    expect(await loop([empty, empty, empty])).toEqual({ status: "error", summary: "the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received", turns: 3 })
    expect((await loop([empty, empty, answer("finished")])).status).toBe("done")
    expect(await loop([{ usage: [], window: 1_000_000, kind: "failed", message: "context overflow", editRejection: undefined, contextFull: true }])).toEqual({ status: "context_full", summary: "the context no longer fits the model's window of 1,000,000 tokens (last request: 0 tokens before this turn)", turns: 1 })
  })

  test("a reply cut off by the output limit runs none of its calls and gets another turn", async () => {
    const transcript = startedTranscript()
    const model = scripted([reply({ content: [{ type: "tool_use", id: "cut", name: "bash", input: {} }], toolCalls: [{ id: "cut", name: "bash", input: {} }], incomplete: true }), answer("done")])
    let ran = 0
    const result = await runLoop({ transcript, items: task, ...model, runBash: async () => { ran += 1; return "" }, ...instant })
    expect({ status: result.status, turns: result.turns, ran }).toEqual({ status: "done", turns: 2, ran: 0 })
    expect(model.calls[1]?.[2]).toEqual({ kind: "toolResult", toolUseId: "cut", content: [{ type: "text", text: "the response was cut off before this call was complete; it was not run" }] })
  })
})
