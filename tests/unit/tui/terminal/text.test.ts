import { describe, it, expect } from "bun:test"
import { BoxRenderable, TextRenderable, fg } from "@opentui/core"
import { testRender } from "../../../helpers/tui-render.js"
import { displayWidth, fitChunks, shareWidth, truncateToWidth, useWrappedLineCount, wrapToWidth } from "../../../../src/tui/terminal/text"

describe("wrappedLineCount", () => {
  it("still matches native text rows after a terminal reply changes the width method", async () => {
    let countRows: ReturnType<typeof useWrappedLineCount> | undefined
    const result = await testRender(() => {
      countRows = useWrappedLineCount()
      return null
    }, { width: 20, height: 4 })
    if (!countRows) throw new Error("counter did not mount")
    try {
      // One glyph of two code points: two cells as a grapheme, four as wcwidth.
      const content = "\u{1f44d}\u{1f3fd} ab"
      const host = new BoxRenderable(result.renderer, { width: 5, flexDirection: "column" })
      const node = new TextRenderable(result.renderer, { content, wrapMode: "word" })
      host.add(node)
      result.renderer.root.add(host)
      // A renderer reads capability replies only after terminal setup.
      await result.renderer.setupTerminal()
      await result.renderOnce()
      const method = result.renderer.widthMethod
      const rows = node.virtualLineCount
      expect(countRows(content, 5)).toBe(rows)
      result.renderer.stdin.emit("data", Buffer.from(method === "unicode" ? "\x1b[?2027;0$y" : "\x1b[?2027;2$y"))
      await result.renderOnce()
      expect(result.renderer.widthMethod).not.toBe(method)
      expect(node.virtualLineCount).not.toBe(rows)
      expect(countRows(content, 5)).toBe(node.virtualLineCount)
    } finally {
      await result.renderer.destroy()
    }
  })

  for (const wrapMode of ["word", undefined] as const) {
    it(`matches native text rows with ${wrapMode ?? "inherited default"} wrapping`, async () => {
      let countRows: ReturnType<typeof useWrappedLineCount> | undefined
      const result = await testRender(() => {
        countRows = useWrappedLineCount()
        return null
      }, { width: 70, height: 2 })
      if (!countRows) throw new Error("counter did not mount")
      try {
        for (const [text, width, rows] of [
          [Array.from({ length: 7 }, () => "日本語日本語日本語日本").join(" "), 61, 3],
          ["日本語 abc 日本語", 5, 5],
          ["日本 語日 本語", 7, 2],
          ["", 5, 1],
          ["\n", 5, 2],
          ["a\n\nb\n", 5, 4],
        ] as const) {
          const host = new BoxRenderable(result.renderer, { width, flexDirection: "column" })
          const node = new TextRenderable(result.renderer, { content: text, ...(wrapMode === undefined ? {} : { wrapMode }) })
          host.add(node)
          result.renderer.root.add(host)
          await result.renderOnce()
          expect(node.virtualLineCount).toBe(rows)
          expect(countRows(text, width)).toBe(node.virtualLineCount)
          host.destroy()
        }
      } finally {
        await result.renderer.destroy()
      }
    })
  }
})

describe("displayWidth", () => {
  it("measures printable ASCII by length", () => {
    expect(displayWidth("")).toBe(0)
    expect(displayWidth("hello world 123 ~!@#")).toBe(20)
  })

  it("counts the columns that the renderer draws, so a mark after the text fits in exactly that many columns plus one", async () => {
    // Wide CJK, an emoji sequence, a combining mark, box drawing, an ANSI
    // escape that the renderer draws as text, symbols that the renderer draws
    // wide (U+2764, U+203C) or narrow (U+2699), a soft hyphen, a tab, and
    // controls that the renderer draws in no column, among them 0x1f and
    // DEL, which bracket the printable-ASCII fast path.
    const char = String.fromCodePoint
    const texts = ["日本語", "👩‍👩‍👧‍👦", `e${char(0x301)}`, "└ rail │", `${char(0x1b)}[31mred`, `${char(0x2764)} love`, `${char(0x203c)}!`, `${char(0x2699)} gear`, `a${char(0xad)}b`, `a${char(9)}b`, `a${char(7)}b`, `a${char(0x1f)}b`, `a${char(0x7f)}b`, `a${char(0x9b)}b`]
    const result = await testRender(() => null, { width: 40, height: 2 })
    const markShown = async (text: string, width: number) => {
      const host = new BoxRenderable(result.renderer, { width })
      host.add(new TextRenderable(result.renderer, { content: `${text}|`, wrapMode: "none" }))
      result.renderer.root.add(host)
      await result.renderOnce()
      const shown = result.captureCharFrame().split("\n")[0]?.includes("|")
      host.destroy()
      return shown
    }
    try {
      for (const text of texts) {
        expect({ text, fits: await markShown(text, displayWidth(text) + 1), clipped: !await markShown(text, displayWidth(text)) }).toEqual({ text, fits: true, clipped: true })
      }
    } finally {
      await result.renderer.destroy()
    }
  })
})

describe("truncateToWidth", () => {
  it("keeps a text-style symbol inside the width as the renderer draws it, with its ellipsis shown", async () => {
    const heart = String.fromCodePoint(0x2764)
    const result = await testRender(() => null, { width: 10, height: 2 })
    try {
      const truncated = truncateToWidth(`${heart}${heart}${heart}abc`, 3, "…")
      const host = new BoxRenderable(result.renderer, { width: 3 })
      host.add(new TextRenderable(result.renderer, { content: truncated, wrapMode: "none" }))
      result.renderer.root.add(host)
      await result.renderOnce()
      expect(truncated.endsWith("…")).toBe(true)
      expect(result.captureCharFrame().split("\n")[0]?.trimEnd()).toBe(truncated)
    } finally {
      await result.renderer.destroy()
    }
  })
})

describe("shareWidth", () => {
  it("cuts no text while every text fits, then cuts the widest first, and gives the columns left to the first text it cut", () => {
    expect(shareWidth([11, 30], 41)).toEqual([11, 30])
    expect(shareWidth([11, 30], 30)).toEqual([11, 19])
    expect(shareWidth([20, 20], 25)).toEqual([13, 12])
    expect(shareWidth([3, 40], 2)).toEqual([1, 1])
  })
})

describe("fitChunks", () => {
  const texts = (chunks: readonly { readonly text: string }[]) => chunks.map(({ text }) => text)
  it("keeps whole chunks, truncates with an ellipsis, then drops a chunk when only the ellipsis would fit", () => {
    const chunks = [fg("#ffffff")("gates  "), fg("#888888")("claude-haiku-5.5 low")]
    expect(texts(fitChunks(chunks, 30))).toEqual(["gates  ", "claude-haiku-5.5 low"])
    expect(texts(fitChunks(chunks, 15))).toEqual(["gates  ", "claude-…"])
    expect(texts(fitChunks(chunks, 8))).toEqual(["gates  "])
  })

  it("drops a cut chunk when only whitespace would precede the ellipsis", () => {
    const chunks = [fg("#ffffff")("gates"), fg("#888888")("        "), fg("#888888")("3/3 done")]
    expect(texts(fitChunks(chunks, 9))).toEqual(["gates"])
  })
})

describe("wrapToWidth", () => {
  it.each([
    { name: "breaks between words", text: "one two  three", width: 7, lines: ["one two", "three"] },
    { name: "breaks a word that is wider than a line", text: "a abcdefgh i", width: 3, lines: ["a", "abc", "def", "gh", "i"] },
    { name: "keeps wide characters whole", text: "日本語", width: 3, lines: ["日", "本", "語"] },
    { name: "gives one line for no text", text: " ", width: 4, lines: [""] },
  ])("$name", ({ text, width, lines }) => {
    expect(wrapToWidth(text, width)).toEqual([...lines])
  })
})
