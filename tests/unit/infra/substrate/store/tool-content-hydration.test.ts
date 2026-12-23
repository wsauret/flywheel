import { expect, test } from "bun:test"

import { nestedFactProjectionEvents } from "../../../../../src/infra/substrate/output/nested-fact-projection"
import type { SessionRuntimeFact } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-types"
import { extractToolContentFact } from "../../../../../src/infra/substrate/runtime-facts/tool-content-extraction"
import { hydrateToolContentFact } from "../../../../../src/infra/substrate/store/tool-content-hydration"

test("nested tool results and execution output round-trip through references and project full text", () => {
  const text = "nested subagent result text\n".repeat(150)
  const facts: SessionRuntimeFact[] = [{
    type: "tool.result.recorded",
    version: 3,
    actor: "flywheel",
    payload: {
      toolUseId: "nested-result",
      outcome: "ok",
      content: text,
      contentPreview: text.slice(0, 80),
      parentToolUseId: "parent",
      details: { displayContent: text },
    },
  }, {
    type: "tool.execution_output.recorded",
    version: 1,
    actor: "flywheel",
    payload: {
      toolUseId: "nested-result",
      output: text,
      parentToolUseId: "parent",
    },
  }]
  const hydrated = facts.map((input, seq) => {
    const { fact, contentRows } = extractToolContentFact(input)
    expect(fact.version).toBe(input.type === "tool.result.recorded" ? 4 : 2)
    return hydrateToolContentFact({
      ...fact, aggregateId: "session:s1", sessionId: "s1", timestamp: 1, position: seq + 1, id: `f${seq}`, seq,
    }, {
      resolveSessionContent: () => null,
      resolve: (_sessionId, sha256) => contentRows?.find((row) => row.sha256 === sha256)?.content ?? null,
    })
  })

  expect(hydrated.map((fact) => fact.payload)).toEqual(facts.map((fact) => fact.payload))
  expect(hydrated.flatMap(nestedFactProjectionEvents)).toMatchObject([
    { type: "tool-result", content: [{ type: "text", text }] },
    { type: "tool-execution-output-recorded", output: text },
  ])
})
