import { describe, expect, it } from "bun:test"
import { tailExecutionOutputLines } from "@tui/transcript/output-blocks/tool-entry-helpers.js"

describe("tailExecutionOutputLines", () => {
  it("keeps exactly the last 1000 lines when one more line arrives", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${i + 1}`)
    const content = lines.join("\n")
    expect(tailExecutionOutputLines(content)).toEqual(lines)
    expect(tailExecutionOutputLines(`${content}\nnext\n`)).toEqual([...lines.slice(1), "next"])
  })

  it("draws no empty line for the newline that ends the output", () => {
    expect(tailExecutionOutputLines("one\ntwo\n")).toEqual(["one", "two"])
    expect(tailExecutionOutputLines("one\n\n")).toEqual(["one", ""])
  })

  it("returns no lines for missing content", () => {
    expect(tailExecutionOutputLines(undefined)).toEqual([])
    expect(tailExecutionOutputLines("")).toEqual([])
  })
})
