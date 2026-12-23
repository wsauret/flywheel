import { describe, expect, it } from "bun:test"
import type { AnyBlock } from "@infra/substrate/events/output-blocks"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity, rawToolUseId } from "../../../../src/protocol/transcript/block-identity.js"

// blockIdentity is the single key the unified transcript list, the render <Index>,
// the expansion set, the durable chunk address, and the page cursor all share. The
// invariants that matter: every kind resolves to a stable string, the live
// (FrontendOutputBlock) and durable (AnyBlock) shapes resolve IDENTICALLY for the
// same block, and the id never depends on array position.

const samples: ReadonlyArray<{ block: AnyBlock | FrontendOutputBlock; expected: string }> = [
  { block: { kind: "text", id: "t1", content: "hi", timestamp: 1 }, expected: "text:t1" },
  { block: { kind: "thinking", id: "k1", content: "...", status: "completed", timestamp: 1 }, expected: "thinking:k1" },
  { block: { kind: "tool", id: "tool-abc", name: "ask_user", action: "ask_user", presentation: { name: "Ask User", detail: "" }, timestamp: 1, status: "streaming" }, expected: "tool:tool-abc" },
  { block: { kind: "agentGroup", containerKind: "subagent", id: "agent-1", label: "L", description: "D", status: "completed", children: [], timestamp: 1, toolUseId: "tool-agent-1", totalToolCount: 0 }, expected: "tool:agent-1" },
  { block: { kind: "system", id: "s1", message: "m", timestamp: 1 }, expected: "system:s1" },
  { block: { kind: "divider", id: "sb1", label: "step", timestamp: 1 }, expected: "divider:sb1" },
  { block: { kind: "userMessage", id: "u1", content: "hello", timestamp: 1, pending: false, injected: false }, expected: "userMessage:u1" },
  { block: { kind: "question", toolUseId: "tool-abc", questions: [], timestamp: 1 }, expected: "tool:tool-abc" },
]

describe("blockIdentity", () => {
  it("keys each block by stable id and keeps a question in its provisional tool slot", () => {
    for (const { block, expected } of samples) expect(blockIdentity(block)).toBe(expected)
  })
})

describe("rawToolUseId", () => {
  it("names the tool use of a duplicate occurrence and of a subagent card's row, by id or identity", () => {
    expect(rawToolUseId("toolu_dup")).toBe("toolu_dup")
    expect(rawToolUseId("toolu_dup#2")).toBe("toolu_dup")
    expect(rawToolUseId("call_child#call_card")).toBe("call_child")
    expect(rawToolUseId("tool:call_child#call_card")).toBe("tool:call_child")
  })
})
