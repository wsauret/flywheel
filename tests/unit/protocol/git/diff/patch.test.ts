import { describe, expect, it } from "bun:test"
import { parsePatch } from "../../../../../src/protocol/git/diff/patch.js"

const MODIFIED = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,4 @@ function top()",
  " one",
  "-two",
  "+two!",
  "+two and a half",
  " three",
  "@@ -10,2 +11,2 @@",
  " ten",
  "-eleven",
  "\\ No newline at end of file",
  "+eleven!",
  "\\ No newline at end of file",
  "",
].join("\n")

const linesOf = (text: string) => parsePatch(text).rows.filter((row) => row.kind === "line")

// Ported with the parser, except the hunk section case.
describe("parsePatch", () => {
  it("numbers each line on its sides and gathers each side's code", () => {
    expect(linesOf(MODIFIED).map((row) => [row.change, row.old, row.new, row.text])).toEqual([
      ["same", 1, 1, "one"],
      ["remove", 2, undefined, "two"],
      ["add", undefined, 2, "two!"],
      ["add", undefined, 3, "two and a half"],
      ["same", 3, 4, "three"],
      ["same", 10, 11, "ten"],
      ["remove", 11, undefined, "eleven"],
      ["add", undefined, 12, "eleven!"],
    ])
    const parsed = parsePatch(MODIFIED)
    expect(parsed.old).toEqual(["one", "two", "three", "ten", "eleven"])
    expect(parsed.new).toEqual(["one", "two!", "two and a half", "three", "ten", "eleven!"])
  })

  it("keeps each hunk's start and section", () => {
    const hunks = parsePatch(MODIFIED).rows.filter((row) => row.kind === "hunk")
    expect(hunks.map((row) => [row.oldStart, row.newStart, row.section])).toEqual([[1, 1, "function top()"], [10, 11, ""]])
  })

  it.each(["\r", "\u2028"])("numbers the lines of a hunk whose section holds %j", (character) => {
    expect(linesOf(`@@ -3 +5 @@ fn${character}x() {\n kept\n`)).toMatchObject([{ old: 3, new: 5, text: "kept" }])
  })

  it("marks the lines a file ends without a newline after", () => {
    expect(linesOf(MODIFIED).filter((row) => row.noNewline).map((row) => row.text)).toEqual(["eleven", "eleven!"])
  })

  it("notes a rename, a mode change, a new file and a binary one", () => {
    const renamed = parsePatch("diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\nold mode 100644\nnew mode 100755\n")
    expect(renamed.notes).toEqual([{ kind: "renamed", from: "a" }, { kind: "mode", from: "100644", to: "100755" }])
    expect(renamed.rows).toHaveLength(0)
    const binary = parsePatch("diff --git a/x.png b/x.png\nnew file mode 100644\nBinary files /dev/null and b/x.png differ\n")
    expect(binary.notes).toEqual([{ kind: "new", mode: "100644" }, { kind: "binary" }])
  })

  it("reads an empty patch as no rows", () => {
    expect(parsePatch("")).toEqual({ notes: [], rows: [], old: [], new: [] })
  })
})
