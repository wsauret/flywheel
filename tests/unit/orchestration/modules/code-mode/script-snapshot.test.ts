import { describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { MAGIC, readScriptSnapshot, VERSION, writeScriptSnapshot, type SnapshotHeader } from "../../../../../src/orchestration/modules/code-mode/invocation/script-snapshot.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()
const MAX_BYTES = 64 * 1024
const DAMAGED = { unreadable: "its saved state is damaged" }
const UNREADABLE = { unreadable: "this release cannot read its saved state" }

const encoder = new TextEncoder()
const state = encoder.encode('{"build":"engine"}')
const data = [new Uint8Array([0, 1, 254, 255]), new Uint8Array()]
const header: SnapshotHeader = {
  processId: "script-1", cwd: "/work", tools: [{ name: "read" }, { name: "server.tool", binding: "digest" }], functions: ["agent"], outputTokens: 100, toolState: [],
  reads: [["/work/a.txt", { sha256: "hash", coverage: "full", position: 3 }]], nextCall: 4, activeMs: 5,
  output: { lines: ["one"], texts: [], nestedRows: [], omittedNestedRows: 0 },
  countedCalls: 2, calls: [{ tool: "read", input: "{}", status: "running" }], callErrors: [], images: [],
  waiting: [
    { key: "call:0", index: 0, name: "Bun.file", scriptFunction: true, input: { path: "a.txt" }, state: { kind: "answered", reply: { kind: "value", content: "{}", json: true }, data: { bytes: 4 } } },
    { key: "call:1", index: 1, name: "fetch", scriptFunction: true, input: {}, state: { kind: "answered", reply: { kind: "value", content: "{}", json: true }, data: { bytes: 0, headers: [["x-mark", "kept"]] } } },
    { key: "call:2", index: 2, name: "read", input: { path: "a.txt" }, state: { kind: "repeat" } },
  ],
  stateBytes: state.length,
}
const script = { header, state, data }
const bounds = (signal = new AbortController().signal, maxBytes = MAX_BYTES) => ({ maxBytes, signal })
const evidence = (bytes: Uint8Array) => ({ sha256: sha256(bytes), bytes: bytes.length })
const sha256 = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

function file(): string {
  return join(temporaryDirectory("flywheel-script-snapshot-"), "saved-work", "chat", "script-1.snapshot")
}
const left = (path: string): readonly string[] => readdirSync(dirname(path))

describe("the file of a saved script", () => {
  test("gives back what was written, and only its owner can read it", async () => {
    const path = file()
    const written = await writeScriptSnapshot(path, script, bounds())
    expect(written).toEqual(evidence(await Bun.file(path).bytes()))
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
    }
    expect(left(path)).toEqual(["script-1.snapshot"])
    expect(await readScriptSnapshot(path, "script-1", written, MAX_BYTES)).toEqual(script)
  })

  test("is refused when it is not what the row names", async () => {
    const path = file()
    const written = await writeScriptSnapshot(path, script, bounds())
    expect(await readScriptSnapshot(path, "script-1", { ...written, sha256: sha256(state) }, MAX_BYTES)).toEqual(DAMAGED)
    expect(await readScriptSnapshot(path, "script-1", written, written.bytes - 1)).toEqual(DAMAGED)
    expect(await readScriptSnapshot(path, "script-2", written, MAX_BYTES)).toEqual(UNREADABLE)
    truncateSync(path, written.bytes - 1)
    expect(await readScriptSnapshot(path, "script-1", written, MAX_BYTES)).toEqual(DAMAGED)
    expect(await readScriptSnapshot(join(dirname(path), "other"), "script-1", written, MAX_BYTES)).toEqual({ unreadable: "its saved state is gone" })
  })

  test("takes no more than its limit with the data of its answers, and leaves no file then", async () => {
    const path = file()
    const { bytes } = await writeScriptSnapshot(path, script, bounds())
    const over = join(dirname(path), "over")
    await expect(writeScriptSnapshot(over, { ...script, data: [new Uint8Array(5), new Uint8Array()] }, bounds(undefined, bytes))).rejects.toThrow(`it takes ${bytes + 1} bytes, more than the limit of ${bytes}`)
    expect(left(path)).toEqual(["script-1.snapshot"])
  })

  const SECRET = `ghp_${"a1B2".repeat(9)}`
  test.each([
    ["its engine state", { ...script, state: encoder.encode(JSON.stringify({ build: "engine", header: `Bearer ${SECRET}` })) }],
    ["the escaped text of its engine state", { ...script, state: encoder.encode(JSON.stringify(SECRET).replace("_", "\\u005f")) }],
    ["the text that it wrote", { ...script, header: { ...header, output: { ...header.output, lines: [SECRET] } } }],
    ["the data of an answer", { ...script, data: [encoder.encode(`token=${SECRET}`), new Uint8Array()] }],
  ])("is not written when %s holds a recognized secret", async (_place, holds) => {
    const path = file()
    await expect(writeScriptSnapshot(path, holds, bounds())).rejects.toThrow("it held a recognized secret")
    expect(await Bun.file(path).exists()).toBe(false)
  })

  test("is not left behind by a write whose time is over", async () => {
    const path = file()
    const stop = new AbortController()
    const written = writeScriptSnapshot(path, script, bounds(stop.signal))
    stop.abort(new Error("no more time"))
    await expect(written).rejects.toThrow("no more time")
    expect(await Bun.file(path).exists()).toBe(false)
  })

  test("is refused when another version or another program wrote it, or its header does not decode", async () => {
    const path = file()
    mkdirSync(dirname(path), { recursive: true })
    const refused = async (magic: string, version: number, json: Uint8Array, length = json.length): ReturnType<typeof readScriptSnapshot> => {
      const prefix = new Uint8Array(magic.length + 5)
      prefix.set(encoder.encode(magic))
      prefix[magic.length] = version
      new DataView(prefix.buffer).setUint32(magic.length + 1, length, true)
      const content = Buffer.concat([prefix, json, state, ...data])
      writeFileSync(path, content)
      return await readScriptSnapshot(path, "script-1", evidence(content), MAX_BYTES)
    }
    const json = encoder.encode(JSON.stringify(header))
    expect(await refused(MAGIC, VERSION, json)).toEqual(script)
    expect(await refused("X".repeat(MAGIC.length), VERSION, json)).toEqual(UNREADABLE)
    expect(await refused(MAGIC, VERSION + 1, json)).toEqual(UNREADABLE)
    expect(await refused(MAGIC, VERSION, json, 0)).toEqual(UNREADABLE)
    expect(await refused(MAGIC, VERSION, json, json.length + state.length + 100)).toEqual(UNREADABLE)
    expect(await refused(MAGIC, VERSION, new Uint8Array([255, 254]))).toEqual(UNREADABLE)
    expect(await refused(MAGIC, VERSION, encoder.encode("{\"processId\":\"script-1\"}"))).toEqual(UNREADABLE)
    expect(await refused(MAGIC, VERSION, encoder.encode(JSON.stringify({ ...header, stateBytes: state.length + 1 })))).toEqual(UNREADABLE)
    writeFileSync(path, "short")
    expect(await readScriptSnapshot(path, "script-1", evidence(encoder.encode("short")), MAX_BYTES)).toEqual(UNREADABLE)
  })
})

/** Each edit of the copied slices that the header of the copy lists. */
const EDITS: readonly (readonly [upstream: string, copy: string])[] = [
  ["as a Code Mode snapshot, so", "as a saved script, so"],
  ["OPENCODE_CODEMODE_SNAPSHOT", "FLYWHEEL_CODE_MODE_SNAPSHOT"],
  [`/** The most a snapshot file may hold, header included. */
export const MAX_BYTES = 64 * 1024 * 1024
export const DIRECTORY = "codemode"
const RETENTION = Duration.days(7)
/** A file younger than this may belong to a write in progress, so a sweep leaves it alone even when not kept. */
const GRACE = Duration.hours(1)

const EXTENSION = ".snapshot"
const TEMPORARY = ".tmp"
`, "\n"],
  ["parse(content: Uint8Array): CodeModeSnapshots.Saved |", "parse(content: Uint8Array<ArrayBuffer>): ScriptSnapshot |"],
  ["bytes: content.subarray(end)", "state: content.slice(end)"],
]

test("the copied layout and parser are the pinned upstream lines with only their listed edits", async () => {
  const upstream = await Bun.file(new URL("script/upstream-snapshot-file.txt", import.meta.url)).text()
  expect(sha256(new TextEncoder().encode(upstream))).toBe("b7f5d4588215c2357dcb2288d1be424fe961241e3614a6e029a24c14e96ba550")
  for (const [find] of EDITS) expect(upstream.split(find)).toHaveLength(2)
  const edited = EDITS.reduce((text, [find, replace]) => text.replace(find, () => replace), upstream)
  const copy = await Bun.file(new URL("../../../../../src/orchestration/modules/code-mode/invocation/script-snapshot.ts", import.meta.url)).text()
  const parser = edited.indexOf("function parse")
  expect(copy).toContain(edited.slice(0, parser))
  expect(copy).toContain(edited.slice(parser))
})
