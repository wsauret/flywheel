import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import { createComponent } from "solid-js/web"
import { plainOf } from "../../../../../src/tui/transcript/output-blocks/markdown/format-token.js"
import type { MarkdownStyles, StyleSpec } from "../../../../../src/tui/transcript/output-blocks/markdown/markdown-styles.js"
import { renderToLineModel, TEXT_SEGMENT_LINES, type MarkdownSegment } from "../../../../../src/tui/transcript/output-blocks/markdown/line-model.js"
import { TextBlock } from "../../../../../src/tui/transcript/output-blocks/messages/text-block.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"

const style: StyleSpec = { attr: 0 }
const styles: MarkdownStyles = {
  h1: style, h2: style, h3: style, h4: style, h5: style, h6: style,
  strong: style, emphasis: style, code: style, codeBlock: style,
  link: style, listMarker: style, blockquoteBody: style, blockquoteBar: style,
  horizontalRule: style, image: style,
}

/** Flatten a segment model to plain text lines. Blank segments are source-authored spacer rows. */
function modelToPlainLines(model: MarkdownSegment[]): string[] {
  const out: string[] = []
  for (let i = 0; i < model.length; i++) {
    const seg = model[i]!
    switch (seg.kind) {
      case "text":
        for (const line of seg.lines) out.push(plainOf(line))
        break
      case "blank":
        out.push("")
        break
      case "code": {
        const lines = seg.text.split("\n")
        if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
        for (const line of lines) out.push(line)
        break
      }
      case "table": {
        const header = seg.token.header.map((c) => c.text).join(" | ")
        out.push(header)
        for (const row of seg.token.rows) out.push(row.map((c) => c.text).join(" | "))
        break
      }
      case "blockquote": {
        const lines = seg.token.text.split("\n")
        if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
        for (const line of lines) out.push(line)
        break
      }
      default: {
        const exhaustive: never = seg
        throw new Error(`Unhandled segment kind: ${String(exhaustive)}`)
      }
    }
  }
  return out
}

function fullPlain(source: string): string[] {
  return modelToPlainLines(renderToLineModel(source, styles))
}

describe("renderToLineModel source spacing", () => {
  it("renders HTML-like angle-bracket text literally", () => {
    // marked's html/tag tokenizers are disabled in configureMarkdownLexer; <pipeline>
    // must survive as literal text.
    expect(fullPlain("**Deploy <pipeline> now**")).toEqual(["Deploy <pipeline> now"])
    expect(fullPlain("`x` <pipeline>_<subtype>_changelog")).toEqual(["x <pipeline>_<subtype>_changelog"])
  })

  it("preserves one blank line before later multi-paragraph ordered list items", () => {
    const lines = fullPlain("1. **One.**\n\n   body one.\n\n2. **Two.**\n\n   body two.")
    expect(lines).toEqual(["1. One.", "", "body one.", "", "2. Two.", "", "body two."])
  })

  it("separates a paragraph and successive lists by exactly one line break", () => {
    // Shift+enter produces a single newline; the interrupting list has no
    // `space` token, so the fold must own the line break.
    // A list already emits its trailing newline, so the next needs no extra break.
    const lines = fullPlain("Questions:\n1. why\n2. how\n- a\n- b\n1. c")
    expect(lines).toEqual(["Questions:", "1. why", "2. how", "- a", "- b", "1. c"])
  })
})

describe("renderToLineModel segmentation", () => {
  it("emits code as its own breakout segment, prose as text segments", () => {
    const model = renderToLineModel("Before.\n\n```ts\nconst x = 1\n```\n\nAfter.", styles)
    expect(modelToPlainLines(model)).toEqual(["Before.", "", "const x = 1", "", "After."])
    expect(model.map((s) => s.kind)).toEqual(["text", "blank", "code", "blank", "text"])
  })

  it("emits blockquotes between paragraphs with source-authored spacing", () => {
    const model = renderToLineModel("Para one.\n\n> quoted\n\nPara two.", styles)
    expect(model.map((s) => s.kind)).toEqual(["text", "blank", "blockquote", "blank", "text"])
    expect(modelToPlainLines(model)).toEqual(["Para one.", "", "quoted", "", "Para two."])
  })

  it("preserves leading, internal and trailing blanks with one text segment per paragraph", () => {
    // Render #1's fix: narration must never accumulate into one since-last-
    // breakout segment, or every streaming flush rebuilds the whole run.
    const model = renderToLineModel("\n\na\n\nb\n\n\nc\n\n\n\nd\n\n", styles)
    expect(model.map((s) => s.kind)).toEqual([
      "blank", "blank", "text", "blank", "text", "blank", "blank", "text",
      "blank", "blank", "blank", "text", "blank", "blank",
    ])
    expect(modelToPlainLines(model)).toEqual(["", "", "a", "", "b", "", "", "c", "", "", "", "d", "", ""])
  })

  it("bounds a long paragraph to text segments of TEXT_SEGMENT_LINES lines split at hard line breaks", () => {
    // Each text segment is one renderable, and its update cost grows with its
    // line count, so no segment may hold an unbounded paragraph.
    const lines = Array.from({ length: TEXT_SEGMENT_LINES * 2 + 5 }, (_, i) => `line ${i}`)
    const model = renderToLineModel(lines.join("\n"), styles)
    expect(model.map((s) => s.kind === "text" ? s.lines.length : s.kind)).toEqual([TEXT_SEGMENT_LINES, TEXT_SEGMENT_LINES, 5])
    expect(modelToPlainLines(model)).toEqual(lines)
  })

  it("appends no phantom blanks after a message-ending code block", () => {
    // Regression: pushTrailingBreakoutNewlines counted every newline in the
    // code token's raw, so a message ending in an N-line fence gained ~N
    // blank rows below it.
    const model = renderToLineModel("Prompt:\n\n```\nline one\nline two\nline three\n```", styles)
    expect(model.map((s) => s.kind)).toEqual(["text", "blank", "code"])
    const closed = renderToLineModel("Prompt:\n\n```\nline one\nline two\n```\n", styles)
    expect(closed.map((s) => s.kind)).toEqual(["text", "blank", "code"])
  })

  it("separates a table from following text without adding space at the end", () => {
    const kinds = (tail: string) => renderToLineModel("| A |\n|---|\n| 1 |" + tail, styles).map((s) => s.kind)
    expect(kinds("")).toEqual(["table"])
    expect(kinds("\n\n")).toEqual(["table", "blank"])
    expect(kinds("\n## Next")).toEqual(["table", "blank", "text"])
    expect(kinds("\n\nNext")).toEqual(["table", "blank", "text"])
  })

  it("emits no external blanks for an unclosed streaming fence ending in blank lines", () => {
    // While a fence is still open, marked keeps trailing newlines in both raw
    // and text; the blanks already render inside the code block, so the fold
    // must not append them again as external blank segments.
    const model = renderToLineModel("```\na\n\n\n", styles)
    expect(model.map((s) => s.kind)).toEqual(["code"])
    expect(model[0]?.kind === "code" ? model[0].text : null).toBe("a\n\n")
  })

  it("shows the blank last lines of a closed fence once each", () => {
    expect(renderToLineModel("```\na\n\n\n```", styles)).toEqual([{ kind: "code", lang: "", text: "a\n\n" }])
  })

  it.each([
    ["paragraph", "Changed files:\n  src/a.ts\n    src/b.ts", ["Changed files:", "  src/a.ts", "    src/b.ts"]],
    ["underlined heading", "output:\n  summary: x\n---", ["output:", "  summary: x"]],
  ])("keeps the indentation of the lines of a %s", (_name, source, lines) => {
    expect(modelToPlainLines(renderToLineModel(source, styles))).toEqual(lines)
  })
})

/** Renders an assistant text block followed by a marker block, and answers
 *  the visible rows each time the content changes. The marker shows where the
 *  block ends, so a trailing blank row of the block is visible. */
async function renderAssistantBlock(settled: boolean, sources: readonly string[]): Promise<string[][]> {
  const [content, setContent] = createSignal(sources[0] ?? "")
  const result = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark",
    get children() {
      return [
        createComponent(TextBlock, { get block() { return { kind: "text" as const, id: "reply", content: content(), timestamp: 1 } }, settled }),
        createComponent(TextBlock, { block: { kind: "text", id: "end", content: "END", timestamp: 2 }, settled: true }),
      ]
    },
  }), { width: 40, height: 10 })
  try {
    const frames: string[][] = []
    for (const source of sources) {
      setContent(source)
      await result.renderOnce()
      const rows = result.captureCharFrame().split("\n").map((row) => row.trimEnd())
      frames.push(rows.slice(0, rows.findIndex((row) => row.includes("END")) + 1))
    }
    return frames
  } finally {
    result.renderer.destroy()
  }
}

describe("TextBlock assistant progress", () => {
  const compact = ["\u2022 First paragraph.", "", "  Second paragraph.", "\u2022 END"]

  it("shows internal blank lines but no trailing rows", async () => {
    expect(await renderAssistantBlock(true, ["First paragraph.\n\nSecond paragraph.\n\n"])).toEqual([compact])
  })

  it("stays compact as streaming text grows past trailing newlines", async () => {
    const frames = await renderAssistantBlock(false, ["First paragraph.\n", "First paragraph.\n\n", "First paragraph.\n\nSecond paragraph.\n\n"])
    expect(frames).toEqual([["\u2022 First paragraph.", "\u2022 END"], ["\u2022 First paragraph.", "\u2022 END"], compact])
  })
})
