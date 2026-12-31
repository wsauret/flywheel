import { RGBA } from "@opentui/core"
import { describe, expect, it } from "bun:test"
import { marked } from "marked"
import { configureMarkdownLexer, renderMarkdownToken, plainOf } from "../../../../../src/tui/transcript/output-blocks/markdown/format-token.js"
import type { MarkdownStyles } from "../../../../../src/tui/transcript/output-blocks/markdown/markdown-styles.js"

const codeColor = RGBA.fromInts(1, 2, 3, 255)
const style = { attr: 0 }

const styles: MarkdownStyles = {
  h1: style,
  h2: style,
  h3: style,
  h4: style,
  h5: style,
  h6: style,
  strong: style,
  emphasis: style,
  code: { ...style, fg: codeColor },
  codeBlock: style,
  link: style,
  listMarker: style,
  blockquoteBody: style,
  blockquoteBar: style,
  horizontalRule: style,
  image: style,
}

function render(markdown: string) {
  configureMarkdownLexer()
  return marked.lexer(markdown).flatMap((token) => renderMarkdownToken(token, styles))
}

describe("markdown spacing", () => {
  it.each([
    ["bold then code", "**Evidence:** `bin/cli.ts` parses", "Evidence: bin/cli.ts parses"],
    ["code then code", "`a` `b`", "a b"],
    ["link then code", "[l](https://example.com) `c`", "l c"],
    ["bold then bold in a list item", "- **x** **y**", "- x y"],
    ["bold lines", "**x**\n**y**", "x\ny"],
  ])("keeps the source whitespace between adjacent spans: %s", (_name, markdown, shown) => {
    expect(plainOf(render(markdown))).toBe(shown)
  })
})

describe("markdown paths", () => {
  it("keeps plain paths unlinked", () => {
    const text = "see src/app.ts and src/app.ts:42 for details"
    const chunks = render(text)
    expect(plainOf(chunks)).toBe(text)
    expect(chunks.some((chunk) => chunk.link)).toBe(false)
  })

  it("styles inline code without linking commands, paths or line references", () => {
    const chunks = render("run `git status` then open `src/app.ts` at `src/app.ts:42:3`")
    expect(chunks.some((chunk) => chunk.link)).toBe(false)
    expect(chunks.filter((chunk) => chunk.fg?.equals(codeColor)).map((chunk) => chunk.text))
      .toEqual(["git status", "src/app.ts", "src/app.ts:42:3"])
  })
})
