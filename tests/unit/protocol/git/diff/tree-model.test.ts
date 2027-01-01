import { describe, expect, it } from "bun:test"
import { type ChangedFile, type TreeNode, treeOf } from "../../../../../src/protocol/git/diff/tree-model.js"

const file = (path: string, status: ChangedFile["status"] = "modified"): ChangedFile => ({ path, status, additions: 1, deletions: 0, binary: false })

/** `nodes` as `[name, files, children]`, `[name, "new", files]` or a file's name, for comparing. */
function outline(nodes: readonly TreeNode[]): unknown[] {
  return nodes.map((node) => node.kind === "folder" ? [node.name, node.files, outline(node.children)]
    : node.kind === "new" ? [node.name, "new", node.files] : node.name)
}

// Ported with the tree, except the replaced file.
describe("treeOf", () => {
  it("puts folders before files, each in name order, with the files under each folder", () => {
    const tree = treeOf({ files: [file("b.ts"), file("src/z.ts"), file("src/a.ts"), file("a.ts")], folders: [], cut: false }, undefined)
    expect(outline(tree)).toEqual([["src", 2, ["a.ts", "z.ts"]], "a.ts", "b.ts"])
  })

  it("folds a chain of folders holding one folder each, a new folder at its end too", () => {
    const tree = treeOf({
      files: [file("apps/web/plugins/two/a.ts"), file("apps/web/plugins/one/b.ts")],
      folders: [{ path: "eval/output", files: 4260 }],
      cut: false,
    }, undefined)
    expect(outline(tree)).toEqual([["apps/web/plugins", 2, [["one", 1, ["b.ts"]], ["two", 1, ["a.ts"]]]], ["eval/output", "new", 4260]])
    expect(tree[1]?.path).toBe("eval/output")
  })

  it("names the nodes of a tree under a folder from there, keeping their paths whole", () => {
    const tree = treeOf({ files: [file("out/README.md")], folders: [{ path: "out/run", files: 100 }], cut: false }, "out")
    expect(outline(tree)).toEqual([["run", "new", 100], "README.md"])
    expect(tree.map((node) => node.path)).toEqual(["out/run", "out/README.md"])
  })

  it("shows a deleted file beside the folder that took its name", () => {
    const tree = treeOf({ files: [file("a", "deleted"), file("a/b", "added")], folders: [], cut: false }, undefined)
    expect(outline(tree)).toEqual([["a", 1, ["b"]], "a"])
    expect(tree.map((node) => node.path)).toEqual(["a", "a"])
  })
})
