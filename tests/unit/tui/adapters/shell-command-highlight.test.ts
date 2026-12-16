import { describe, expect, it } from "bun:test"
import { TextAttributes, RGBA, type TextChunk } from "@opentui/core"
import { highlightShellCommand } from "@tui/adapters/shell-command-highlight.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "@tui/context/theme/resolve.js"
import type { TuiTheme } from "@tui/context/theme/tui-theme.js"

// Distinct colors per role, so each assertion proves which role a token got.
const theme: TuiTheme = {
  ...resolveTheme(flywheelTheme, "dark"),
  text: RGBA.fromHex("#cccccc"),
  textSubtle: RGBA.fromHex("#777777"),
  chatCodeKeyword: RGBA.fromHex("#c678dd"),
  chatCodeType: RGBA.fromHex("#e5c07b"),
  chatCodeString: RGBA.fromHex("#98c379"),
  chatCodeFunction: RGBA.fromHex("#61afef"),
  chatCodeVariable: RGBA.fromHex("#e06c75"),
  chatCodeOperator: RGBA.fromHex("#56b6c2"),
}

function colorOf(chunks: TextChunk[], text: string): RGBA | undefined {
  return chunks.find((c) => c.text === text)?.fg
}

function reconstruct(chunks: TextChunk[]): string {
  return chunks.map((c) => c.text).join("")
}

describe("highlightShellCommand", () => {
  it("bolds the program and colors the subcommand for known multitools", () => {
    const chunks = highlightShellCommand("git log --oneline -6", theme)
    const git = chunks.find((c) => c.text === "git")
    expect(git?.fg?.equals(theme.chatCodeFunction)).toBe(true)
    expect((git?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
    expect(colorOf(chunks, "log")?.equals(theme.chatCodeType)).toBe(true)
    expect(colorOf(chunks, "--oneline")?.equals(theme.chatCodeKeyword)).toBe(true)
    expect(colorOf(chunks, "-6")?.equals(theme.chatCodeKeyword)).toBe(true)
  })

  it("restarts command styling after a pipe with an assignment and after &&", () => {
    const cmd = `cat 'a b' | NODE_ENV=prod npm run build && echo hello $HOME "$HOME/done"`
    const chunks = highlightShellCommand(cmd, theme)
    expect(reconstruct(chunks)).toBe(cmd)
    expect(colorOf(chunks, "'a b'")?.equals(theme.chatCodeString)).toBe(true)
    expect(colorOf(chunks, "|")?.equals(theme.chatCodeOperator)).toBe(true)
    expect(colorOf(chunks, "NODE_ENV=prod")?.equals(theme.chatCodeVariable)).toBe(true)
    const npm = chunks.find((c) => c.text === "npm")
    expect(npm?.fg?.equals(theme.chatCodeFunction)).toBe(true)
    expect((npm?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
    expect(colorOf(chunks, "run")?.equals(theme.chatCodeType)).toBe(true)
    expect(colorOf(chunks, "echo")?.equals(theme.chatCodeFunction)).toBe(true)
    expect(colorOf(chunks, "hello")?.equals(theme.text)).toBe(true)
    expect(colorOf(chunks, "$HOME")?.equals(theme.chatCodeVariable)).toBe(true)
    expect(colorOf(chunks, '"$HOME/done"')?.equals(theme.chatCodeString)).toBe(true)
  })

  it("is lossless across embedded newlines and restarts the program per line", () => {
    const cmd = "python3 - <<'EOF'\nimport json\nEOF"
    const chunks = highlightShellCommand(cmd, theme)
    expect(reconstruct(chunks)).toBe(cmd)
    const importChunk = chunks.find((c) => c.text === "import")
    expect(importChunk?.fg?.equals(theme.chatCodeFunction)).toBe(true)
    expect((importChunk?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
  })
})
