import { RGBA } from "@opentui/core"
import { describe, expect, it } from "bun:test"
import { marked } from "marked"
import { toFileUri } from "../../../../../src/infra/platform/files/paths.js"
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

function render(markdown: string, as: MarkdownStyles = styles) {
  configureMarkdownLexer()
  return marked.lexer(markdown).flatMap((token) => renderMarkdownToken(token, as))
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
  const agent = { ...styles, references: { directory: "/repo" } }
  const links = (markdown: string, as: MarkdownStyles) => render(markdown, as).filter((chunk) => chunk.link).map((chunk) => [chunk.text, chunk.link?.url])

  it("keeps plain paths unlinked", () => {
    const text = "see src/app.ts and src/app.ts:42 for details"
    expect(plainOf(render(text, agent))).toBe(text)
    expect(links(text, agent)).toEqual([])
  })

  it("links a path in an agent's code to its file, whole, and leaves other code alone", () => {
    const chunks = render("run `git status` then open `src/app.ts` at `src/app.ts:42:3` with `RELAY_DEBUG`", agent)
    expect(plainOf(chunks)).toBe("run git status then open src/app.ts at src/app.ts:42:3 with RELAY_DEBUG")
    expect(chunks.filter((chunk) => chunk.link).map((chunk) => [chunk.text, chunk.link?.url])).toEqual([
      ["src/app.ts", toFileUri("src/app.ts", "/repo")], ["src/app.ts:42:3", toFileUri("src/app.ts", "/repo")],
    ])
    expect(chunks.filter((chunk) => chunk.fg?.equals(codeColor)).map((chunk) => chunk.text)).toEqual(["git status", "RELAY_DEBUG"])
  })

  it("links no relative path in code without a directory", () => {
    expect(links("`src/app.ts:42`", { ...styles, references: { directory: undefined } })).toEqual([])
  })

  it("opens a linked file from the session's directory, and adds the line to a text that only names the file", () => {
    const app = toFileUri("src/app.ts", "/repo")
    expect(links("[app.ts](src/app.ts:64) [the app](src/app.ts:64) [`src/app.ts:64`](src/app.ts:64)", agent))
      .toEqual([["app.ts", app], [":64", app], ["the app", app], ["src/app.ts:64", app]])
  })

  it("shows a bare pull request address as its name in an agent's prose, and as written in a person's", () => {
    const address = "https://github.com/acme/flywheel/pull/1612"
    const markdown = `${address} and [#1598](https://github.com/acme/flywheel/pull/1598)`
    const other = ["#1598", "https://github.com/acme/flywheel/pull/1598"]
    expect(links(markdown, agent)).toEqual([["flywheel #1612", address], other])
    expect(links(markdown, styles)).toEqual([[address, address], other])
  })
})
