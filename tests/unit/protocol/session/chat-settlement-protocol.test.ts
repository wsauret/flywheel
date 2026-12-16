import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { RuntimeQuerySchema, runtimeQueryResultSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"

describe("chat settlement query", () => {
  const codec = runtimeQueryResultSchema("chatSettlement")
  const decodeAnswer = Schema.decodeUnknownSync(codec)
  const encodeAnswer = Schema.encodeUnknownSync(codec)

  test.each([
    { type: "chatSettlement", sessionId: "chat" },
    { type: "chatSettlement", sessionId: "chat", scope: "turn" },
  ] as const)("roundtrips the query %j through the public codec", (input) => {
    const query = Schema.decodeUnknownSync(RuntimeQuerySchema)(input)
    expect(query).toEqual(input)
    expect(Schema.encodeSync(RuntimeQuerySchema)(query)).toEqual(input)
  })

  test.each([
    { state: "busy" },
    { state: "complete" },
    { state: "complete", turnEnding: { kind: "completed" } },
    { state: "complete", turnEnding: { kind: "refused" } },
    { state: "failed", turnEnding: { kind: "failed", failure: "context_overflow" } },
    { state: "input_required" },
    { state: "incomplete" },
  ])("roundtrips the answer %j", (result) => {
    expect(decodeAnswer(encodeAnswer(result))).toEqual(result)
  })

  test.each([
    { state: "complete", turnEnding: { kind: "failed", failure: "aborted" } },
    { state: "done" },
  ])("rejects the answer %j", (result) => {
    expect(() => decodeAnswer(result)).toThrow()
  })
})
