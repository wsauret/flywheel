import { expect, test } from "bun:test"
import { parseSessionFact } from "../../../../src/orchestration/session/persistence/session-fact-registry.js"

const fact = {
  type: "papercut.recorded",
  version: 1,
  actor: "agent",
  payload: { observation: "flaky test", conversationId: "conversation-1", modelRequestId: "request-1", toolUseId: "tool-1" },
} as const

test("the catalog accepts installed module facts and refuses malformed or unregistered facts", () => {
  expect(parseSessionFact(fact)).toEqual(fact)
  for (const malformed of [
    { ...fact, version: 2 },
    { ...fact, actor: "external" },
    { ...fact, payload: { ...fact.payload, observation: 2 } },
    { ...fact, payload: { ...fact.payload, unexpected: true } },
    { ...fact, unexpected: true },
  ]) expect(() => parseSessionFact(malformed)).toThrow()
  expect(() => parseSessionFact({
    type: "not.registered", version: 1, actor: "flywheel", payload: {},
  })).toThrow("not registered")
})
