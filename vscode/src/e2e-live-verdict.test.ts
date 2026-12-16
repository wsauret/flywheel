import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { liveTransportVerdict, observeLiveBlocks, type LiveTransportBlock } from "../scripts/e2e-live-verdict.js"

const user = { kind: "userMessage", id: "user-1", content: "probe" } satisfies LiveTransportBlock
const text = { kind: "text", id: "text-1", content: "complete" } satisfies LiveTransportBlock
const thinking = { kind: "thinking", id: "thinking-1", content: "working" } satisfies LiveTransportBlock
const tool = { kind: "tool", id: "tool-1" } satisfies LiveTransportBlock
const error = { kind: "system", id: "error-1", level: "error", message: "provider unavailable" } satisfies LiveTransportBlock
const info = { kind: "system", id: "info-1", level: "info", message: "connected" } satisfies LiveTransportBlock

describe("live transport verdict", () => {
  test("passes on a rendered terminal error after the failed session becomes absent", () => {
    assert.deepEqual(liveTransportVerdict([user, error], "absent", "connected"), {
      kind: "passed",
      terminal: "system_error",
    })
  })

  test("waits while the connection recovers, even with terminal transcript evidence retained", () => {
    assert.equal(liveTransportVerdict([user, text], "idle", "recovering").kind, "pending")
  })

  test("fails when the runtime connection closes", () => {
    assert.deepEqual(liveTransportVerdict([user], "idle", "closed"), {
      kind: "failed",
      reason: "runtime connection closed",
    })
  })

  test("waits for nonempty assistant text and an idle session before passing", () => {
    const seen = new Map<string, LiveTransportBlock>()
    observeLiveBlocks(seen, [user, thinking, tool, info, { ...text, content: "" }])
    assert.deepEqual(liveTransportVerdict([...seen.values()], "idle", "connected"), {
      kind: "pending", reason: "no terminal transcript outcome",
    })
    observeLiveBlocks(seen, [text])
    assert.deepEqual([...seen.values()], [user, thinking, tool, info, text])
    assert.deepEqual(liveTransportVerdict([...seen.values()], "generating", "connected"), {
      kind: "pending", reason: "session activity is generating",
    })
    assert.deepEqual(liveTransportVerdict([...seen.values()], "idle", "connected"), {
      kind: "passed",
      terminal: "assistant_text",
    })
  })

  test("replaces a provisional tool with its canonical question block", () => {
    const seen = new Map<string, LiveTransportBlock>()
    observeLiveBlocks(seen, [{ kind: "tool", id: "call-1" }])
    observeLiveBlocks(seen, [{ kind: "question", toolUseId: "call-1" }])

    assert.deepEqual([...seen.values()], [{ kind: "question", toolUseId: "call-1" }])
  })
})
