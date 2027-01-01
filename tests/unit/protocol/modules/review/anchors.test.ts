import { describe, expect, it } from "bun:test"
import { parsePatch } from "../../../../../src/protocol/git/diff/patch.js"
import { placeComments, QUOTE_LINES_MAX, type Side } from "../../../../../src/protocol/modules/review/anchors.js"

// Rows: head 0, alpha 1, beta 2, beta two 3, gamma 4, delta 5, epsilon 6.
const PATCH = ["@@ -1,4 +1,5 @@", " alpha", "-beta", "+beta two", "+gamma", " delta", " epsilon"]

/** The row that a comment on these lines shows under, or "outside". */
function placed(patch: readonly string[], line: number, endLine: number, quote: readonly string[], side: Side = "new") {
  const comment = { anchor: { path: "a.ts", side, line, endLine, quote } }
  const { at, outside } = placeComments(parsePatch(patch.join("\n")).rows, [comment])
  expect([...at.values(), outside].flat()).toEqual([comment])
  return [...at.keys()][0] ?? "outside"
}

describe("placeComments", () => {
  it("shows a comment under its last line where its text is still there", () => {
    expect(placed(PATCH, 2, 3, ["beta two", "gamma"])).toBe(4)
  })

  it("finds lines that moved by their text", () => {
    expect(placed(PATCH, 40, 41, ["delta", "epsilon"])).toBe(6)
  })

  it("places a comment on the old side among the old lines", () => {
    expect(placed(PATCH, 2, 2, ["beta"], "old")).toBe(2)
  })

  it("sets a comment whose lines are gone outside", () => {
    expect(placed(PATCH, 3, 3, ["zeta"])).toBe("outside")
  })

  it("sets a comment outside when only its last line is still there", () => {
    expect(placed(["@@ -1,2 +1,2 @@", "-old()", "+other()", " }"], 1, 2, ["old()", "}"])).toBe("outside")
  })

  it("picks the closest of equal lines when the commented one moved", () => {
    const patch = ["@@ -1,1 +1,1 @@", " }", "@@ -20,2 +20,3 @@", "+added", " kept", " }"]
    expect(placed(patch, 21, 21, ["}"])).toBe(5)
  })

  it("never joins lines across a gap between hunks", () => {
    const patch = ["@@ -1,1 +1,1 @@", " first", "@@ -20,1 +20,1 @@", " second"]
    expect(placed(patch, 1, 20, ["first", "second"])).toBe("outside")
    expect(placed(patch, 1, 2, ["first", "second"])).toBe("outside")
  })

  it("checks every line even at the quote limit and rejects truncated spans", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`)
    const patch = ["@@ -1,60 +1,61 @@", "+added", ...lines.map((line) => ` ${line}`)]
    const quote = lines.slice(0, QUOTE_LINES_MAX)
    expect(placed(patch, 1, 50, quote)).toBe(51)
    expect(placed(patch, 1, 60, quote)).toBe("outside")
    const gap = ["@@ -1,25 +1,25 @@", ...patch.slice(2, 27), "@@ -27,25 +27,25 @@", ...patch.slice(27, 52)]
    expect(placed(gap, 1, 50, quote)).toBe("outside")
  })

  it("keeps the order of several comments under one line", () => {
    const comments = ["a", "b"].map((id) => ({ id, anchor: { path: "a.ts", side: "new" as const, line: 1, endLine: 1, quote: ["alpha"] } }))
    expect([...placeComments(parsePatch(PATCH.join("\n")).rows, comments).at]).toEqual([[1, comments]])
  })
})
