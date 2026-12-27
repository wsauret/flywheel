import { describe, expect, it } from "bun:test"
import { MalformedMessage } from "../../../../../../src/orchestration/modules/cloud-agents/messages/envelope.js"
import { readOpening, readOpeningAnswer } from "../../../../../../src/orchestration/modules/cloud-agents/messages/handshake.js"
import { decodeAnswer, decodeHostMessage } from "../../../../../../src/orchestration/modules/cloud-agents/messages/messages.js"

const opening = { kind: "open", versions: [1], runtime: "r1", machine: "m1", entropy: "e1", received: 0 }

describe("the opening of a connection", () => {
  it("answers a side of another version with the versions that it speaks", () => {
    expect(readOpening(JSON.stringify({ kind: "open", versions: [7, 9], anything: "of a later build" }))).toEqual({ kind: "refused", reason: "version", speaks: [1] })
    expect(readOpening(JSON.stringify({ ...opening, versions: [2, 1] }))).toMatchObject({ kind: "open", machine: "m1" })
  })

  it.each(["", "{", "[]", "null", JSON.stringify({ ...opening, received: -1 }), JSON.stringify({ ...opening, machine: "" }), JSON.stringify({ ...opening, versions: "1" })])("refuses %p", (text) => {
    expect(readOpening(text)).toEqual({ kind: "refused", reason: "malformed", speaks: [1] })
    expect(() => readOpeningAnswer(text)).toThrow(MalformedMessage)
  })
})

describe("a message of the tool host", () => {
  const command = { sessionId: "s1", meta: { id: "bash-bg-1", type: "background_command", description: "x", notificationKey: "k" }, logPath: "/log", startedAtMs: 1, heldMs: 0 }

  it.each([
    ["an unknown kind", { kind: "run", command: "id" }],
    ["an unknown field", { kind: "failure", id: "a", error: "x", terminate: true }],
    ["a session that is a path", { kind: "event", number: 1, event: { kind: "tracked", command: { ...command, sessionId: "../other" } } }],
    ["a command that is another kind of work", { kind: "event", number: 1, event: { kind: "tracked", command: { ...command, meta: { ...command.meta, type: "subagent" } } } }],
    ["a fact of another family", { kind: "event", number: 1, event: { kind: "facts", sessionId: "s1", nodes: [], facts: [{ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: {} }] } }],
    ["a negative event number", { kind: "event", number: -1, event: { kind: "tracked", command } }],
  ])("is refused with %s, and the refusal does not repeat what it holds", (_what, document) => {
    let refusal: unknown
    const hostile = { ...document, secret: "sk-content" }
    try { decodeHostMessage(hostile) } catch (error) { refusal = error }
    expect(refusal).toBeInstanceOf(MalformedMessage)
    expect(String(refusal)).not.toContain("sk-content")
  })

  it("takes only memory counts that fit the machine", () => {
    const memory = { peakBytes: 100, totalBytes: 200, kills: 1 }
    const message = { kind: "memory", memory } as const
    expect(decodeHostMessage(message)).toEqual(message)
    for (const bad of [{ kills: -1 }, { peakBytes: 201 }, { totalBytes: 0, peakBytes: 0 }]) {
      expect(() => decodeHostMessage({ ...message, memory: { ...memory, ...bad } })).toThrow(MalformedMessage)
    }
  })

  it("cannot steer the agent loop or its directory through a tool result", () => {
    const result = { content: "done", outcome: "ok" }
    expect(decodeAnswer("execute", result)).toEqual({ content: "done", outcome: "ok" })
    for (const [field, value] of [["terminate", true], ["executionDirectory", "/"], ["suspendTurn", true], ["nextUserContent", []], ["reserveToolState", {}]] as const) {
      expect(() => decodeAnswer("execute", { ...result, [field]: value })).toThrow(MalformedMessage)
    }
  })
})
