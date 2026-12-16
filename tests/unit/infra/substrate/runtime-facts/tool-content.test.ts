import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"

import { extractContent, TOOL_CONTENT_INLINE_MAX_BYTES } from "../../../../../src/infra/substrate/runtime-facts/tool-content.js"

describe("extractContent", () => {
  test("text at the inline threshold stays inline", () => {
    const text = "a".repeat(TOOL_CONTENT_INLINE_MAX_BYTES)
    expect(extractContent(text)).toEqual({ kind: "inline", text })
  })

  test("one UTF-8 byte over the threshold becomes a reference and a content row", () => {
    const text = `é${"a".repeat(TOOL_CONTENT_INLINE_MAX_BYTES - 1)}`

    const sha256 = createHash("sha256").update(text, "utf8").digest("hex")
    const extracted = extractContent(text)

    if (extracted.kind !== "reference") throw new Error("expected a reference")
    expect(extracted.reference).toEqual({
      sha256,
      bytes: TOOL_CONTENT_INLINE_MAX_BYTES + 1,
      preview: `${text.slice(0, 240)}...`,
    })
    expect(extracted.row).toEqual({
      sha256,
      content: text,
      bytes: TOOL_CONTENT_INLINE_MAX_BYTES + 1,
    })
  })
})
