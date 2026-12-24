import { describe, expect, it } from "bun:test"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { copyAnswerSurface } from "../../../../src/tui/shell/copy-answer-surface.js"
import type { CopyOutcome } from "../../../../src/tui/terminal/clipboard.js"

const CHAT_ANSWER = "Run\n\n```sh\nbun test\n```"

function surface(outcome: CopyOutcome, agent?: string) {
  const copied: string[] = []
  const toasts: { message: string; variant: string }[] = []
  type Deps = Parameters<typeof copyAnswerSurface>[0]
  const visibleRange: Deps["services"]["transcripts"]["visibleRange"] = (sessionId) => {
    const blocks: FrontendOutputBlock[] = [{ kind: "text", id: "a", content: sessionId === "agent" ? "Agent words" : CHAT_ANSWER, timestamp: 1 }]
    return {
      status: { kind: "complete" }, source: { kind: "live" }, totalBlocks: 1, heightEstimates: [], blocks, seedEpoch: 0, generation: 0,
      window: { startBlockIndex: 0, endBlockIndex: 0, hasBefore: false, hasAfter: false, contentBytes: 0, estimatedRows: 1 },
    }
  }
  const open = copyAnswerSurface({
    signals: { foregroundId: () => "chat", statusView: () => undefined },
    services: { showToast: ({ message, variant }) => { toasts.push({ message, variant }) }, transcripts: { visibleRange } },
    transcriptInView: { currentAgent: () => agent === undefined ? undefined : { active: () => true, sessionId: agent, editable: () => true, openModel: () => {}, kind: "subagent" } },
    client: { query: async () => { throw new Error("The terminal holds the answer") } },
    clipboard: { copy: async (text) => { copied.push(text); return outcome } },
  })
  return { open, copied, toasts }
}

describe("the Copy answer surface", () => {
  it("says where the text went, and how to copy a code block only after a copy", async () => {
    for (const [outcome, argument, text, message, variant] of [
      ["clipboard", undefined, CHAT_ANSWER, "Answer copied to clipboard. Use /copy 1 for its code block", "info"],
      ["requested", undefined, CHAT_ANSWER, "Asked the terminal to copy the answer. Use /copy 1 for its code block", "info"],
      ["tmux", "1", "bun test", "Code block copied to the tmux buffer", "info"],
      ["nothing", undefined, CHAT_ANSWER, "Nothing was copied", "warning"],
    ] as const) {
      const { open, copied, toasts } = surface(outcome)
      await open(argument === undefined ? {} : { argument })
      expect(copied).toEqual([text])
      expect(toasts).toEqual([{ message, variant }])
    }
  })

  it("leaves the clipboard alone when it refuses", async () => {
    const { open, copied, toasts } = surface("clipboard")
    await open({ argument: "2" })
    expect(copied).toEqual([])
    expect(toasts).toEqual([{ message: "The last answer has only code block 1", variant: "warning" }])
  })

  it("copies from the agent in view, not from its parent chat", async () => {
    const { open, copied } = surface("clipboard", "agent")
    await open({})
    expect(copied).toEqual(["Agent words"])
  })
})
