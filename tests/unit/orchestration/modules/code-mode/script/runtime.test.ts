import { describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber, Schema } from "effect"
import type { CodeModeToolDescriptor } from "../../../../../../src/orchestration/modules/code-mode/descriptors.js"
import type { CodeModeResult, RetainedOutput } from "../../../../../../src/orchestration/modules/code-mode/result-format.js"
import { toolFailure, unknownTool, type RetainedView } from "../../../../../../src/orchestration/modules/code-mode/script/runtime.js"
import { scriptRuntime, type ScriptFixtureOptions } from "../../../../../helpers/code-mode-script.js"

const tool = (name: string): CodeModeToolDescriptor => ({ name, path: name.split("."), description: `${name} tool`, inputSchema: { type: "object" } })

const runtime = (names: readonly string[], options: Partial<ScriptFixtureOptions> = {}) => scriptRuntime({
  descriptors: names.map(tool),
  call: (name) => Effect.succeed(name),
  maxLogBytes: 50 * 1024,
  maxTextBytes: 50 * 1024,
  ...options,
})

const run = (code: string, names: readonly string[] = [], options: Partial<ScriptFixtureOptions> = {}) =>
  Effect.runPromise(runtime(names, options).execute(code))

const value = async (code: string, names: readonly string[] = [], options: Partial<ScriptFixtureOptions> = {}) => {
  const result = await run(code, names, options)
  if (!result.ok) throw new Error(`expected success, got ${result.error.kind}: ${result.error.message}`)
  return result.value
}

const failure = async (code: string, names: readonly string[] = [], options: Partial<ScriptFixtureOptions> = {}) => {
  const result = await run(code, names, options)
  if (result.ok) throw new Error(`expected failure, got value ${JSON.stringify(result.value)}`)
  return result.error
}

class UnsafeHostError extends Schema.TaggedError<UnsafeHostError>()("UnsafeHostError", { reason: Schema.String }) {}

describe("Code Mode host failure boundary", () => {
  test("a refused call keeps its message as a ToolFailure", async () => {
    const error = await failure("return await tools.host.call({})", ["host.call"], { call: () => Effect.fail(toolFailure("File not found: /scratch/report.json")) })
    expect(error).toStrictEqual({ kind: "ToolFailure", message: "Error: File not found: /scratch/report.json\n    at <program>:1:14", location: { line: 1, column: 14 } })
  })

  test("an unknown host failure or defect reaches the script with no host text", async () => {
    for (const cause of [
      Effect.fail(new UnsafeHostError({ reason: "Authorization: typed-secret" })),
      Effect.die(new Error("postgres://user:defect-secret@example.invalid")),
    ]) {
      const result = await run("return await tools.host.call({})", ["host.call"], { call: () => cause })
      expect(result).toStrictEqual({ ok: false, error: { kind: "ToolFailure", message: "Error: Tool execution failed\n    at <program>:1:14", location: { line: 1, column: 14 } } })
    }
  })

  test("a caught tool failure is an Error value with its message", async () => {
    const caught = await value(
      `try { await tools.host.call({}); return "no" } catch (e) { return { isError: e instanceof Error, message: e.message } }`,
      ["host.call"],
      { call: () => Effect.fail(toolFailure("Refused")) },
    )
    expect(caught).toStrictEqual({ isError: true, message: "Refused" })
  })

  test("interrupting the run interrupts the calls it started", async () => {
    const started = Promise.withResolvers<void>()
    const interrupted = Promise.withResolvers<void>()
    const fiber = Effect.runFork(runtime(["host.call"], {
      call: () => Effect.sync(() => started.resolve()).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
      ),
    }).execute("const pending = tools.host.call({}); return await pending"))
    await started.promise
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    await interrupted.promise
  })
})

describe("Code Mode tool paths", () => {
  test("dotted names nest, and a dotted bracket segment names the same tool", async () => {
    const names = ["api.issues.list"]
    expect(await value(`return {
      calls: [await tools.api.issues.list({}), await tools.api["issues.list"]({}), await tools["api.issues"].list({})],
      keys: [Object.keys(tools.api), Object.keys(tools.api.issues), Object.keys(tools["api.issues"])]
    }`, names)).toEqual({
      calls: ["api.issues.list", "api.issues.list", "api.issues.list"],
      keys: [["issues"], ["list"], ["list"]],
    })
  })

  test("enumerates namespaces and tools in catalog order through Object.keys and for...in", async () => {
    const names = ["github.list_issues", "github.get_issue", "memory.search", "playwright.navigate"]
    expect(await value(`
      const names = []
      for (const ns in tools) for (const name in tools[ns]) names.push(ns + "." + name)
      return { namespaces: Object.keys(tools), names }
    `, names)).toEqual({ namespaces: ["github", "memory", "playwright"], names })
  })

  test("an unknown namespace fails to enumerate with UnknownTool", async () => {
    const error = await failure(`return Object.keys(tools.nonexistent)`, ["github.list_issues"])
    expect(error.kind).toBe("UnknownTool")
    expect(error.message).toContain("Unknown tool namespace 'nonexistent'")
  })

  test("a namespace without its own tool is not callable", async () => {
    const error = await failure(`return await tools.issues({})`, ["issues.list"])
    expect(error.kind).toBe("UnknownTool")
    expect(error.message).toContain("Tool 'issues' is not callable")
    expect(await value(`return await tools.issues({}).catch((e) => "recovered: " + e.message)`, ["issues.list"]))
      .toBe("recovered: Tool 'issues' is not callable.")
  })

  test("a name outside the catalog goes to the host, whose UnknownTool answer keeps its suggestions", async () => {
    const asked: string[] = []
    const error = await failure(`return await tools.later.arrived({})`, ["github.list_issues"], {
      call: (name) => Effect.suspend(() => {
        asked.push(name)
        return Effect.fail(unknownTool(name))
      }),
    })
    expect(asked).toEqual(["later.arrived"])
    expect(error).toStrictEqual({
      kind: "UnknownTool",
      message: "Error: Unknown tool 'later.arrived'. A script cannot call it. If it is in your own tool list, call it directly, outside the script.\n    at <program>:1:14",
      location: { line: 1, column: 14 },
      suggestions: ["Use searchCatalog to find the tools that a script can call."],
    })
  })

  test("a call with no argument passes an empty object, and a second argument is refused", async () => {
    const received: unknown[] = []
    await value(`return await tools.notes.echo()`, ["notes.echo"], { call: (_, input) => Effect.sync(() => received.push(input)) })
    expect(received).toStrictEqual([{}])
    const error = await failure(`return await tools.notes.echo({}, {})`, ["notes.echo"])
    expect(error).toMatchObject({ kind: "InvalidToolInput", message: expect.stringContaining("Tool 'notes.echo' expects at most one input object.") })
  })

  test("tool input crosses as JSON data, so a conditional undefined field drops", async () => {
    const received: unknown[] = []
    await value(
      `return await tools.adapter.call({ q: undefined, limit: 0 / 0, rate: 1 / 0, items: [1, undefined, 2], holes: [1, , 3] })`,
      ["adapter.call"],
      { call: (_, input) => Effect.sync(() => received.push(input)) },
    )
    expect(received).toStrictEqual([{ limit: null, rate: null, items: [1, null, 2], holes: [1, null, 3] }])
  })

  test("a promise in an argument is awaited, a function is left out, and a value with no data form is refused", async () => {
    const received: unknown[] = []
    await value(
      `return await tools.notes.save({ id: tools.notes.create({}), format: () => 1, items: [() => 1, new Set([2])] })`,
      ["notes.create", "notes.save"],
      { call: (name, input) => Effect.sync(() => name === "notes.create" ? "created" : received.push(input)) },
    )
    expect(received).toStrictEqual([{ id: "created", items: [null, [2]] }])
    expect(await failure(`return await tools.notes.save({ id: 1n })`, ["notes.save"])).toMatchObject({
      message: expect.stringContaining("Argument 1 to tools.notes.save contains a bigint, which cannot be passed to the host."),
    })
    for (const call of ["await tools.notes.save({ bytes: new Uint8Array(1) })", "text(new Uint8Array(1))", 'store("bytes", new Uint8Array(1))']) {
      expect(await failure(call, ["notes.save"])).toMatchObject({ kind: "InvalidDataValue", message: expect.stringContaining("bytes.toBase64()") })
    }
  })

  test("a catalog query sent to the file search is refused with the call that finds tools", async () => {
    const asked: string[] = []
    const call: ScriptFixtureOptions["call"] = (name) => Effect.sync(() => asked.push(name))
    const fileSearch = { descriptors: [{ ...tool("search"), direct: true as const }], call }
    expect(await failure(`return await tools.search({ query: "issues" })`, [], fileSearch)).toMatchObject({
      kind: "InvalidToolInput",
      message: expect.stringContaining("tools.search searches file contents and needs `pattern`. To find tools, call searchCatalog({ query })."),
    })
    expect(asked).toEqual([])
    await value(`await tools.search({ pattern: "issues", limit: 5 }); return await tools.search({ path: "src" })`, [], fileSearch)
    // An external tool of the same name takes its own `query`.
    await value(`return await tools.search({ query: "issues" })`, ["search"], { call })
    expect(asked).toEqual(["search", "search", "search"])
  })

  test("the copied argument conversion is the pinned upstream slice with only its listed edits", async () => {
    const upstream = await Bun.file(new URL("upstream-tool-argument.txt", import.meta.url)).text()
    expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe("85ce5dc84dc690a3dc4d736386f1101e6231d8c107eca02d28e6c4ce95a4d9b7")
    const copy = await Bun.file(new URL("../../../../../../src/orchestration/modules/code-mode/script/tool-argument.ts", import.meta.url)).text()
    const unedited = copy.replace(/^\/\/ oxlint-disable-next-line .*\n/m, "").replace("export const toJson", "const toJson").replace("{ [key: string]: Json }", "Record<string, Json>")
    expect(unedited).toEndWith(`\n${upstream}`)
  })
})

test("each execution reads its own snapshot and returns private changes unless the program did not start", async () => {
  const script = runtime([])
  const execute = (source: string) => Effect.runPromise(script.execute(source, [["base", "3"]]))
  expect(await execute(`store("n", load("base") + 1); store("base", undefined); return load("n")`))
    .toEqual({ ok: true, value: 4, writes: [["n", "4"], ["base"]] })
  expect(await execute(`return [typeof load("n"), load("base")]`)).toEqual({ ok: true, value: ["undefined", 3] })
  expect(await execute(`
    store("base", JSON.parse('{"list":[{"__proto__":42,"other":true}]}'))
    return load("base")
  `)).toEqual({ ok: true, value: { list: [{ other: true }] }, writes: [["base", '{"list":[{"other":true}]}']] })
  const failed = await execute(`store("base", 7); text("before"); throw new Error("discard")`)
  expect(failed).toMatchObject({ ok: false, texts: ["before"], writes: [["base", "7"]] })
  expect(await execute(`store("base", 7); const x = ;`)).not.toHaveProperty("writes")
})

test("reports the start of exactly the programs that the engine runs", async () => {
  const starts = async (source: string) => {
    let started = false
    const result = await Effect.runPromise(runtime([]).execute(source, [], () => { started = true }))
    return { started, refused: !result.ok && result.error.kind === "ParseError" }
  }
  for (const source of ["return 1", "throw new Error('ran')", "'use strict'; const x = 8", "const console = 1", "{ const tools = 1 }"]) expect(await starts(source), source).toEqual({ started: true, refused: false })
  for (const source of ["const x = ;", "'use strict'; const x = 010", "'use strict'; with ({}) {}", ...["tools", "searchCatalog", "store", "load", "text"].map((name) => `const ${name} = 1`)]) expect(await starts(source), source).toEqual({ started: false, refused: true })
})

describe("Code Mode searchCatalog", () => {
  test("searchCatalog is a synchronous global", async () => {
    expect(await value(`return {
      type: typeof searchCatalog,
      matches: searchCatalog({ query: "echo" }).items.map((item) => item.path),
      all: searchCatalog({ query: undefined }).items.length
    }`, ["host.echo", "host.other"])).toEqual({ type: "function", matches: ["tools.host.echo"], all: 2 })
  })

  test("searchCatalog takes a string as its query, also through tools unless a tool owns that path", async () => {
    expect(await value(`return {
      global: searchCatalog("echo").items.map((item) => item.path),
      alias: (await tools.searchCatalog("echo")).items.map((item) => item.path),
      chained: await tools.searchCatalog({ query: "other" }).then(({ items }) => items.length),
    }`, ["host.echo", "host.other"])).toEqual({ global: ["tools.host.echo"], alias: ["tools.host.echo"], chained: 1 })
    expect(await value(`return await tools.searchCatalog("echo")`, ["searchCatalog"])).toBe("searchCatalog")
    // A string also finds the native tools, which an object request lists only with `includeNative`.
    const native = { descriptors: [{ ...tool("read"), direct: true as const }] }
    expect(await value(`return [searchCatalog("read"), searchCatalog({ query: "read" })].map(({ items }) => items.length)`, [], native)).toEqual([1, 0])
  })

  test("only renders signatures on the requested page and reuses them across runs", async () => {
    const reads: string[] = []
    const descriptors = ["read", "read.look-up"].map((name) => ({
      ...tool(name),
      ...(name === "read" ? { direct: true as const } : {}),
      inputSchema: { type: "object", get properties() { reads.push(name); return { field: { type: "string" } } } },
    }))
    const script = runtime([], { descriptors })
    const execute = (source: string) => Effect.runPromise(script.execute(source))
    expect(await execute("return Object.keys(tools)")).toEqual({ ok: true, value: ["read"] })
    expect(reads).toEqual([])
    const first = "return searchCatalog({ includeNative: true, limit: 1 })"
    expect(await execute(first)).toMatchObject({ ok: true, value: { items: [{ path: "tools.read" }], remaining: 1, next: { offset: 1 } } })
    expect(new Set(reads)).toEqual(new Set(["read"]))
    reads.length = 0
    await execute(first)
    expect(reads).toEqual([])
    expect(await execute("return searchCatalog({ includeNative: true, offset: 1 })")).toMatchObject({
      ok: true, value: { items: [{ path: 'tools.read["look-up"]' }], remaining: 0, next: null },
    })
    expect(new Set(reads)).toEqual(new Set(["read.look-up"]))
  })

  test("rejects invalid search input as InvalidToolInput", async () => {
    for (const input of [`{ limit: 0.5 }`, `{ offset: -1 }`, `{ offset: 0.5 }`, `{ offset: ${Number.MAX_SAFE_INTEGER + 1} }`, `{ offset: "1" }`, `{ namespace: 7 }`, `{ includeNative: "true" }`]) {
      const error = await failure(`return searchCatalog(${input})`, ["orders.lookup"])
      expect(error.kind).toBe("InvalidToolInput")
      expect(error.message).toStartWith("Error: Invalid input for tool 'searchCatalog': ")
    }
  })
})

describe("Code Mode console retention", () => {
  test("a log-only budget keeps a whole-line prefix and leaves a large return value and warnings whole", async () => {
    const result = await run(
      `console.log("é"); console.log("é"); console.log(""); Promise.reject(new Error("boom")); return "r".repeat(100_000)`,
      [],
      { maxLogBytes: 5 },
    )
    expect(result).toMatchObject({
      ok: true,
      value: "r".repeat(100_000),
      truncated: true,
      logs: ["é", "[2 more console lines dropped after the 5-byte retention budget]"],
      warnings: [{ kind: "ExecutionFailure", message: "Unhandled rejection from an un-awaited promise: Error: boom\n    at <program>:1:69" }],
    })
  })

  test.each<{ maxLogBytes: number; lines: string[]; kept: string[]; dropped: number }>([
    { maxLogBytes: 0, lines: ["", "a", ""], kept: [], dropped: 3 },
    { maxLogBytes: 4, lines: ["é", ""], kept: ["é", ""], dropped: 0 },
  ])("retains a UTF-8 whole-line prefix: $maxLogBytes bytes, $lines", async ({ maxLogBytes, lines, kept, dropped }) => {
    const streamed: string[] = []
    const result = await run(`for (const line of ${JSON.stringify(lines)}) console.log(line); return null`, [], {
      maxLogBytes,
      onLog: (line) => streamed.push(line),
    })
    expect(streamed).toEqual(lines)
    expect(result.logs).toEqual(dropped ? [...kept, `[${dropped} more console lines dropped after the ${maxLogBytes}-byte retention budget]`] : kept)
    expect(result.truncated).toBe(dropped ? true : undefined)
  })

  test("streams each line while the program runs, before the call that follows it, with the run's own view", async () => {
    const events: string[] = []
    const views: RetainedView[] = []
    const script = runtime(["host.call"], {
      maxLogBytes: 4,
      onLog: (line, view) => {
        events.push(`log ${line} retained=${view.retainedLineCount}`)
        views.push(view)
      },
      call: () => Effect.sync(() => { events.push("call") }),
    })
    const results: (CodeModeResult & RetainedOutput)[] = []
    for (let attempt = 0; attempt < 2; attempt++) {
      events.length = 0
      results.push(await Effect.runPromise(script.execute(`console.log("a"); await tools.host.call({}); console.log("b"); console.log("c"); return 1`)))
      expect(events).toEqual(["log a retained=1", "call", "log b retained=2", "log c retained=2"])
    }
    expect(results[0]).toStrictEqual({ ok: true, value: 1, logs: ["a", "b", "[1 more console lines dropped after the 4-byte retention budget]"], truncated: true })
    expect(results[1]).toStrictEqual(results[0])
    expect(views[0]).toBe(views[2])
    expect(views[0]).not.toBe(views[3])
    expect(Object.isFrozen(views[0])).toBe(true)
  })

  test("text() keeps a whole-item prefix, strings as is and other values as compact JSON, and streams each item", async () => {
    const streamed: string[] = []
    const result = await run(`text("first"); text({ a: [1, "x"] }); text("x".repeat(20)); text("late"); return 1`, [], {
      maxTextBytes: 20,
      onText: (item) => streamed.push(item),
    })
    expect(streamed).toEqual(["first", '{"a":[1,"x"]}', "x".repeat(20), "late"])
    expect(result).toStrictEqual({ ok: true, value: 1, texts: ["first", '{"a":[1,"x"]}', "[2 more text() items dropped after the 20-byte retention budget]"] })
  })

  test("formats console values with the interpreter's own formatting", async () => {
    const result = await run(`console.log({ a: [1, "x"] }, Promise.resolve(1), 0 / 0); console.warn("careful"); return null`)
    expect(result.logs?.[1]).toBe("[warn] careful")
    expect(result.logs?.[0]).toStartWith(`{"a":[1,"x"]} `)
  })
})

describe("Code Mode TypeScript input", () => {
  test("keeps the source positions of runtime errors after stripping types", async () => {
    const error = await failure(`const identity = <T,>(value: T): T => value\nconst o: { x: number } | null = null\nreturn identity(o!.x)`)
    expect(error.location).toEqual({ line: 3, column: 17 })
  })

  test("reports a TypeScript parse error at its line in the submitted source", async () => {
    const error = await failure("const answer: number = 42\nreturn answer +")
    expect(error).toMatchObject({ kind: "ParseError", location: { line: 2, column: 16 } })
    expect(error.message).toContain("> 2 | return answer +\n")
  })

  test("accepts typed top-level await with an implicit final expression", async () => {
    expect(await value(`const x: number = await Promise.resolve(6)\nx * 7`)).toBe(42)
  })
})

test.each(["tools", "searchCatalog", "store", "load", "text"])("a script that declares the host global %s at its top level does not start", async (name) => {
  expect(await run(`text("ran"); const ${name} = 1`)).toEqual({ ok: false, error: { kind: "ParseError", message: `Cannot declare top-level '${name}' because it is a host global.` } })
  expect(await value(`return [1].map((${name}) => ${name} + 1)`)).toEqual([2])
})

describe("Code Mode confinement", () => {
  test("exposes no host escape capability", async () => {
    expect((await run("globalCounter = 1; return globalCounter")).ok).toBe(false)
    expect(await value(`return [typeof process, typeof eval, typeof globalThis.process, typeof globalThis.eval, typeof globalThis.fetch, Object.getOwnPropertyNames(globalThis)]`))
      .toEqual(["undefined", "undefined", "undefined", "undefined", "undefined", []])
    // An import reaches a host global by its string name, so the console sink has none.
    for (const escape of [`require("fs")`, `Function("return process")()`, `globalThis.constructor.constructor("return process")()`, `require("flywheel.consoleLine")`]) {
      expect((await run(`return ${escape}`)).ok).toBe(false)
    }
  })

  test("a change to a built-in prototype does not reach a script with another snapshot", async () => {
    const script = runtime([])
    const execute = (source: string) => Effect.runPromise(script.execute(source))
    const probe = `return [[1].map((n) => n + 1), "leaked" in {}]`
    // The interpreter hands clean built-ins to the next run, so the first run makes some to hand on.
    expect(await execute(probe)).toEqual({ ok: true, value: [[2], false] })
    expect(await execute(`Array.prototype.map = () => "changed"; Object.prototype.leaked = true; ${probe}`)).toEqual({ ok: true, value: ["changed", true] })
    expect(await execute(probe)).toEqual({ ok: true, value: [[2], false] })
  })
})
