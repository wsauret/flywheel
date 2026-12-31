import { describe, expect, spyOn, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync, type BufferEncodingOption, type ObjectEncodingOptions, type PathLike } from "node:fs"
import * as fsPromises from "node:fs/promises"
import { dirname, join, relative } from "node:path"

import { stateInEntry, projectEntryDir, projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { createLinkedFiles } from "../../../../../../src/orchestration/app-service/projections/files/linked-files.js"
import { LINKED_FILE_LIMIT_BYTES, LINKED_FILE_PIECE_BYTES, type LinkedFileQuery, type LinkedFileRefusal } from "../../../../../../src/protocol/transcript/linked-file-protocol-types.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const SESSION = "0123456789ab"
const OTHER_SESSION = "ba9876543210"
const temporaryDirectory = temporaryDirectories()

function put(path: string, content: string | Uint8Array): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

function fixture() {
  const root = realpathSync(temporaryDirectory("linked-files-"))
  const userDataRoot = join(root, "account")
  const projectRoot = join(root, "project")
  const stateDir = stateInEntry(projectEntryDir(userDataRoot, "project"))
  const worktree = join(root, "worktree")
  for (const directory of [projectRoot, stateDir, worktree]) mkdirSync(directory, { recursive: true })
  const asked: string[] = []
  const files = createLinkedFiles({
    directories: { projectRoot, stateDir, userDataRoot },
    directoryOf: async (_sessionId, blockId) => { asked.push(blockId); return blockId === "text:moved" ? worktree : projectRoot },
  })
  const read = (path: string, more: Partial<LinkedFileQuery> = {}) => files.read({ type: "linkedFile", sessionId: SESSION, blockId: "text:first", path, offset: 0, ...more })
  const scratch = (sessionId: string, name: string, state: string = stateDir) => join(state, "sessions", sessionId, "scratch", name)
  return { root, projectRoot, userDataRoot, stateDir, worktree, read, scratch, asked }
}

const refused = (reason: LinkedFileRefusal) => ({ kind: "refused" as const, reason })

describe("the files that a reply links", () => {
  test("a relative path means the directory in effect for its reply", async () => {
    const f = fixture()
    put(join(f.projectRoot, "out/a.txt"), "project")
    const moved = put(join(f.worktree, "out/a.txt"), "worktree")
    expect(await f.read("out/a.txt", { blockId: "text:moved" })).toMatchObject({ kind: "piece", name: "a.txt", path: moved, size: 8, data: Buffer.from("worktree").toString("base64") })
    expect(await f.read("./out/a.txt")).toMatchObject({ kind: "piece", data: Buffer.from("project").toString("base64") })
    expect(f.asked).toEqual(["text:moved", "text:first"])
  })

  test("the scratch folder of every session of the project is served, and nothing else of its data", async () => {
    const f = fixture()
    const own = put(f.scratch(SESSION, "deep/page.html"), "<p>")
    const other = put(f.scratch(OTHER_SESSION, "chart.png"), "png")
    expect(await f.read(own)).toMatchObject({ kind: "piece", path: own })
    expect(await f.read(other)).toMatchObject({ kind: "piece", path: other })
    expect(await f.read(put(join(f.stateDir, "flywheel.sqlite"), "store"))).toEqual(refused("outside"))
    expect(await f.read(put(join(f.stateDir, "sessions", SESSION, "owner.pid"), "1"))).toEqual(refused("outside"))
    expect(await f.read(put(join(f.stateDir, "sessions", "scratch", "x.txt"), "x"))).toEqual(refused("outside"))
    expect(await f.read(put(join(f.userDataRoot, "projects/other/sessions", SESSION, "scratch/a.txt"), "x"))).toEqual(refused("outside"))
  })

  test("the real location decides, so neither .. nor a link leads out", async () => {
    const f = fixture()
    const secret = put(join(f.root, "secret.txt"), "secret")
    expect(await f.read("../secret.txt")).toEqual(refused("outside"))
    expect(await f.read(secret)).toEqual(refused("outside"))
    symlinkSync(secret, join(f.projectRoot, "link.txt"))
    expect(await f.read("link.txt")).toEqual(refused("outside"))
    mkdirSync(dirname(f.scratch(SESSION, "x")), { recursive: true })
    symlinkSync(f.root, f.scratch(SESSION, "up"))
    expect(await f.read(join(f.scratch(SESSION, "up"), "secret.txt"))).toEqual(refused("outside"))
    // A link that stays inside opens, and its real path is stated.
    const real = put(join(f.projectRoot, "real.txt"), "real")
    symlinkSync(real, join(f.projectRoot, "alias.txt"))
    expect(await f.read("alias.txt")).toMatchObject({ kind: "piece", path: real, name: "real.txt" })
    put(join(f.root, "project-two/a.txt"), "neighbour")
    expect(await f.read("../project-two/a.txt")).toEqual(refused("outside"))
  })

  test("a path in the folder that held the project's data before a move opens where the data is now", async () => {
    const f = fixture()
    const now = put(f.scratch(SESSION, "page.html"), "<p>")
    expect(await f.read(f.scratch(SESSION, "page.html", projectStateDir(f.projectRoot)))).toMatchObject({ kind: "piece", path: now })
  })

  test("nothing, a folder, and a file over the limit are refused", async () => {
    const f = fixture()
    put(join(f.projectRoot, "docs/a.md"), "a")
    expect(await f.read("gone.txt")).toEqual(refused("missing"))
    expect(await f.read("docs/a.md/b")).toEqual(refused("missing"))
    expect(await f.read("bad\0name")).toEqual(refused("missing"))
    expect(await f.read("docs")).toEqual(refused("not-a-file"))
    const large = put(join(f.projectRoot, "large.bin"), "")
    truncateSync(large, LINKED_FILE_LIMIT_BYTES)
    expect(await f.read("large.bin")).toMatchObject({ kind: "piece", size: LINKED_FILE_LIMIT_BYTES })
    truncateSync(large, LINKED_FILE_LIMIT_BYTES + 1)
    expect(await f.read("large.bin")).toEqual(refused("too-large"))
  })

  test("a file arrives in bounded pieces, and one that changed between them is refused", async () => {
    const f = fixture()
    const bytes = Buffer.alloc(LINKED_FILE_PIECE_BYTES + 10, "ab")
    const path = put(join(f.projectRoot, "big.bin"), bytes)
    const first = await f.read("big.bin")
    if (first.kind !== "piece") throw new Error("refused")
    const { version } = first
    expect(Buffer.from(first.data, "base64").byteLength).toBe(LINKED_FILE_PIECE_BYTES)
    const second = await f.read("big.bin", { offset: LINKED_FILE_PIECE_BYTES, version })
    if (second.kind !== "piece") throw new Error("refused")
    expect(Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(second.data, "base64")]).equals(bytes)).toBe(true)
    // The same size with a new time is a change too.
    utimesSync(path, 1, 1)
    expect(await f.read("big.bin", { offset: LINKED_FILE_PIECE_BYTES, version })).toEqual(refused("changed"))
    appendFileSync(path, "x")
    expect(await f.read("big.bin", { offset: LINKED_FILE_PIECE_BYTES, version })).toEqual(refused("changed"))
    // A writer that replaces the file can leave nothing there for a moment.
    rmSync(path)
    expect(await f.read("big.bin", { offset: LINKED_FILE_PIECE_BYTES, version })).toEqual(refused("changed"))
  })

  test("another file with the same size and time in the place of the first is a change", async () => {
    const f = fixture()
    const path = put(join(f.projectRoot, "data.bin"), "first")
    const other = put(join(f.projectRoot, "other.bin"), "other")
    for (const file of [path, other]) utimesSync(file, 1, 1)
    const first = await f.read("data.bin")
    if (first.kind !== "piece") throw new Error("refused")
    renameSync(other, path)
    expect(await f.read("data.bin", { version: first.version })).toEqual(refused("changed"))
  })

  test.each([
    ["file", "project", "out/a.txt"],
    ["folder", "project", "out"],
    ["admitted folder", "project", "."],
    ["scratch folder", "state", `sessions/${SESSION}/scratch`],
  ] as const)("%s: a link that takes its place after the real path is known sends nothing from outside", async (_place, root, entry) => {
    const f = fixture()
    const admitted = root === "state" ? f.stateDir : f.projectRoot
    const path = put(root === "state" ? f.scratch(SESSION, "a.txt") : join(f.projectRoot, "out/a.txt"), "inside")
    const replaced = join(admitted, entry)
    const outside = join(f.root, "outside")
    const former = join(f.root, "former")
    put(join(outside, relative(replaced, path)), "secret")
    // The reader resolves the folder last, so this link lands between that answer and the open.
    const original = fsPromises.realpath
    function resolveThenSwap(asked: PathLike, options?: ObjectEncodingOptions | BufferEncoding | null): Promise<string>
    function resolveThenSwap(asked: PathLike, options: BufferEncodingOption): Promise<NonSharedBuffer>
    function resolveThenSwap(asked: PathLike, options?: ObjectEncodingOptions | BufferEncoding | null): Promise<string | NonSharedBuffer>
    async function resolveThenSwap(asked: PathLike): Promise<string | NonSharedBuffer> {
      const real = await original(asked)
      if (asked === admitted) {
        renameSync(replaced, former)
        symlinkSync(outside, replaced, entry === "out/a.txt" ? "file" : "junction")
      }
      return real
    }
    using _realpath = spyOn(fsPromises, "realpath").mockImplementation(resolveThenSwap)
    expect(await f.read(path)).toEqual(refused("changed"))
    expect(existsSync(former)).toBe(true)
  })

  test("an empty file is one empty piece", async () => {
    const f = fixture()
    put(join(f.projectRoot, "empty.txt"), "")
    expect(await f.read("empty.txt")).toMatchObject({ kind: "piece", size: 0, data: "" })
  })
})
