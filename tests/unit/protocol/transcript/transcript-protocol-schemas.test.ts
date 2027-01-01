import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { FrontendOutputBlockSchema, OutputRangeRequestSchema } from "../../../../src/protocol/transcript/transcript-protocol-schemas.js"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"

describe("transcript block wire schema", () => {
  const decode = Schema.decodeUnknownSync(FrontendOutputBlockSchema)
  const encode = Schema.encodeUnknownSync(FrontendOutputBlockSchema)

  it("accepts only nonnegative integral absolute range coordinates", () => {
    const read = (blockIndex: number) => Schema.decodeUnknownSync(OutputRangeRequestSchema)({
      anchor: { kind: "atIndex", blockIndex }, maxBlocks: 128, maxBytes: 1024,
    })
    expect(read(0).anchor).toEqual({ kind: "atIndex", blockIndex: 0 })
    expect(() => read(-1)).toThrow()
    expect(() => read(1.5)).toThrow()
  })

  it.each([
    { status: "completed" }, { status: "partial" },
    { status: "paused", pausedBy: "person" },
    { status: "interrupted", interruption: "unexpected_exit" },
    { status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "" } },
  ] as const)("carries the projected activity and handoff summary on a $status card", (state) => {
    const row: Extract<FrontendOutputBlock, { kind: "agentGroup" }> = {
      kind: "agentGroup", containerKind: "subagent", id: "dispatch", toolUseId: "dispatch", label: "Explorer", description: "Trace",
      children: [], totalToolCount: 2, timestamp: 1, ...state,
      activity: { name: "Read", detail: "a.ts" }, summary: "Fixed the issue",
    }
    expect(decode(encode(row))).toEqual(row)
  })

  it("carries activity, summary and an open episode on an active card and accepts a version-23 card without the episode", () => {
    const version23 = {
      kind: "agentGroup" as const, containerKind: "workflow" as const, id: "workflow-1", label: "Review", description: "Check it",
      status: "active" as const, children: [], totalToolCount: 0, duration: 20_000, timestamp: 1, toolUseId: "workflow-1",
    }
    // A version-23 runtime never sent the open episode: the card decodes with a stopped clock.
    expect(decode(version23)).toEqual(version23)
    const running = {
      ...version23, activeStartedAt: 1_000, activity: { name: "Read", detail: "a.ts" }, summary: "Fixed the issue",
    }
    expect(decode(encode(running))).toEqual(running)
  })

  it("carries the sender of a message row and the words of the person it attached", () => {
    const row = {
      kind: "userMessage" as const, id: "msg:child-1:call-1", content: "Which parser?", timestamp: 1, pending: false, injected: false,
      from: { sessionId: "child-1", name: "Parser fix", relation: "child" as const, personWords: "use the old one" },
    }
    expect(decode(encode(row))).toEqual(row)
  })
})
