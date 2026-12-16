import { describe, expect, it } from "bun:test"

import { redactMessage } from "../../../../../src/orchestration/session/conversation/redact-message.js"
import type { ContentBlock } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { LlmToolOutputPart } from "../../../../../src/infra/providers/llm/tool-output-part-schema.js"

describe("redactMessage", () => {
  const recognizedSecret = ["sk", "proj", "aB3".repeat(12)].join("-")
  it("masks a toolResult text part and passes an image part through", () => {
    const content: LlmToolOutputPart[] = [
      { type: "text", text: `OPENAI_API_KEY=${recognizedSecret}` },
      { type: "image", mediaType: "image/png", data: "base64data" },
    ]
    const out = redactMessage({ kind: "toolResult", toolUseId: "t1", content }, false)
    expect(out).toEqual({
      kind: "toolResult", toolUseId: "t1",
      content: [
        { type: "text", text: "OPENAI_API_KEY=[redacted secret]" },
        { type: "image", mediaType: "image/png", data: "base64data" },
      ],
    })
    expect(redactMessage(out, false)).toEqual(out)
  })

  it("masks assistant text without changing signed thinking or safe tool arguments", () => {
    const out = redactMessage({
      kind: "assistant", stopReason: "tool_use",
      content: [
        { type: "thinking", thinking: `DB_PASSWORD=${recognizedSecret}`, signature: "sig-abc" },
        { type: "text", text: `step 3 completed in 404ms, GITHUB_TOKEN=${recognizedSecret}` },
        { type: "tool_use", id: "u1", name: "bash", input: { cmd: "ls" } },
      ],
    }, false)
    expect(out).toEqual({
      kind: "assistant", stopReason: "tool_use",
      content: [
        { type: "thinking", thinking: `DB_PASSWORD=${recognizedSecret}`, signature: "sig-abc" },
        { type: "text", text: "step 3 completed in 404ms, GITHUB_TOKEN=[redacted secret]" },
        { type: "tool_use", id: "u1", name: "bash", input: { cmd: "ls" } },
      ],
    })
  })

  it("redacts secret string leaves inside a tool_use input, preserving structure", () => {
    const content: ContentBlock[] = [
      {
        type: "tool_use",
        id: "u1",
        name: "bash",
        input: {
          command: `curl -H 'Authorization: Bearer ${recognizedSecret}' https://api.example.com`,
          timeout: 30,
          flags: ["--silent", `API_KEY=${recognizedSecret}`],
        },
      },
    ]
    const out = redactMessage({ kind: "assistant", content }, false)
    if (out.kind !== "assistant" || typeof out.content === "string") throw new Error("expected assistant blocks")
    const [toolUse] = out.content
    if (toolUse?.type !== "tool_use") throw new Error("expected tool_use block")
    const command = toolUse.input.command
    if (typeof command !== "string") throw new Error("expected command string")
    expect(command).not.toContain(recognizedSecret)
    expect(command).toContain("[redacted secret]")
    // Non-secret structure and scalars are preserved.
    expect(toolUse.input.timeout).toBe(30)
    expect(toolUse.id).toBe("u1")
    expect(toolUse.name).toBe("bash")
    const flags = toolUse.input.flags
    if (!Array.isArray(flags)) throw new Error("expected flags array")
    expect(flags[0]).toBe("--silent")
    expect(flags[1]).toBe("API_KEY=[redacted secret]")
  })

  it("masks a produced (non-human) user text block and passes a user image block through", () => {
    const content: ContentBlock[] = [
      { type: "text", text: `SECRET_TOKEN=${recognizedSecret}` },
      { type: "image", mediaType: "image/jpeg", data: "imgdata" },
    ]
    const out = redactMessage({ kind: "user", content }, false)
    if (out.kind !== "user" || typeof out.content === "string") throw new Error("expected user blocks")
    const [text, image] = out.content
    if (text?.type !== "text") throw new Error("expected text block")
    expect(text.text).toBe("SECRET_TOKEN=[redacted secret]")
    expect(image).toEqual({ type: "image", mediaType: "image/jpeg", data: "imgdata" })
  })

  it("preserves human secrets without stamping a system origin", () => {
    const content = `AUTH_TOKEN=${recognizedSecret}`
    expect(redactMessage({ kind: "user", content }, true)).toEqual({ kind: "user", content })
    expect(redactMessage({ kind: "user", content: [{ type: "text", text: content }] }, true))
      .toEqual({ kind: "user", content: [{ type: "text", text: content }] })
  })

  it("keeps the runtime-notice label and the request framing of a produced user message while it masks its text", () => {
    expect(redactMessage({ kind: "user", content: `AUTH_TOKEN=${recognizedSecret}`, runtimeNotice: true }, false))
      .toEqual({ kind: "user", content: "AUTH_TOKEN=[redacted secret]", origin: "system", runtimeNotice: true })
    expect(redactMessage({ kind: "user", content: `AUTH_TOKEN=${recognizedSecret}`, framing: "claude" }, false))
      .toEqual({ kind: "user", content: "AUTH_TOKEN=[redacted secret]", origin: "system", framing: "claude" })
  })

  it("masks compaction summaries", () => {
    expect(redactMessage({ kind: "compactionSummary", content: `PASSWORD=${recognizedSecret}` }, false))
      .toEqual({ kind: "compactionSummary", content: "PASSWORD=[redacted secret]" })
  })

  it("keeps a content-substitution decision and masks a secret in its note", () => {
    const contentRepair = { kind: "withhold", toolUseId: "t1", partIndex: 0, partKind: "text" } as const
    const decision = redactMessage({ kind: "system", content: `Refused: AUTH_TOKEN=${recognizedSecret}`, contentRepair }, false)
    expect(decision).toEqual({ kind: "system", content: "Refused: AUTH_TOKEN=[redacted secret]", contentRepair })
  })
})
