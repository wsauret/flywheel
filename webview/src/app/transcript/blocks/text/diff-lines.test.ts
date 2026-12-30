import assert from "node:assert/strict"
import { test } from "node:test"

import { createElement, createTextNode, MemoryElement, nodes } from "../../../../test-support/render-ownership-host-fixture.js"
import { patchDiffLines } from "./diff-lines.js"

type HostNode = ReturnType<typeof createElement>
type Line = readonly [kind: "add" | "del" | "context", text: string, ...numbers: string[]]

/** The rows of a diff as the browser parses them. */
function rows(lines: readonly Line[]): HostNode {
  const parent = createElement("div")
  for (const [kind, text, ...numbers] of lines) {
    const row = createElement("div")
    row.setAttribute("class", `diff-line diff-${kind}`)
    for (const cell of [...numbers, kind === "add" ? "+" : kind === "del" ? "-" : " ", text]) {
      const span = createElement("span")
      span.append(createTextNode(cell))
      row.append(span)
    }
    parent.append(row)
  }
  return parent
}

function mounted(lines: readonly Line[]) {
  const diff = rows(lines)
  return {
    publish(next: readonly Line[]) {
      const original = Object.getOwnPropertyDescriptor(globalThis, "Element")
      Object.defineProperty(globalThis, "Element", { configurable: true, value: MemoryElement })
      try {
        // SAFETY: the memory host has each element member that the patcher reads.
        // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the memory host stands in for the DOM
        patchDiffLines(diff as never, rows(next) as never)
      } finally {
        if (original) Object.defineProperty(globalThis, "Element", original)
        else Reflect.deleteProperty(globalThis, "Element")
      }
    },
    line: (text: string) => {
      const node = diff.children.find(row => row.lastChild?.textContent === text)
      assert.ok(node, text)
      return { node, words: nodes(node).at(-1) }
    },
    shown: () => diff.children.map(row => row.children.map(cell => cell.textContent).join("|")),
  }
}

// PI-INTERACTION-062
test("a line that a proposal and its landed diff both hold stays the same node, between context that only the landed diff has", () => {
  const diff = mounted([["context", "same"], ["del", "old"], ["add", "new"], ["add", "kept as it was"], ["add", "formatted  later"]])
  const texts = ["same", "old", "new", "kept as it was"]
  const before = texts.map(diff.line)
  const replaced = diff.line("formatted  later").node
  diff.publish([["context", "above", "1", "1"], ["context", "same", "2", "2"], ["del", "old", "3", ""], ["add", "new", "", "3"], ["context", "kept as it was", "4", "4"], ["add", "formatted later", "", "5"], ["context", "below", "5", "6"]])
  assert.deepEqual(diff.shown(), ["1|1| |above", "2|2| |same", "3||-|old", "|3|+|new", "4|4| |kept as it was", "|5|+|formatted later", "5|6| |below"])
  for (const [index, text] of texts.entries()) {
    const after = diff.line(text)
    assert.ok(after.node === before[index]?.node && after.words === before[index]?.words, `the line "${text}" must keep its nodes`)
    assert.equal(after.words?.properties.edits, undefined, "a selection in the words stays")
  }
  assert.equal(diff.line("kept as it was").node.getAttribute("class"), "diff-line diff-context")
  assert.notEqual(diff.line("formatted later").node, replaced, "a line whose text changed is another line")
})

test("a line that streams keeps its node while its text grows and other lines follow", () => {
  const diff = mounted([["del", "old"], ["add", "const a"]])
  const { node, words } = diff.line("const a")
  diff.publish([["del", "old"], ["add", "const a = 1"], ["add", "next"]])
  assert.ok(diff.line("const a = 1").node === node && diff.line("const a = 1").words === words)
  assert.deepEqual(diff.shown(), ["-|old", "+|const a = 1", "+|next"])
  diff.publish([["add", "next"]])
  assert.deepEqual(diff.shown(), ["+|next"])
})
