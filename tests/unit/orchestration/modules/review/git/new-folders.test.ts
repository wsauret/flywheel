import { describe, expect, test } from "bun:test"
import type { ChangedFile } from "../../../../../../src/protocol/git/diff/tree-model.js"
import { grouped, innermostOf, NEW_FOLDER_FILES, newFolderCandidates, underAny } from "../../../../../../src/orchestration/modules/review/git/new-folders.js"
import { expectCopy } from "./_expect-copy.js"

/** `count` added files in `folder`. */
function added(folder: string, count: number): ChangedFile[] {
  return Array.from({ length: count }, (_, at) => ({ path: `${folder}/f${at}.json`, status: "added", additions: 1, deletions: 0, binary: false }))
}

const EDIT: ChangedFile = { path: "src/a.ts", status: "modified", additions: 1, deletions: 1, binary: false }

describe("new folders", () => {
  test("the candidates are the folders with enough added files and no other change, by depth", () => {
    const files = [...added("eval/out/run1", NEW_FOLDER_FILES), ...added("src/new", 3), EDIT]
    expect(newFolderCandidates(files, undefined).map((candidates) => [...candidates])).toEqual([
      [["eval", NEW_FOLDER_FILES]], [["eval/out", NEW_FOLDER_FILES]], [["eval/out/run1", NEW_FOLDER_FILES]],
    ])
    expect(newFolderCandidates([...added("eval", NEW_FOLDER_FILES), { ...EDIT, path: "eval/README.md" }], undefined)).toEqual([])
  })

  test("the candidates under a folder count their depth from it", () => {
    const files = [...added("eval/out/run1", NEW_FOLDER_FILES), ...added("eval/out/run2", NEW_FOLDER_FILES)]
    expect(newFolderCandidates(files, "eval/out").map((candidates) => [...candidates.keys()])).toEqual([["eval/out/run1", "eval/out/run2"]])
  })

  test("a chosen folder stands in place of its files", () => {
    expect(grouped([...added("eval/out", NEW_FOLDER_FILES), EDIT], new Map([["eval", NEW_FOLDER_FILES]]))).toEqual({
      files: [EDIT], folders: [{ path: "eval", files: NEW_FOLDER_FILES }],
    })
  })

  test("a folder that holds only one folder stands as the innermost of the chain", () => {
    const files = [...added("eval/prompt-cull/out/a", NEW_FOLDER_FILES), ...added("eval/prompt-cull/out/b", 3)]
    const count = NEW_FOLDER_FILES + 3
    expect([...innermostOf(new Map([["eval", count]]), newFolderCandidates(files, undefined))]).toEqual([["eval/prompt-cull/out", count]])
  })

  test("a path under a folder differs from one beside it", () => {
    const folders = new Set(["eval"])
    expect(["eval/a.json", "evaluate/a.json", "eval"].map((path) => underAny(path, folders))).toEqual([true, false, false])
  })
})

test("the copied folder rules are the pinned upstream file with only their listed edits", async () => {
  await expectCopy("new-folders", "69e052d3b3c6fb4fc25440dd00cac4f9a9855b3522c75245dc0e13609995b0d9", [
    ["import { type ChangedFile, NEW_FOLDER_FILES, type NewFolder } from \"@earendil-works/pi-roam/v1/vcs\";\n", "import type { ChangedFile, NewFolder } from \"../../../../protocol/git/diff/tree-model.js\";\n\n/** The fewest added files that make a new folder stand in place of them. */\nexport const NEW_FOLDER_FILES = 100;\n"],
    ["machine-paths: a repository's", "A repository's"],
    ["byDepth[depth]!.set", "byDepth[depth]?.set"],
    ["/** `files` with those under", "/** What `grouped` answers. */\ninterface Grouped {\n\treadonly files: ChangedFile[];\n\treadonly folders: NewFolder[];\n}\n\n/** `files` with those under"],
    ["): { readonly files: ChangedFile[]; readonly folders: NewFolder[] } {", "): Grouped {"],
  ])
})
