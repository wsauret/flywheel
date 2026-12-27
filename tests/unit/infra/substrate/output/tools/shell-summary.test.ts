import { describe, expect, test } from "bun:test"
import { newestCall } from "../../../../../../src/infra/substrate/output/newest-call.js"
import { StreamingToolInputs } from "../../../../../../src/infra/substrate/output/streaming/streaming-tool-inputs.js"
import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { scriptTitle } from "../../../../../../src/infra/substrate/output/tools/displays/code.js"
import { normalizeShellSummary } from "../../../../../../src/infra/substrate/output/tools/shell-summary.js"

const TOKEN = `ghp_${"a1B2".repeat(9)}`
const HEREDOC = "bash <<'SCRIPT'\nprintf '\\nPython version:\\n'\nif true; then\n\tpython3 --version\r\nfi\nSCRIPT\n"

/** Streams a bash call's JSON input, given as a value or as raw JSON text,
 *  `deltaLength` UTF-16 units at a time, and returns the row after each delta
 *  that changed a presentation field. */
function streamRows(input: { [key: string]: unknown } | string, deltaLength = 1) {
  const inputs = new StreamingToolInputs("/workspace")
  inputs.start("call", "bash")
  const json = typeof input === "string" ? input : JSON.stringify(input)
  const rows = []
  for (let at = 0; at < json.length; at += deltaLength) {
    const update = inputs.append("call", json.slice(at, at + deltaLength))
    if (update?.kind === "decoded" && update.row) rows.push(update.row)
  }
  return rows
}

// PI-INTERACTION-149
test.each([
  ["the first line", "\n  const a = 1; // why\nreturn a", "const a = 1; // why"],
  ["code after an options line, comments and an input block", "// @options: {}\r\n//@input:text<<END\r\nconst no = 1\r\nEND\r\n/* why\n   it runs */ // more\r\nconst a = inputs.text\r\n", "const a = inputs.text"],
  ["code before an input block", "const a = inputs.text\n// @input: text <<'END'\nno\nEND", "const a = inputs.text"],
  ["nothing without code", "// only a comment", ""],
])("names a script by %s", (_name, source, title) => {
  expect(scriptTitle(source)).toBe(title)
})

// PI-INTERACTION-198, ARCH-TOOLS-063: the summary leads the input, so a row shows it while the command streams, and
// the streamed row ends equal to the row that replay resolves from the recorded input.
describe("a streamed shell summary", () => {
  test.each([
    ["controls and blanks", { summary: " Fix\n the \u001b[31mparser\u001b[0m\t ", mutates: true, command: "./fix.sh" }],
    ["a summary past its bound", { summary: "Check ".repeat(30), command: "ls" }],
    ["no visible text", { summary: " \n ", command: "ls" }],
    // A delta of one unit splits the toned emoji's pair at the grapheme bound.
    ["a grapheme that ends at the bound", { summary: `${"a".repeat(79)}\u{1F44D}\u{1F3FB}`, command: "ls" }],
    ["a credential", { summary: `Push with ${TOKEN}`, command: "git push" }],
    // A model can repeat a key; the last value is the input, as replay parses it.
    ["a repeated key", '{"summary":"Check staging","summary":"Check production","command":"ls"}'],
    ["a summary after its multi-line command", { command: HEREDOC, summary: "Report the Python version" }],
  ])("with %s ends equal to the settled row, also when one delta holds the whole input", (_case, input) => {
    const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input
    const settled = resolveToolRowPresentation("bash", parsed, "/workspace")
    expect(streamRows(input).at(-1)).toEqual(settled)
    expect(streamRows(input, Infinity).at(-1)).toEqual(settled)
  })

  test("names the project computer while streaming and on replay without changing the Bash row", () => {
    const input = { summary: "Check account", needs_this_computer: true, command: "check-account" }
    const row = resolveToolRowPresentation("bash", input, "/workspace")
    expect(row.presentation).toEqual({ name: "Bash", detail: "check-account", summary: "Project computer: Check account" })
    expect(streamRows(input).at(-1)).toEqual(row)
  })

  test("masks a credential and bounds a summary in units as well as in graphemes", () => {
    expect(normalizeShellSummary(`Push with ${TOKEN}`)).toBe("Push with [redacted secret]")
    const marks = normalizeShellSummary(`a${"\u0301".repeat(16_000)} b`)
    expect(marks?.length).toBeLessThanOrEqual(400)
    expect(marks?.endsWith("…")).toBe(true)
  })

  test("shows in the row once the call's shape is known, before any command text arrives", () => {
    const summary = "Watch CI checks for PR 5576"
    const rows = streamRows({ summary, mutates: false, command: "gh pr checks 5576 --watch" })
    const beforeCommand = rows.filter((row) => row.presentation.detail === "")
    // Until `mutates` has its value, the row stays as empty as a call with no input.
    expect(beforeCommand.filter((row) => row.presentation.summary === undefined).length).toBeGreaterThan(0)
    expect(beforeCommand.at(-1)?.presentation.summary).toBe(summary)
    expect(rows.every((row) => row.presentation.summary === undefined || row.presentation.summary === summary)).toBe(true)
    const row = rows.at(-1)!
    expect(row.presentation).toEqual({ name: "Bash", detail: "gh pr checks 5576 --watch", summary })
    const call = { kind: "tool", name: "bash", action: "shell_exec", id: "call", timestamp: 1, status: "pending", ...row } as const
    expect(newestCall([call])).toEqual({ name: "Bash", detail: summary })
    expect(newestCall([{ ...call, watchCommand: { processId: "check", lineCount: 0 } }])).toEqual({ name: "Watch", detail: summary })
    expect(newestCall([{ ...call, declaresMutation: true }])).toEqual({ name: "Edit", detail: summary })
  })

  // PI-INTERACTION-198: opening a row shows the command a summary stands in for, as it was written.
  test("keeps the line breaks and indentation of the command under a summary, and heads a row without one on one line", () => {
    const disclosed = "bash <<'SCRIPT'\nprintf '\\nPython version:\\n'\nif true; then\n\tpython3 --version\nfi\nSCRIPT"
    expect(streamRows({ summary: "Report the Python version", command: HEREDOC }, 5).at(-1)?.presentation.detail).toBe(disclosed)
    expect(resolveToolRowPresentation("bash", { command: HEREDOC }, "/workspace").presentation.detail)
      .toBe("bash <<'SCRIPT' printf '\\nPython version:\\n' if true; then python3 --version fi SCRIPT")
  })
})
