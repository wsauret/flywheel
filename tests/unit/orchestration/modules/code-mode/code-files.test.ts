import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import type { ToolExecutionGateInput } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js"
import { callerToolGrant } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js"
import type { JsonValue } from "../../../../../src/infra/providers/auth/bounded-json.js"
import { resolveToolRowPresentation } from "../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { codeModeServices, InProcessInvocationWorker, workerLog } from "../../../../helpers/code-mode-worker.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fileScripts } from "./_file-script-fixtures.js"

const directories = temporaryDirectories()
const codeModeService = codeModeServices()
const openScripts = fileScripts(directories, codeModeService)

type Scripts = Awaited<ReturnType<typeof openScripts>>
let opened: Scripts[] = []
afterEach(() => {
  for (const scripts of opened) scripts.close()
  opened = []
})
const agent = async (options?: Parameters<typeof openScripts>[0]): Promise<Scripts> => {
  const scripts = await openScripts(options)
  opened.push(scripts)
  return scripts
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
/** What a script returned, or its text when that is no JSON. */
const returned = ({ content }: { readonly content: unknown }): JsonValue => {
  try { return JSON.parse(String(content)) } catch { return String(content) }
}
/** Bytes that are no UTF-8 text, with a text marker that a search of the store would find. */
const MARKER = "FILE-CONTENT-MARKER"
const binary = (size: number): Buffer => {
  const bytes = Buffer.alloc(size, 0xff)
  bytes.write(MARKER, 100)
  return bytes
}
const put = (path: string, content: string | Uint8Array): void => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

describe("Bun.file in a script", () => {
  it("reads a whole binary file and leaves only its path, size and hash on record", async () => {
    const scripts = await agent()
    const bytes = binary(2 * 1024 * 1024)
    put(scripts.path("data.bin"), bytes)
    const result = await scripts.run(`
      const bytes = await Bun.file("data.bin").bytes()
      return [bytes instanceof Uint8Array, bytes.length, bytes[0], new TextDecoder().decode(bytes.slice(100, ${100 + MARKER.length})) === ["FILE", "CONTENT", "MARKER"].join("-")]`)
    expect(returned(result)).toEqual([true, bytes.length, 255, true])
    const [input] = scripts.facts("tool.input.completed")
    expect(input?.payload).toMatchObject({ toolName: "read", input: { path: "data.bin", kind: "bytes" }, parentToolUseId: "outer1" })
    const [recorded] = scripts.facts("tool.result.recorded")
    expect(JSON.stringify(recorded?.payload)).toContain(`Read ${bytes.length} bytes. SHA-256: ${sha256(bytes)}`)
    expect(JSON.stringify(scripts.facts())).not.toContain(MARKER)
  })

  it("gives text, JSON, a buffer, parts, size, existence and details, and calls nothing until it is read", async () => {
    const scripts = await agent()
    put(scripts.path("a.json"), `${String.fromCharCode(0xfeff)}{"n":[1,2]}`)
    put(scripts.path("ten.txt"), "0123456789")
    mkdirSync(scripts.path("dir"))
    const { content } = await scripts.run(`
      const ten = Bun.file("ten.txt"), none = Bun.file("none.txt")
      const stat = await ten.stat()
      return JSON.stringify([
        await Bun.file("a.json").json(), (await Bun.file("a.json").text()).length, (await ten.arrayBuffer()).byteLength,
        await ten.slice(2, 5).text(), await ten.slice(-3).text(), await ten.slice(2, 8).slice(1, -1).text(), ten.slice(-4).size,
        ten.size, none.size, await ten.exists(), await none.exists(), await Bun.file("dir").exists(),
        stat.size, stat.isFile(), stat.isDirectory(), stat.mtime instanceof Date, Object.keys(ten).includes("size"), ten.name, Bun.file(new URL("${pathToFileURL(scripts.path("ten.txt")).href}")).size,
      ])`)
    expect(content).toBe(JSON.stringify([{ n: [1, 2] }, 11, 10, "234", "789", "3456", 4, 10, 0, true, false, false, 10, true, false, true, false, "ten.txt", 10]))
    const before = scripts.facts("tool.input.completed").length
    expect((await scripts.run(`const later = [Bun.file("ten.txt"), Bun.file("none.txt").slice(-1)]; return later.length`)).content).toBe("2")
    expect(scripts.facts("tool.input.completed")).toHaveLength(before)
  })

  it("rejects a missing file with Node's code, and never reads another file in its place", async () => {
    const scripts = await agent()
    put(scripts.path("config.json"), "{}")
    const { content } = await scripts.run(`
      const errors = []
      for (const read of [() => Bun.file("sub/config.json").text(), () => Bun.file("sub").stat(), () => Bun.file(".").bytes(), () => Bun.file("sub").delete(), () => Bun.file("sub/in/x").unlink()]) {
        try { await read(); errors.push("none") } catch (error) { errors.push([error.code, error instanceof Error]) }
      }
      return JSON.stringify(errors)`)
    expect(content).toBe('[["ENOENT",true],["ENOENT",true],["EISDIR",true],["ENOENT",true],["ENOENT",true]]')
    const uncaught = String((await scripts.run('await Bun.file("config.json").text(); await Bun.file("gone.txt").text()')).content)
    expect(uncaught).toContain("ENOENT: no such file or directory")
    expect(uncaught).toContain('Failed call: Bun.file({"path":"gone.txt","kind":"bytes"})')
    // An error of the program's own is no failed call, also after one that it caught.
    expect((await scripts.run('await Bun.file("gone.txt").text().catch(() => {}); await Bun.file("config.json").text(); throw new Error("mine")')).content).not.toContain("Failed call:")
  })

  it("takes a path as it is written, where the native tools would repair it", async () => {
    const scripts = await agent()
    put(scripts.path("a b.txt"), "other")
    const { content } = await scripts.run(`
      const code = (work) => work.then(() => "none", (error) => error.code), space = String.fromCharCode(0xa0)
      return JSON.stringify([await code(Bun.file("a\\\\ b.txt").text()), await code(Bun.file("a" + space + "b.txt").text()), await code(Bun.file("a" + space + "b.txt").delete()), await Bun.write("a" + space + "b.txt", "new")])`)
    expect(content).toBe('["ENOENT","ENOENT","ENOENT",3]')
    expect(readFileSync(scripts.path("a b.txt"), "utf8")).toBe("other")
    expect(readFileSync(scripts.path(`a${String.fromCharCode(0xa0)}b.txt`), "utf8")).toBe("new")
  })

  it("refuses an option that it does not have or that has another type, by name", async () => {
    const scripts = await agent()
    const tried = async (source: string) => (await scripts.run(source)).content
    expect(await tried('return Bun.file("a", { highWaterMark: 1 })')).toContain('Bun.file does not support the "highWaterMark" option')
    expect(await tried('return await Bun.write("a", "b", { mode: 0o600 })')).toContain('Bun.write does not support the "mode" option')
    expect(await tried('return new Bun.Glob("*").scanSync({ followSymlinks: true })')).toContain('does not support the "followSymlinks" option')
    expect(await tried('return await Bun.write("a", { b: 1 })')).toContain("Bun.write expects")
    const typeError = async (source: string) => tried(`try { await (async () => ${source})(); return "none" } catch (error) { return error instanceof TypeError ? error.message : String(error) }`)
    expect(await typeError('Bun.file("a", 5)')).toBe("Bun.file expects its options as an object.")
    expect(await typeError('Bun.write("a", "b", "c")')).toBe("Bun.write expects its options as an object.")
    expect(await typeError('new Bun.Glob("*").scanSync(5)')).toBe("Bun.Glob.scan expects its options as an object.")
    expect(await typeError('Bun.file("a", { type: 5 })')).toBe('Bun.file expects its "type" option to be a string.')
    expect(await typeError('new Bun.Glob("*").scanSync({ dot: "yes" })')).toBe('Bun.Glob.scan expects its "dot" option to be a boolean.')
    expect(await typeError('Bun.file("a").slice(0, 1).delete()')).toBe("Bun.file().delete cannot delete a part of a file.")
    expect(existsSync(scripts.path("a"))).toBe(false)
  })
})

describe("Bun.write in a script", () => {
  it("writes exact bytes and copies a file, with the native change record and no content on record", async () => {
    const scripts = await agent()
    const bytes = binary(300_000)
    put(scripts.path("in.bin"), bytes)
    const result = await scripts.run(`
      const source = Bun.file("in.bin")
      const copied = await Bun.write("out/copy.bin", source)
      const part = await Bun.write(Bun.file("out/part.bin"), (await source.bytes()).subarray(1, 4))
      const buffer = await Bun.file("out/buffer.bin").write(new Uint8Array([0, 254, 255]).buffer)
      return [copied, part, buffer]`)
    expect(returned(result)).toEqual([300_000, 3, 3])
    expect(readFileSync(scripts.path("out/copy.bin")).equals(bytes)).toBe(true)
    expect([...readFileSync(scripts.path("out/part.bin"))]).toEqual([255, 255, 255])
    expect([...readFileSync(scripts.path("out/buffer.bin"))]).toEqual([0, 254, 255])
    const inputs = scripts.facts("tool.input.completed").map(({ payload }) => [payload.toolName, payload.input])
    expect(inputs).toContainEqual(["write", { path: "out/copy.bin", bytes: 300_000 }])
    expect(JSON.stringify(scripts.facts("tool.result.recorded").map(({ payload }) => payload))).toContain(`Wrote 300000 bytes to out/copy.bin. SHA-256: ${sha256(bytes)}`)
    expect(scripts.facts("file.changed").map(({ payload }) => payload.displayPath)).toEqual(["out/copy.bin", "out/part.bin", "out/buffer.bin"])
    expect(JSON.stringify(scripts.facts())).not.toContain(MARKER)
  })

  it("replaces a file only at the version that this agent read or wrote", async () => {
    const scripts = await agent()
    put(scripts.path("old.bin"), binary(200))
    const attempt = async (source: string) => (await scripts.run(`try { return await ${source} } catch (error) { return error.message }`)).content
    const replace = 'Bun.write("old.bin", new Uint8Array([255, 1]))'
    expect(await attempt(replace)).toContain("no verified version of it")
    expect(await attempt('Bun.file("old.bin").delete()')).toContain("no verified version of it")
    // A part of the file proves no version.
    expect(await attempt(`Bun.file("old.bin").slice(0, 10).bytes().then(() => ${replace})`)).toContain("no verified version of it")
    expect(await attempt(`Bun.file("old.bin").bytes().then(() => ${replace})`)).toBe("2")
    expect([...readFileSync(scripts.path("old.bin"))]).toEqual([255, 1])
    expect(await attempt('Bun.write("old.bin", new Uint8Array([255, 2]))')).toBe("2")
    put(scripts.path("old.bin"), binary(200))
    expect(await attempt(replace)).toContain("differs from the version")
    expect(await attempt('Bun.file("old.bin").bytes().then(() => Bun.file("old.bin").unlink())')).toBe("null")
    expect(existsSync(scripts.path("old.bin"))).toBe(false)
  })

  it("writes a string by the rules of the native write, with its text beside the record", async () => {
    const scripts = await agent()
    put(scripts.path("crlf.txt"), "a\r\nb\r\n")
    const result = await scripts.run(`
      await Bun.file("crlf.txt").text()
      const generated = ["GENERATED", "TEXT"].join("-")
      const written = await Bun.write("crlf.txt", "a\\n" + generated + "\\n")
      const refused = await Bun.write("pasted.txt", "1|a\\n2|b").catch((error) => error.message)
      return [written, await Bun.write("n.txt", 42), refused]`)
    expect(returned(result)).toEqual([17, 2, expect.stringContaining("write refused: every line of the content starts with a read line-number prefix")])
    const published = readFileSync(scripts.path("crlf.txt"), "utf8")
    expect(published).toBe("a\r\nGENERATED-TEXT\r\n")
    expect(readFileSync(scripts.path("n.txt"), "utf8")).toBe("42")
    const calls = JSON.stringify(scripts.facts("tool.input.completed", "tool.result.recorded"))
    expect(scripts.facts("tool.input.completed").map(({ payload }) => payload.input)).toContainEqual({ path: "crlf.txt", bytes: 17, text: true })
    expect(calls).toContain(`Wrote ${published.length} bytes to crlf.txt. SHA-256: ${sha256(Buffer.from(published))}`)
    expect(scripts.outputs.join("\n")).toContain('-> Bun.write {"path":"crlf.txt","bytes":17,"text":true}')
    for (const kept of [calls, scripts.outputs.join("\n")]) expect(kept).not.toContain("GENERATED-TEXT")
    // The change record still holds the diff of a small change.
    expect(scripts.facts("file.artifact.recorded").map(({ payload }) => payload.evidence)).toContainEqual(expect.objectContaining({ displayPath: "crlf.txt", addedLines: 1, removedLines: 1, patch: expect.objectContaining({ kind: "retained" }) }))
  })

  it("keeps only the size of a change that is too large to compare", async () => {
    const scripts = await agent()
    const result = await scripts.run(`return [await Bun.write("line.txt", "x".repeat(1024 * 1024)), await Bun.write("line.bin", new Uint8Array(1024 * 1024).fill("x".charCodeAt(0)))]`)
    expect(returned(result)).toEqual([1024 * 1024, 1024 * 1024])
    const digest = sha256(readFileSync(scripts.path("line.txt")))
    for (const { payload } of scripts.facts("file.artifact.recorded")) {
      expect(payload.evidence).toMatchObject({ change: "added", before: null, after: { bytes: 1024 * 1024, sha256: digest }, patch: { kind: "omitted", reason: "target_over_bound" } })
    }
    expect(scripts.facts("file.artifact.recorded")).toHaveLength(2)
    expect(JSON.stringify(scripts.facts())).not.toContain("x".repeat(20))
  })

  it("rejects a write or a delete with the code of the file system", async () => {
    const scripts = await agent()
    put(scripts.path("dir/a.txt"), "a")
    const { content } = await scripts.run(`
      const failed = (work) => work.then(() => "none", (error) => [error.code, error.message.startsWith(error.code + ": ")])
      return JSON.stringify([await failed(Bun.write("dir", new Uint8Array([1]))), await failed(Bun.write("dir", "text")), await failed(Bun.file("dir").delete()), await failed(Bun.write("dir/a.txt/b", "text"))])`)
    expect(content).toBe('[["EISDIR",true],["EISDIR",true],["EISDIR",true],["ENOTDIR",true]]')
    expect(readFileSync(scripts.path("dir/a.txt"), "utf8")).toBe("a")
  })

  it("passes the module gate as the native tools do, with the physical target", async () => {
    const seen: ToolExecutionGateInput[] = []
    const scripts = await agent({ gate: (input) => {
      seen.push(input)
      return input.tool === "write" ? { kind: "veto", reason: "sealed by the charter" } : { kind: "allow" }
    } })
    put(scripts.path("a.bin"), binary(200))
    const { content } = await scripts.run(`await Bun.file("a.bin").bytes(); return await Bun.write("b.bin", new Uint8Array([255])).catch((error) => error.message)`)
    expect(content).toBe("sealed by the charter")
    expect(seen.map(({ tool, input, preparedReservedPaths }) => [tool, input.path, preparedReservedPaths])).toEqual([
      ["read", "a.bin", [scripts.path("a.bin")]], ["write", "b.bin", [scripts.path("b.bin")]],
    ])
    expect(existsSync(scripts.path("b.bin"))).toBe(false)
  })
})

describe("Bun.Glob and path in a script", () => {
  it("gives both forms of a scan a whole list, and names what it did not enter", async () => {
    const scripts = await agent()
    for (const path of ["a.ts", "src/b.ts", "src/in/c.ts", "node_modules/m/i.ts"]) put(scripts.path(path), "1")
    const { content } = await scripts.run(`
      const each = []
      for await (const path of new Bun.Glob("src/*.ts").scan()) each.push(path)
      return JSON.stringify([each, [...new Bun.Glob("**/*.ts").scanSync()].sort(), (await new Bun.Glob("*.ts").scan({ cwd: "src", absolute: true })), await new Bun.Glob("m/*.ts").scan("node_modules"), new Bun.Glob("**/*.ts").match("x/y.ts")])`)
    const text = String(content)
    expect(JSON.parse(text.split("\n", 1).join(""))).toEqual([["src/b.ts"], ["a.ts", "src/b.ts", "src/in/c.ts"], [scripts.path("src", "b.ts")], ["m/i.ts"], true])
    expect(text).toContain("Did not enter 1 artifact or ignored directory: node_modules/")
    expect(scripts.facts("tool.input.completed").every(({ payload }) => payload.toolName === "list")).toBe(true)
    expect((await scripts.run('return new Bun.Glob("*").scanSync({ cwd: "none" })')).content).toContain("ENOENT")
  })

  it("refuses a scan whose list is over the script's budget, and gives no part of it", async () => {
    const scripts = await agent({ service: { limits: { maxAggregateResultBytes: 2_000 } } })
    for (let index = 0; index < 300; index++) put(scripts.path("many", `${index}.txt`), "1")
    expect((await scripts.run('try { return new Bun.Glob("many/*.txt").scanSync().length } catch (error) { return error.message }')).content).toContain("aggregate limit")
  })

  it("imports the modules by name, resolves from the execution directory, and leaves the name path free", async () => {
    const scripts = await agent()
    const result = await scripts.run(`
      import path, { join } from "path"
      import node from "node:path"
      import { file, write, Glob } from "bun"
      await write("x.txt", "x")
      return [path.resolve("a", "b"), path.relative("a", "a/c"), join("a", "b"), node.sep, path[node.sep === "/" ? "posix" : "win32"].resolve("a"), path[node.sep === "/" ? "win32" : "posix"].resolve("a"), await file("x.txt").text(), new Glob("*.txt").scanSync().join()]`)
    expect(returned(result)).toEqual([scripts.path("a", "b"), "c", join("a", "b"), sep, scripts.path("a"), sep === "/" ? "\\a" : "/a", "x", "x.txt"])
    expect((await scripts.run('const path = "mine"; return path')).content).toBe("mine")
  })
})

describe("the file globals of an agent", () => {
  it("follow the grant of the native tool, in the same tool text for every agent of the tree", async () => {
    const tried = `
      const reason = (error) => error.message
      return [await Bun.file("a.txt").text().catch(reason), await Bun.write("b.bin", new Uint8Array([255])).catch(reason), await Bun.write("b.txt", "b").catch(reason), (() => { try { return new Bun.Glob("*.txt").scanSync().join() } catch (error) { return error.message } })()].join("\\n")`
    const refused = (tool: string) => expect.stringContaining(`The ${tool} tool is not granted to this agent.`)
    const descriptions = new Set<string>()
    const outcome = async (tools: readonly string[]) => {
      const scripts = await agent({ planned: { granted: callerToolGrant(["code", ...tools]) } })
      put(scripts.path("a.txt"), "a")
      descriptions.add(scripts.code.description)
      for (const name of ["read_file", "write_file", "glob_files", "Bun.file"]) expect(scripts.exposure.eligibleTools.has(name)).toBe(false)
      return String((await scripts.run(tried)).content).split("\n")
    }
    expect(await outcome(["read"])).toEqual(["a", refused("write"), refused("write"), refused("list")])
    expect(await outcome(["write"])).toEqual([refused("read"), "1", "1", refused("list")])
    expect(await outcome(["list"])).toEqual([refused("read"), refused("write"), refused("write"), "a.txt"])
    expect(descriptions.size).toBe(1)
    const [description] = descriptions
    for (const words of ["Bun.file(path)", "Bun.write(path, data)", "new Bun.Glob(pattern)"]) expect(description).toContain(words)
  })

  it("show as the rows of the native tools, each with its path or pattern", async () => {
    const scripts = await agent()
    put(scripts.path("src/a.bin"), binary(200))
    await scripts.run('await Bun.write("b.bin", Bun.file("src/a.bin")); new Bun.Glob("*.bin").scanSync("src"); await Bun.file("b.bin").delete()')
    expect(scripts.facts("tool.input.completed").map(({ payload }) => {
      const { name, detail } = resolveToolRowPresentation(String(payload.toolName), payload.input, scripts.project).presentation
      return [name, detail]
    })).toEqual([["Read", "src/a.bin"], ["Write", "b.bin"], ["List", '"*.bin" in src'], ["Write", "b.bin"]])
  })

  it("count toward the limit on nested calls", async () => {
    const scripts = await agent({ service: { limits: { maxToolCalls: 3 } } })
    expect((await scripts.run('for (let i = 0; i < 9; i++) await Bun.file("a").exists()')).content).toContain("tool-call limit of 3")
  })
})

describe("bytes beside the record", () => {
  it("count in the script's budget until it takes them", async () => {
    const scripts = await agent({ service: { limits: { maxAggregateResultBytes: 100_000 } } })
    put(scripts.path("a.bin"), binary(60_000))
    const read = '() => Bun.file("a.bin").bytes().then((bytes) => bytes.length, (error) => error.message)'
    // One after the other: each result is taken before the next one, so the budget holds only one.
    expect(returned(await scripts.run(`const read = ${read}; return [await read(), await read(), await read()]`))).toEqual([60_000, 60_000, 60_000])
    put(scripts.path("b.bin"), binary(120_000))
    expect((await scripts.run('return await Bun.file("b.bin").bytes().catch((error) => error.message)')).content).toContain("aggregate limit")
    expect((await scripts.run('return await Bun.write("c.bin", new Uint8Array(120_000).fill(255)).catch((error) => error.message)')).content).toContain("aggregate limit")
    expect(existsSync(scripts.path("c.bin"))).toBe(false)
  })

  it("count as a read only when the script took them", async () => {
    const scripts = await agent({ service: { limits: { maxAggregateResultBytes: 100_000 } } })
    const [exact, large] = [binary(100_000), binary(100_001)]
    put(scripts.path("exact.bin"), exact)
    put(scripts.path("large.bin"), large)
    const replaced = (path: string) => `await Bun.file("${path}").bytes().then((bytes) => bytes.length, () => "refused"), await Bun.write("${path}", new Uint8Array([255])).catch((error) => error.message)`
    expect(returned(await scripts.run(`return [${replaced("exact.bin")}, ${replaced("large.bin")}]`))).toEqual([100_000, 1, "refused", expect.stringContaining("no verified version of it")])
    expect(readFileSync(scripts.path("large.bin")).equals(large)).toBe(true)
    expect(scripts.facts("tool.result.recorded").map(({ payload }) => payload.outcome)).toEqual(["ok", "ok", "error", "error"])
  })

  it("take their room before the file is read", async () => {
    // The first read keeps its room until the other call was refused, or read its file too.
    const other = Promise.withResolvers<void>()
    const scripts = await agent({
      service: { limits: { maxAggregateResultBytes: 100_000 } },
      publisher: (own) => ({ ...own, result: async (call, result, meta) => { await own.result(call, result, meta); if (result.outcome === "error") other.resolve() } }),
    })
    for (const name of ["a.bin", "b.bin"]) put(scripts.path(name), binary(60_000))
    const realDigest = crypto.subtle.digest.bind(crypto.subtle)
    using digest = spyOn(crypto.subtle, "digest").mockImplementation(async (...given) => {
      if (digest.mock.calls.length > 1) other.resolve()
      await other.promise
      return realDigest(...given)
    })
    const both = returned(await scripts.run('return Promise.all(["a.bin", "b.bin"].map((name) => Bun.file(name).bytes().then(() => "read", () => "refused")))'))
    expect(both).toEqual(expect.arrayContaining(["read", "refused"]))
    expect(digest).toHaveBeenCalledTimes(1)
  })
})

describe("a BunFile in a variable", () => {
  it("works in the next script, with its slices, details and patterns", async () => {
    const scripts = await agent()
    put(scripts.path("ten.txt"), "0123456789")
    await scripts.run('const ten = Bun.file("ten.txt"), part = ten.slice(1, 4), stat = await ten.stat(), glob = new Bun.Glob("*.txt")')
    expect((await scripts.run("return JSON.stringify([await ten.text(), await part.text(), part.size, stat.isFile(), stat.mtime instanceof Date, glob.scanSync(), glob.match('a.txt'), await Bun.write('copy.txt', part)])")).content)
      .toBe('["0123456789","123",3,true,true,["ten.txt"],true,3]')
    expect(readFileSync(scripts.path("copy.txt"), "utf8")).toBe("123")
  })

  it("works after a suspension around a write, and keeps the script on its Worker while its own call runs", async () => {
    const workers = workerLog(() => new InProcessInvocationWorker())
    const [written, read] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const scripts = await agent({
      service: { openWorker: workers.openWorker, limits: { suspendAfterMs: 1 }, pool: { resetTimeoutMs: 600_000 } },
      gate: async ({ input }) => {
        if (input.path === "held.txt") await (input.kind ? read : written).promise
        return { kind: "allow" }
      },
    })
    const bytes = binary(50_000)
    put(scripts.path("a.bin"), bytes)
    const answered = async (type: "suspended" | "kept") => {
      while (!workers.opened.some(({ guestMessages }) => guestMessages.some((message) => message.type === type))) await new Promise((resolve) => setImmediate(resolve))
    }
    const running = scripts.run(`
      const file = Bun.file("a.bin"), kept = await file.bytes()
      const waited = [await Bun.write("held.txt", "held"), await Bun.file("held.txt").text()]
      const again = await file.slice(100, ${100 + MARKER.length}).text()
      return [...waited, kept.length, again.length, await Bun.write("b.bin", kept), await Bun.write("c.bin", file)]`)
    await answered("suspended")
    written.resolve()
    await answered("kept")
    read.resolve()
    expect(returned(await running)).toEqual([4, "held", 50_000, MARKER.length, 50_000, 50_000])
    for (const copy of ["b.bin", "c.bin"]) expect(readFileSync(scripts.path(copy)).equals(bytes)).toBe(true)
  })
})
