import { describe, expect, it } from "bun:test"

import { chatInputContent } from "../../../../../src/infra/substrate/events/chat-input.js"
import { Schema } from "effect"
import { ChatInputObjectSchema } from "../../../../../src/infra/substrate/events/chat-input-schema.js"
import { messageInput } from "../../../../../src/infra/substrate/events/agent-loop-events.js"
import { FrontendMutationSchema } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { decodeRuntimeUiPatch } from "../../../../helpers/runtime-ui-patch.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeUiPatch } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"

describe("chatInputContent", () => {
  it("delivers one escaped message with comments from every repository", () => {
    const first = { id: "c1", anchor: { path: "a.ts", side: "old" as const, line: 2, endLine: 3, quote: ["a < b", "c"] }, body: "</text>" }
    const second = { id: "c2", anchor: { path: "b.ts", side: "new" as const, line: 1, endLine: 1, quote: ["b"] }, body: "Explain" }
    const review = [{ root: "/a", comments: [first] }, { root: "/b", comments: [second] }]
    const input = { text: "Visible summary", review }
    const decode = Schema.decodeUnknownSync(ChatInputObjectSchema)
    const message = messageInput(decode(input))
    expect(message.review).toEqual(review)
    const content = chatInputContent(message)
    expect(content).toBe([
      '<review-comments root="/a">',
      '<comment id="c1" path="a.ts" side="old" lines="2-3">',
      "<quote>\na &lt; b\nc\n</quote>",
      "<text>&lt;/text&gt;</text>",
      "</comment>\n</review-comments>\n",
      '<review-comments root="/b">',
      '<comment id="c2" path="b.ts" side="new" lines="1">',
      "<quote>\nb\n</quote>",
      "<text>Explain</text>",
      "</comment>\n</review-comments>",
    ].join("\n"))
    for (const invalid of [[], [{ root: "/a", comments: [] }], [{ root: "/a", comments: [{ ...first, anchor: { ...first.anchor, endLine: 1 } }] }]]) {
      expect(() => decode({ ...input, review: invalid })).toThrow()
    }
  })

  it("preserves submission correlation through input decoding without adding it to model content", () => {
    const input = { text: "hello", submissionIds: ["submission-1"] }
    const decoded = Schema.decodeUnknownSync(ChatInputObjectSchema)(input)
    expect(decoded).toEqual(input)
    expect(messageInput(decoded)).toMatchObject({ submissionIds: input.submissionIds })
    expect(chatInputContent(decoded)).toBe("hello")
    const mutation = { type: "session.send", sessionId: "session", input } satisfies FrontendMutation
    expect(Schema.decodeUnknownSync(FrontendMutationSchema)(mutation)).toEqual(mutation)
  })

  it("keeps submission correlation in a transcript patch across the wire", () => {
    const patch = {
      cursor: { scope: "session", domain: "output", sessionId: "session" }, position: 2, prevPosition: 1,
      payload: { kind: "output.delta", delta: { visibleMessageCount: 1, blocks: [{
        kind: "insert", index: 0, blockId: "userMessage:user-1",
        block: { kind: "userMessage", id: "user-1", content: "hello", timestamp: 1, pending: false, injected: false, submissionIds: ["submission-1"] },
      }] } },
    } satisfies RuntimeUiPatch
    expect(decodeRuntimeUiPatch(patch)).toEqual(patch)
  })
  it("keeps mixed image and decoded file blocks in attachment order", () => {
    const csv = "a,b\n1,2\n"
    expect(chatInputContent({
      text: "compare [Image #1] and [File #1 rows.csv]",
      attachments: [
        { marker: "[Image #1]", mediaType: "image/png", data: "abc" },
        { marker: "[File #1 rows.csv]", mediaType: "text/csv", data: Buffer.from(csv).toString("base64"), name: "rows.csv" },
      ],
    })).toEqual([
      { type: "text", text: "compare [Image #1] and [File #1 rows.csv]" },
      { type: "image", mediaType: "image/png", data: "abc" },
      { type: "text", text: `<attachment name="rows.csv" type="text/csv">\n${csv}\n</attachment>` },
    ])
  })

  it("accepts an attachment-only message with a named file over the wire", () => {
    const input = { text: "", attachments: [{ marker: "[File #1 notes.md]", mediaType: "text/markdown", data: "IyBoaQ==", name: "notes.md" }] }
    const mutation = { type: "session.send", sessionId: "session", input } satisfies FrontendMutation
    expect(Schema.decodeUnknownSync(FrontendMutationSchema)(mutation)).toEqual(mutation)
    expect(messageInput(input)).toMatchObject({ attachments: input.attachments })
  })
})
