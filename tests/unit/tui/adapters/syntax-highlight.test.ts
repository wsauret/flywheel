import { describe, it, expect } from "bun:test"
import { RGBA } from "@opentui/core"
import {
  createHighlighter,
  MAX_HIGHLIGHT_BYTES,
  MAX_HIGHLIGHT_LINES,
  MAX_HIGHLIGHT_LINE_LENGTH,
} from "@tui/adapters/syntax-highlight.js"
import { chatSyntaxColors, type SyntaxColors } from "@tui/context/theme/syntax-colors.js"
import { resolveTheme } from "@tui/context/theme/resolve.js"
import type { TuiTheme } from "@tui/context/theme/tui-theme.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }

const mockTheme: TuiTheme = {
  ...resolveTheme(flywheelTheme, "dark"),
  text: RGBA.fromHex("#cccccc"),
  chatCodeKeyword: RGBA.fromHex("#c678dd"),
  chatCodeType: RGBA.fromHex("#e5c07b"),
  chatCodeNumber: RGBA.fromHex("#d19a66"),
  chatCodeString: RGBA.fromHex("#98c379"),
  chatCodeComment: RGBA.fromHex("#5c6370"),
  chatCodeFunction: RGBA.fromHex("#61afef"),
  chatCodeVariable: RGBA.fromHex("#e06c75"),
  chatCodeOperator: RGBA.fromHex("#56b6c2"),
  chatCodePunctuation: RGBA.fromHex("#abb2bf"),
}

const writeColors = {
  text: RGBA.fromHex("#010101"),
  comment: RGBA.fromHex("#020202"),
  keyword: RGBA.fromHex("#030303"),
  function: RGBA.fromHex("#040404"),
  variable: RGBA.fromHex("#050505"),
  string: RGBA.fromHex("#060606"),
  number: RGBA.fromHex("#070707"),
  type: RGBA.fromHex("#080808"),
  operator: RGBA.fromHex("#090909"),
  punctuation: RGBA.fromHex("#0a0a0a"),
} satisfies SyntaxColors

// createHighlighter caches results; create fresh instances per call to avoid stale cache.
function highlightCode(code: string, filetype: string | undefined) {
  return createHighlighter(chatSyntaxColors(mockTheme))(code, filetype)
}

function hasColoredSegment(code: string, filetype: string | undefined): boolean {
  return highlightCode(code, filetype).some((line) =>
    line.some((segment) => segment.color !== undefined),
  )
}

function renderedLines(code: string, filetype: string | undefined): string[] {
  return highlightCode(code, filetype).map((line) =>
    line.map((segment) => segment.text).join(""),
  )
}

function plainLines(code: string, filetype: string) {
  const result = highlightCode(code, filetype)
  expect(result.every((line) => line.every((segment) => segment.color === undefined))).toBe(true)
  return result.map((line) => line.map((segment) => segment.text).join(""))
}

describe("highlightCode", () => {
  it("highlights curated addon languages", () => {
    const cases = [
      { filetype: "dockerfile", code: "FROM bun:1\nRUN echo hi" },
      { filetype: "powershell", code: "function Test { $value = 1 }" },
      { filetype: "protobuf", code: 'syntax = "proto3";\nmessage Example {}' },
      { filetype: "nix", code: "let x = 1; in x" },
      { filetype: "dart", code: "class Greeter {}" },
      { filetype: "elixir", code: "defmodule Example do\nend" },
      { filetype: "erlang", code: "case Value of ok -> ok end." },
      { filetype: "scala", code: "object Main extends App" },
      { filetype: "clojure", code: "(def x 1)" },
      { filetype: "groovy", code: "class Example {}" },
      { filetype: "ocaml", code: "let x = 1" },
      { filetype: "latex", code: "\\begin{document}" },
    ]

    for (const { code, filetype } of cases) {
      expect(hasColoredSegment(code, filetype)).toBe(true)
    }
  })

  it("resolves extended aliases case-insensitively", () => {
    const cases = [
      { filetype: "Dockerfile", code: "FROM bun:1" },
      { filetype: "Containerfile", code: "FROM bun:1" },
      { filetype: "PS1", code: "function Test { $value = 1 }" },
      { filetype: "PROTO", code: 'syntax = "proto3";' },
      { filetype: "EXS", code: "defmodule Example do\nend" },
      { filetype: "ERL", code: "case Value of ok -> ok end." },
      { filetype: "CLJS", code: "(def x 1)" },
      { filetype: "GRADLE", code: "class Example {}" },
      { filetype: "MLI", code: "let x = 1" },
      { filetype: "TEX", code: "\\begin{document}" },
      { filetype: "VUE", code: "const value = 1" },
      { filetype: "Svelte", code: "const value = 1" },
      { filetype: "tsx", code: "const x = 1" },
      { filetype: "jsx", code: "const x = 1" },
      { filetype: "zsh", code: "echo hi" },
      { filetype: "ps", code: "function Test { $value = 1 }" },
    ]

    for (const { code, filetype } of cases) {
      expect(hasColoredSegment(code, filetype)).toBe(true)
    }
  })

  it("uses the first fenced-code info token for language lookup", () => {
    const cases = [
      "typescript title=demo",
      "typescript,no_run",
      "typescript\tignore",
    ]

    for (const filetype of cases) {
      expect(hasColoredSegment("const x = 1", filetype)).toBe(true)
    }
  })

  it("resolves editor language aliases without breaking existing aliases", () => {
    const cases = [
      { filetype: "shell", code: "echo $HOME" },
      { filetype: "python3", code: "def run():\n    return 1" },
      { filetype: "golang", code: "package main\nfunc main() {}" },
      { filetype: "csharp", code: "class Example { static void Main() {} }" },
      { filetype: "c-sharp", code: "class Example { static void Main() {} }" },
    ]

    for (const { code, filetype } of cases) {
      expect(hasColoredSegment(code, filetype)).toBe(true)
    }
  })

  it("preserves unknown-language content through the normalized plain fallback", () => {
    expect(plainLines("alpha\r\nbeta\r\n", "obscurelang")).toEqual(["alpha", "beta"])
  })

  it("falls back on UTF-8 byte size alone and strips the terminal newline", () => {
    const line = `const x = "${"界".repeat(1000)}"`
    const lines = Array.from({ length: Math.floor(MAX_HIGHLIGHT_BYTES / Buffer.byteLength(line)) + 1 }, () => line)
    expect(plainLines(`${lines.join("\r\n")}\r\n`, "typescript")).toEqual(lines)
  })

  it("falls back when input exceeds the line guardrail without a final newline", () => {
    const tooManyLines = Array.from(
      { length: MAX_HIGHLIGHT_LINES + 1 },
      (_, i) => `const x${i} = 1`,
    ).join("\n")

    expect(plainLines(tooManyLines, "typescript").join("\n")).toBe(tooManyLines)
  })

  it("falls back when one line exceeds the line-length guardrail", () => {
    const declaration = (length: number) => `const ${"x".repeat(length - "const  = 1".length)} = 1`
    const atLimit = declaration(MAX_HIGHLIGHT_LINE_LENGTH)
    const overLimit = declaration(MAX_HIGHLIGHT_LINE_LENGTH + 1)

    expect(hasColoredSegment(`${atLimit}\nconst y = 2`, "typescript")).toBe(true)
    for (const code of [`${overLimit}\nconst y = 2`, `const y = 2\n${overLimit}`]) {
      expect(plainLines(code, "typescript").join("\n")).toBe(code)
    }
  })

  it("handles empty content", () => {
    expect(renderedLines("", "typescript")).toEqual([""])
    expect(renderedLines("", "obscurelang")).toEqual([""])
  })

  it("preserves multiline comment color and decodes entities across normalized CRLF lines", () => {
    const lines = highlightCode('/* comment\r\n   continues */\r\nconst x = "<div>"\r\n', "typescript")
    expect(lines.map(line => line.map(segment => segment.text).join(""))).toEqual([
      "/* comment", "   continues */", 'const x = "<div>"',
    ])
    expect(lines[1]![0]!.color).toEqual(mockTheme.chatCodeComment)
  })
})

describe("createHighlighter", () => {
  it("uses only renderer-owned syntax roles", () => {
    const highlighted = createHighlighter(writeColors)("const answer: number = 42", "typescript").flat()

    expect(highlighted.find((segment) => segment.text === "const")?.color).toEqual(writeColors.keyword)
    expect(highlighted.find((segment) => segment.text === "number")?.color).toEqual(writeColors.type)
    expect(highlighted.find((segment) => segment.text === "42")?.color).toEqual(writeColors.number)
  })

  it("colors plain segments with the palette text role", () => {
    expect(createHighlighter(writeColors, true)("plain", undefined)).toEqual([
      [{ text: "plain", color: writeColors.text }],
    ])
  })

  it("keeps unscoped text in the palette color across a normalized streaming append", () => {
    const highlight = createHighlighter(writeColors, true)
    const first = highlight("const answer = 42\r\nconst", "typescript title=demo")
    expect(first[0]?.find(segment => segment.text.includes("answer"))?.color).toEqual(writeColors.text)

    const appended = highlight("const answer = 42\r\nconst result = answer", "typescript,no_run")
    expect(appended[1]?.find(segment => segment.text.includes("result"))?.color).toEqual(writeColors.text)
    expect(appended).toEqual(createHighlighter(writeColors, true)("const answer = 42\nconst result = answer", "typescript"))
  })

  it("reuses normalized code and language until the filetype changes", () => {
    const hl = createHighlighter(chatSyntaxColors(mockTheme))
    const first = hl("const x = 1\r\n", "typescript title=demo")
    expect(hl("const x = 1\n", "typescript,no_run")).toBe(first)
    expect(hl("const x = 1\n", "python")).not.toBe(first)
  })
})
