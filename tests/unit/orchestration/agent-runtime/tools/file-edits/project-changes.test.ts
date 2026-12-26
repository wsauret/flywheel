import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { publishFileEdits } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/file-edit-operation.js"
import { observeFileState } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/file-state.js"
import { publicationSteps, publishProjectChanges, removeEmptyDirectories, type ProjectChange } from "../../../../../../src/orchestration/agent-runtime/tools/file-edits/project-changes.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../../../helpers/posix-modes.js"

const directory = temporaryDirectories()
const bytes = (text: string): Buffer => Buffer.from(text)

function project() {
  const root = realpathSync(directory("project-changes-"))
  const at = (path: string): string => join(root, path)
  return {
    root, at,
    expected(path: string): ProjectChange["expected"] {
      const state = observeFileState(at(path))
      if (state.kind === "other") throw new Error("the fixture holds an entry of another kind")
      return state
    },
    publish: (changes: readonly ProjectChange[]) => publishProjectChanges({ root, changes, publish: operation => publishFileEdits({ executionCwd: root }, operation) }),
  }
}

describe.if(POSIX_FILE_MODES)("entries that are not only bytes", () => {
  test("a link is made, retargeted, replaced by a file, and removed, and its target is never touched", async () => {
    const { at, expected, publish, root } = project()
    writeFileSync(at("target"), "target\n")
    for (const name of ["retargeted", "replaced", "removed"]) symlinkSync("target", at(name))
    const outcome = await publish([
      { path: "made", after: bytes("no/such/file"), expected: { kind: "absent" }, entry: "link" },
      { path: "retargeted", after: bytes("made"), expected: expected("retargeted"), entry: "link" },
      { path: "replaced", after: bytes("file\n"), expected: expected("replaced"), entry: "file" },
      { path: "removed", after: undefined, expected: expected("removed") },
    ])
    expect(outcome).toMatchObject({ conflicts: [], end: { kind: "completed" } })
    expect([readlinkSync(at("made")), readlinkSync(at("retargeted"))]).toEqual(["no/such/file", "made"])
    expect(lstatSync(at("replaced")).isFile() && readFileSync(at("replaced"), "utf8")).toBe("file\n")
    expect(readFileSync(at("target"), "utf8")).toBe("target\n")
    expect(readdirSync(root).sort()).toEqual(["made", "replaced", "retargeted", "target"])
  })

  test("a link that another writer changed, or put in place of a file, is a conflict and stays", async () => {
    const { at, expected, publish } = project()
    symlinkSync("before", at("link"))
    writeFileSync(at("file"), "before\n")
    const changes: ProjectChange[] = [
      { path: "link", after: bytes("mine"), expected: expected("link"), entry: "link" },
      { path: "file", after: bytes("mine\n"), expected: expected("file"), entry: "file" },
      { path: "new", after: bytes("mine\n"), expected: { kind: "absent" }, entry: "file" },
    ]
    for (const name of ["link", "file"]) rmSync(at(name))
    for (const name of ["link", "file", "new"]) symlinkSync("theirs", at(name))
    expect(await publish(changes)).toMatchObject({ applied: [], conflicts: ["link", "file", "new"], end: { kind: "completed" } })
    expect(["link", "file", "new"].map(name => readlinkSync(at(name)))).toEqual(["theirs", "theirs", "theirs"])
    expect(existsSync(at("theirs"))).toBe(false)
  })

  test("the executable mark changes alone, and work that states no mark keeps every bit", async () => {
    const { at, expected, publish } = project()
    const modes = { marked: 0o640, unmarked: 0o755, kept: 0o711, silent: 0o751 }
    for (const [name, mode] of Object.entries(modes)) { writeFileSync(at(name), "same\n"); chmodSync(at(name), mode) }
    const change = (path: string, entry?: ProjectChange["entry"]): ProjectChange => ({ path, after: bytes("same\n"), expected: expected(path), ...(entry ? { entry } : {}) })
    expect(await publish([change("marked", "executable"), change("unmarked", "file"), change("kept", "executable"), change("silent")])).toMatchObject({ conflicts: [], end: { kind: "completed" } })
    expect(Object.keys(modes).map(name => (lstatSync(at(name)).mode & 0o777).toString(8))).toEqual(["750", "644", "711", "751"])
  })
})

test("writes go before deletions, except a deletion whose path blocks a write", () => {
  const change = (path: string, after?: string) => ({ path, after })
  const steps = (changes: readonly ReturnType<typeof change>[], fold?: (path: string) => string) => {
    const { blocking, writes, deletions } = publicationSteps(changes, fold)
    return [blocking, writes, deletions].map(step => step.map(({ path }) => path))
  }
  expect(steps([change("a-old"), change("b-new", "x"), change("dir/file"), change("dir", "x"), change("file"), change("file/inside", "x")]))
    .toEqual([["dir/file", "file"], ["b-new", "dir", "file/inside"], ["a-old"]])
  expect(steps([change("Name"), change("name", "x")])).toEqual([[], ["name"], ["Name"]])
  const lower = (path: string): string => path.toLowerCase()
  expect(steps([change("Name"), change("name", "x")], lower)).toEqual([["Name"], ["name"], []])

  // A directory takes a new spelling only when nothing is left in the old one.
  const respelled = [change("Dir/Sub/a"), change("Dir/gone"), change("Same/gone"), change("dir/sub/a", "x"), change("Same/b", "x")]
  expect(steps(respelled, lower)).toEqual([["Dir/Sub/a", "Dir/gone"], ["dir/sub/a", "Same/b"], ["Same/gone"]])
  expect(publicationSteps(respelled, lower).respelled).toEqual(["Dir/Sub", "Dir"])
  expect(steps(respelled)).toEqual([[], ["dir/sub/a", "Same/b"], ["Dir/Sub/a", "Dir/gone", "Same/gone"]])
  expect(publicationSteps(respelled).respelled).toEqual([])
})

test("only empty directories inside the root are removed", () => {
  const { root, at } = project()
  const outside = project()
  mkdirSync(outside.at("empty"))
  for (const path of ["nested/empty", "held/empty"]) mkdirSync(at(path), { recursive: true })
  writeFileSync(at("held/file"), "x")
  symlinkSync(outside.root, at("link"), "junction")
  removeEmptyDirectories(root, ["nested"], false)
  expect(existsSync(at("nested/empty"))).toBe(true)
  removeEmptyDirectories(root, ["nested", "held", "link/empty"], true)
  expect([existsSync(at("nested")), readdirSync(at("held")), existsSync(outside.at("empty"))]).toEqual([false, ["file"], true])
})
