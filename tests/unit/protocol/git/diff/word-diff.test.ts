import { describe, expect, it } from "bun:test"
import { parsePatch } from "../../../../../src/protocol/git/diff/patch.js"
import { wordChanges } from "../../../../../src/protocol/git/diff/word-diff.js"

const marksOf = (...lines: string[]) => [...wordChanges(parsePatch(["@@ -1,9 +1,9 @@", ...lines, ""].join("\n")).rows)]

// Ported with the word marks. Row 0 is the hunk's head.
describe("wordChanges", () => {
  it("marks what changed in an edited line", () => {
    expect(marksOf("-return total * 0.9;", "+return subtotal * 0.9;")).toEqual([[1, [[7, 12]]], [2, [[7, 15]]]])
  })

  it("joins neighbouring changed tokens into one range", () => {
    expect(marksOf("-const a = b + c;", "+const a = x - y;")).toEqual([[1, [[10, 15]]], [2, [[10, 15]]]])
  })

  it("leaves a rewritten line unmarked", () => {
    expect(marksOf("-import x from 'y';", "+while (true) { go(); }")).toEqual([])
  })

  it("pairs a removed run with the added run after it, line by line", () => {
    const marks = new Map(marksOf("-let a = 1;", "-let b = 2;", "+let a = 10;", "+let b = 20;", " done();"))
    expect([...marks.keys()].toSorted()).toEqual([1, 2, 3, 4])
    expect(marks.get(3)).toEqual([[8, 10]])
  })

  it("marks nothing for added lines with no removed ones before them", () => {
    expect(marksOf(" a", "+b")).toEqual([])
  })
})
