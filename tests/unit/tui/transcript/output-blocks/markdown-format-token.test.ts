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

describe("markdown paths", () => {
  it("keeps plain paths unlinked and folds spaces into the preceding words", () => {
    const text = "see src/app.ts and src/app.ts:42 for details"
    const chunks = render(text)
    expect(plainOf(chunks)).toBe(text)
    expect(chunks.some((chunk) => chunk.link)).toBe(false)
    expect(chunks.some((chunk) => /^\s/.test(chunk.text))).toBe(false)
  })

  it("styles inline code without linking commands, paths or line references", () => {
    const chunks = render("run `git status` then open `src/app.ts` at `src/app.ts:42:3`")
    expect(chunks.some((chunk) => chunk.link)).toBe(false)
    expect(chunks.filter((chunk) => chunk.fg?.equals(codeColor)).map((chunk) => chunk.text))
      .toEqual(["git status", "src/app.ts", "src/app.ts:42:3"])
  })
})
