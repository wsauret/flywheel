import { RGBA, createTextAttributes } from "@opentui/core"
import { describe, expect, it } from "bun:test"
import { marked, type Token, type Tokens } from "marked"
import { buildTableModel, gridColumnWidths } from "../../../../../src/tui/transcript/output-blocks/markdown/markdown-table-helpers.js"
import type { MarkdownStyles } from "../../../../../src/tui/transcript/output-blocks/markdown/markdown-styles.js"
import { BOLD, ITALIC, UNDERLINE } from "../../../../../src/tui/terminal/text-attributes.js"

const DIM = createTextAttributes({ dim: true })

const codeColor = RGBA.fromInts(1, 2, 3, 255)
const linkColor = RGBA.fromInts(4, 5, 6, 255)

const styles: MarkdownStyles = {
  h1: { attr: BOLD },
  h2: { attr: BOLD },
  h3: { attr: BOLD },
  h4: { attr: BOLD },
  h5: { attr: BOLD },
  h6: { attr: BOLD },
  strong: { attr: BOLD },
  emphasis: { attr: ITALIC },
  code: { attr: 0, fg: codeColor },
  codeBlock: { attr: 0, fg: codeColor },
  link: { attr: UNDERLINE, fg: linkColor },
  listMarker: { attr: 0 },
  blockquoteBody: { attr: ITALIC },
  blockquoteBar: { attr: 0 },
  horizontalRule: { attr: 0 },
  image: { attr: 0 },
}

// marked's open `Tokens.Generic` arm (`type: string`) keeps a `type` check from
// narrowing to the concrete interface the lexer emits, so the predicate pins it.
function isTable(token: Token): token is Tokens.Table {
  return token.type === "table"
}

function table(markdown: string): Tokens.Table {
  const token = marked.lexer(markdown).find(isTable)
  if (!token) throw new Error("fixture did not produce a table")
  return token
}

describe("buildTableModel", () => {
  it("sizes columns from their widest cell and protects at most twelve of its columns", () => {
    const huge = "x".repeat(190)
    const model = buildTableModel(
      table(`| A | B | Name |\n| --- | --- | --- |\n| alpha beta | z | ${huge} |\n| x | wider content here |\n`),
      styles,
    )

    expect(model.columns[2]).toMatchObject({ minWidth: 12, maxWidth: 190 })
    expect(model.rows[1]?.map((cell) => cell.plain)).toEqual(["x", "wider content here", ""])

    expect(model.columns[0]).toMatchObject({ minWidth: 10, maxWidth: "alpha beta".length })
    expect(model.columns[1]).toMatchObject({ minWidth: 12, maxWidth: "wider content here".length })
  })

  it("centers bold headers and applies default and explicit body alignment", () => {
    const model = buildTableModel(
      table("| Default | L | C | R |\n| --- | :--- | :---: | ---: |\n| a | left | center | right |\n"),
      styles,
    )

    expect(model.header.map((cell) => cell.align)).toEqual(["center", "center", "center", "center"])
    expect((model.header[0]?.chunks[0]?.attributes ?? 0) & BOLD).toBe(BOLD)
    expect(model.columns.map((c) => c.align)).toEqual([null, "left", "center", "right"])
    expect(model.rows[0]?.map((c) => c.align)).toEqual(["left", "left", "center", "right"])
  })

  it("keeps cached grid and card-value colors and attributes without terminal dimming", () => {
    const model = buildTableModel(
      table("| **Label** | Value |\n| --- | --- |\n| [link](https://example.com) | `code` and **bold** |\n"),
      styles,
    )

    const allChunks = [
      ...model.header.flatMap((cell) => cell.chunks),
      ...model.rows.flatMap((row) => row.flatMap((cell) => cell.chunks)),
    ]
    expect(allChunks.length).toBeGreaterThan(0)
    expect(allChunks.every((c) => ((c.attributes ?? 0) & DIM) === 0)).toBe(true)

    const boldHeader = model.header[0]?.chunks[0]
    expect(((boldHeader?.attributes ?? 0) & BOLD)).toBe(BOLD)

    const linkChunk = model.rows[0]?.[0]?.chunks.find((c) => c.link?.url === "https://example.com")
    expect(linkChunk?.fg).toBe(linkColor)
    expect(((linkChunk?.attributes ?? 0) & UNDERLINE)).toBe(UNDERLINE)

    const codeChunk = model.rows[0]?.[1]?.chunks.find((c) => c.text === "code")
    expect(codeChunk?.fg).toBe(codeColor)

    const boldBodyChunk = model.rows[0]?.[1]?.chunks.find((c) => c.text === "bold")
    expect(((boldBodyChunk?.attributes ?? 0) & BOLD)).toBe(BOLD)

    expect(model.cardLabels[0]).toBe("Label")
    expect(model.rows[0]?.[1]?.chunks.map((c) => c.text).join(""))
      .toBe("code and bold")
  })
})

describe("gridColumnWidths", () => {
  const grid = (widths: readonly number[]) => widths.reduce((sum, width) => sum + width + 1, 1)

  it("gives way to cards when the narrowest grid is wider than the pane", () => {
    const model = buildTableModel(
      table("| Name | Left | Center | Right |\n| --- | :--- | :---: | ---: |\n| a much longer name | 1 | 22 | 333 |\n"),
      styles,
    )

    expect(gridColumnWidths(model, 32)).toEqual([12, 4, 6, 5])
    expect(gridColumnWidths(model, 31)).toBeUndefined()
  })

  it("fills the pane exactly at every width that is too narrow for the full text", () => {
    const headers = ["Configuration parameter name", "Default production value", "Maximum permitted concurrency", "Responsible maintenance team", "Documentation reference identifier"]
    const model = buildTableModel(table(`| ${headers.join(" | ")} |\n${"| --- ".repeat(5)}|\n| retries | 3 | 10 | platform | DOC-1 |\n`), styles)
    const full = grid(headers.map((header) => header.length))

    for (let pane = 66; pane <= full; pane++) expect(grid(gridColumnWidths(model, pane) ?? [])).toBe(pane)
    expect(gridColumnWidths(model, full + 40)).toEqual(headers.map((header) => header.length))
  })

  it("gives way to cards when a row would wrap past four lines", () => {
    const wrapped = (cells: number) => buildTableModel(table(`| A |\n| --- |\n| ${"w".repeat(cells)} |\n`), styles)

    expect(gridColumnWidths(wrapped(12 * 4), 14)).toEqual([12])
    expect(gridColumnWidths(wrapped(12 * 4 + 1), 14)).toBeUndefined()
  })
})
