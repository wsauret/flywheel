import { describe, expect, it } from "bun:test"
import { unwrapMarkdownFences } from "../../../../../src/tui/transcript/output-blocks/markdown/unwrap-fences.js"

describe("unwrapMarkdownFences", () => {
  it("returns input unchanged when no fences present", () => {
    const src = "Hello\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n"
    expect(unwrapMarkdownFences(src)).toBe(src)
  })

  it("unwraps only the Markdown table among consecutive fences", () => {
    const table = "| A | B |\n| --- | --- |\n| 1 | 2 |\n"
    const bash = "```bash\n" + table + "```\n"
    const prose = "```markdown\njust prose\nno table here\n```\n"
    const markdown = "```markdown\n" + table + "```\n"
    expect(unwrapMarkdownFences(bash + markdown + prose)).toBe(bash + table + prose)
  })

  it("re-emits the opener when EOF arrives before the closer (streaming)", () => {
    const src = "```markdown\n| A | B |\n| --- | --- |\n"
    expect(unwrapMarkdownFences(src)).toBe(src)
  })

  it("unwraps blockquoted markdown fences containing a table", () => {
    const src = "> ```markdown\n> | A | B |\n> | --- | --- |\n> ```\n"
    expect(unwrapMarkdownFences(src)).toBe("> | A | B |\n> | --- | --- |\n")
  })

  it("accepts the md alias and a longer closing tilde fence", () => {
    const src = "~~~md\n| A | B |\n| --- | --- |\n| 1 | 2 |\n~~~~\n"
    expect(unwrapMarkdownFences(src)).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |\n")
  })

  it("only unwraps fences whose body contains header + delimiter pair", () => {
    // Header without delimiter immediately after is not a table.
    const src = "```markdown\n| A | B |\n\n| --- | --- |\n```\n"
    expect(unwrapMarkdownFences(src)).toBe(src)
  })
})
