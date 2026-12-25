// The bodies of the blocks and the upstream source hold placeholders as plain text.
/* oxlint-disable eslint/no-template-curly-in-string */
import { describe, expect, test } from "bun:test"
import { explain, parse } from "../../../../../../src/orchestration/modules/code-mode/script/input-blocks.js"
import { inputBlockGuide } from "../../../../../../src/orchestration/modules/code-mode/tool-text.js"
import { INPUT_BLOCK_OPENER } from "../../../../../../src/infra/substrate/output/tools/displays/code.js"
import { codeToolFixtures } from "../_code-tool-fixtures.js"

const { fixture } = codeToolFixtures()

/** The model text of a script through the `code` tool, its guest included. */
async function run(lines: readonly string[]): Promise<string> {
  const { tool, context } = fixture([])
  return String((await tool.execute({ input: lines.join("\n") }, context)).content)
}

// The cases of opencode packages/core/test/codemode.test.ts:160-262 at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e, with
// this tool's own result text.
describe("input blocks of a script", () => {
  const body = ['`${name}` said "it\'s done" in C:\\temp \\${HOME}', "  cat <<EOF", "  x", "  EOF"]

  test("give their text exactly, before and after program code, with lenient openers", async () => {
    expect(await run([
      "", "// @input: note <<'END'", ...body, "END", "", "// @input: crlf <<'CR'\r", "a\r", "b\r", "CR\r", "// @input: empty <<'X'", "X",
      "return JSON.stringify({ note: inputs.note, crlf: inputs.crlf, empty: inputs.empty })",
    ])).toBe(JSON.stringify({ note: body.join("\n"), crlf: "a\r\nb", empty: "" }))
    expect(await run([
      '// @input: double <<"EOF"', "d", "EOF", "// @input: bare <<EOF", "b", "EOF", "  // @input: indented <<'EOF'", "i", "EOF", "//@input:tight<<'EOF'", "t", "EOF",
      "return [inputs.double, inputs.bare, inputs.indented, inputs.tight].join()",
    ])).toBe("d,b,i,t")
    expect(await run(["const before = 1", "// @input: late <<'EOF'", "late `x` ${y}", "EOF", "return inputs.late"])).toBe("late `x` ${y}")
    expect(await run(["// @input: __proto__ <<'X'", "p", "X", "return inputs.__proto__"])).toBe("p")
  })

  test("work as the example in the tool description shows", async () => {
    const { tool } = fixture([])
    const guide = inputBlockGuide(() => true)
    expect(tool.description).toContain(guide)
    expect(await run(guide.slice(guide.indexOf("// @input")).split("\n"))).toBe("Run `npm run ${task}` from C:\\work\\app")
  })

  test("keep the line numbers of a parse error, with a hint when a tag may have closed its block early", async () => {
    expect(await run(["// @input: note <<'EOF'", "a", "b", "EOF", "const x = ;"])).toContain("\n    at <program>:5:")
    const early = await run(["// @input: script <<'EOF'", "cat <<EOF", "hi", "EOF", "echo done", "EOF", "return 1"])
    expect(early).toContain("Line 6 equals the tag of the input block opened at line 1; if the block ended early before line 6, pick a tag the text doesn't contain.\n    at <program>:5:6")
    expect(await run(["// @input: x <<'EOF'", "1", "EOF", "const after = `", "EOF", "`", "return inputs.x + after"])).toBe("1\nEOF\n")
  })

  test("report a block that is not closed or has a used name before the script starts", async () => {
    const refused = (message: string) => `SyntaxError: ${message}\n\nThe script did not start.`
    const twice = (name: string) => [`// @input: ${name} <<'X'`, "1", "X", `// @input: ${name} <<'Y'`, "2", "Y", "return 1"]
    expect(await run(["// @input: note <<'EOF'", "a"])).toBe(refused('input block "note" has no closing EOF line\n    at <program>:1:1'))
    expect(await run(twice("a"))).toBe(refused('duplicate input block name "a"\n    at <program>:4:1'))
    expect(await run(twice("__proto__"))).toBe(refused('duplicate input block name "__proto__"\n    at <program>:4:1'))
    // After program code, an opener without a closing line is a plain comment.
    expect(await run(["const x = 1", "// @input: note <<'EOF'", "return x"])).toBe("1")
  })

  test("stand beside an options line, which is no program code, and can hold one in their text", async () => {
    const options = '// @options: {"timeout_ms": 60000}'
    expect(await run([options, "// @input: note <<'EOF'", "a"])).toContain('input block "note" has no closing EOF line\n    at <program>:2:1')
    expect(await run([options, "// @input: note <<'EOF'", options, "EOF", "return inputs.note"])).toBe(options)
  })

  test("leave the name inputs free in a script without one", async () => {
    expect(await run(["const inputs = 2", "return inputs"])).toBe("2")
    expect(await run(["return typeof inputs"])).toBe("undefined")
  })
})

// Ported from opencode packages/core/test/codemode-input-blocks.test.ts at the same commit.
describe("explain", () => {
  const parsed = parse(["// @input: script <<'EOF'", "cat <<EOF", "EOF", "echo done", "EOF"].join("\n"))
  if (!parsed.ok) throw new Error("expected the blocks to parse")
  const hint = "Line 5 equals the tag of the input block opened at line 1; if the block ended early before line 5, pick a tag the text doesn't contain."

  test("puts the hint before the stack line a syntax error ends with", () => {
    expect(explain(parsed, {
      kind: "ParseError",
      message: "SyntaxError: Unexpected token. Code must be plain JavaScript written as a program body.\n    at <program>:4:6",
      location: { line: 4, column: 6 },
    }).message).toBe(`SyntaxError: Unexpected token. Code must be plain JavaScript written as a program body. ${hint}\n    at <program>:4:6`)
  })

  test("appends the hint to a message with no stack line", () => {
    expect(explain(parsed, { kind: "ParseError", message: "SyntaxError: Unexpected token" }).message).toBe(`SyntaxError: Unexpected token. ${hint}`)
  })
})

/** Each edit of the copy that its header lists. */
const EDITS: readonly (readonly [upstream: string, copy: string])[] = [
  ['export * as CodeModeInputBlocks from "./input-blocks.js"\n\nimport { CodeMode } from "@opencode/codemode"\n', 'import type { Diagnostic } from "psychoscript/effect"\nimport { INPUT_BLOCK_OPENER } from "../../../../infra/substrate/output/tools/displays/code.js"\nimport { CODEMODE_OPTIONS_PREFIX } from "./source.js"\n'],
  [`// Lenient about spacing and the tag's quotes, as shell heredocs are: a near miss would otherwise run its text as code.\nconst OPENER = ${String(INPUT_BLOCK_OPENER)}\n\n`, ""],
  ["inputs: Record<string, string> | undefined", "inputs: ReadonlyArray<readonly [name: string, text: string]> | undefined"],
  ["readonly error: CodeMode.Diagnostic }", "readonly error: Diagnostic }"],
  ["    const match = OPENER.exec(stripCR(lines[index]))\n", '    const current = lines[index] ?? ""\n    const match = INPUT_BLOCK_OPENER.exec(stripCR(current))\n'],
  ['      if (lines[index].trim() !== "") started = true\n      program.push(lines[index])\n', '      if (current.trim() !== "" && !current.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX)) started = true\n      program.push(current)\n'],
  ["    const name = match[1]\n    const tag = match[3]\n", '    const [, name = "", , tag = ""] = match\n'],
  ["Object.fromEntries(inputs)", "[...inputs]"],
  ["explain(parsed: Extract<Parsed, { ok: true }>, error: CodeMode.Diagnostic): CodeMode.Diagnostic {", 'explain(parsed: Pick<Extract<Parsed, { ok: true }>, "collision">, error: Diagnostic): Diagnostic {'],
  ["message: string): CodeMode.Diagnostic {", "message: string): Diagnostic {"],
  ["${CodeMode.formatLocation(location)}", "\\n    at <program>:${line}:1"],
]

test("the copied parser is the pinned upstream file with only its listed edits", async () => {
  const upstream = await Bun.file(new URL("upstream-input-blocks.txt", import.meta.url)).text()
  expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe("4718b7b96095bef62499b90e0346b1e8dee72c330a021d28eb3b0da875e1d4f7")
  const copy = await Bun.file(new URL("../../../../../../src/orchestration/modules/code-mode/script/input-blocks.ts", import.meta.url)).text()
  for (const [find] of EDITS) expect(upstream.split(find)).toHaveLength(2)
  // The header comment ends at the first line of code; from there the file is the edited source.
  expect(copy.replace(/^(?:\/\/.*\n)+/, "")).toBe(EDITS.reduce((text, [find, replace]) => text.replace(find, () => replace), upstream))
})
