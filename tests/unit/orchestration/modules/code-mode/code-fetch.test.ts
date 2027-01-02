import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { resolveToolRowPresentation } from "../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { resultTargetName } from "../../../../../src/infra/substrate/output/projector/structured-event-tool-results.js"
import { asRecord } from "../../../../../src/infra/guards/record.js"
import type { JsonValue } from "../../../../../src/infra/providers/auth/bounded-json.js"
import type { ToolExecutionGateInput } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js"
import { callerToolGrant } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js"
import { codeModeServices, InProcessInvocationWorker, workerLog } from "../../../../helpers/code-mode-worker.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fileScripts } from "./_file-script-fixtures.js"

const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

const { postMessage } = InProcessInvocationWorker.prototype
const directories = temporaryDirectories()
const openScripts = fileScripts(directories, codeModeServices())

type Scripts = Awaited<ReturnType<typeof openScripts>>
let cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.toReversed()) cleanup()
  cleanups = []
})
const agent = async (options?: Parameters<typeof openScripts>[0]): Promise<Scripts> => {
  const scripts = await openScripts(options)
  cleanups.push(() => scripts.close())
  return scripts
}

const sha256 = (text: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")
const returned = ({ content }: { readonly content: unknown }): JsonValue => {
  try { return JSON.parse(String(content)) } catch { return String(content) }
}
/** The recorded text of each result, in record order. */
const recorded = (scripts: Scripts) => scripts.facts("tool.result.recorded").map(({ payload }): [string, string] => [String(payload.outcome), JSON.stringify(payload.content)])

/** A loopback server. `/hold` never answers, `/drip` sends one part and one more for each call of `more`, and any path
 *  with `?gated` answers once `open` lets it. `arrived` and `closed` tell when a request of a path came and when its
 *  connection ended early. Each of the three means one request, the first of its path unless `hit` counts another. */
function serve() {
  const hits = new Map<string, number>()
  const waiters = () => ({ arrived: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>(), opened: Promise.withResolvers<void>() })
  const requests = new Map<string, ReturnType<typeof waiters>>()
  const nth = (path: string, hit = 1) => {
    const known = requests.get(`${path} ${hit}`) ?? waiters()
    requests.set(`${path} ${hit}`, known)
    return known
  }
  const drips = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const encoder = new TextEncoder()
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 0,
    async fetch(request): Promise<Response> {
      const { host, pathname, searchParams } = new URL(request.url)
      const hit = (hits.get(pathname) ?? 0) + 1
      hits.set(pathname, hit)
      const seen = nth(pathname, hit)
      seen.arrived.resolve()
      request.signal.addEventListener("abort", () => seen.closed.resolve())
      if (searchParams.has("gated")) await seen.opened.promise
      switch (pathname) {
        case "/echo": return Response.json({ method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() }, { headers: { "x-reply": "REPLY-HEADER-VALUE" } })
        case "/moved": return Response.redirect("/echo", 302)
        case "/moved-hold": return Response.redirect("/hold", 302)
        case "/moved-password": return new Response(null, { status: 302, headers: { location: `http://user:HOP-PASSWORD@${host}/echo#HOP-FRAGMENT` } })
        case "/moved-dead": return new Response(null, { status: 302, headers: { location: "http://user:HOP-PASSWORD@127.0.0.1:1/x#HOP-FRAGMENT" } })
        case "/moved-far": return new Response(null, { status: 302, headers: { location: `${searchParams.get("to")}#HOP-FRAGMENT` } })
        case "/moved-file": return new Response(null, { status: 302, headers: { location: "file:///etc/hosts" } })
        case "/none": return new Response(null, { status: 204 })
        case "/hold": return await new Promise<Response>(() => {})
        case "/bytes": return new Response(Buffer.alloc(Number(searchParams.get("size")), "x"))
        case "/more":
          for (const drip of drips) drip.enqueue(encoder.encode("second"))
          return new Response("sent")
        case "/drip": {
          let own: ReadableStreamDefaultController<Uint8Array>
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              own = controller
              drips.add(controller)
              controller.enqueue(encoder.encode("first"))
            },
            cancel() { drips.delete(own) },
          }))
        }
      }
      return new Response("nothing here", { status: 404 })
    },
  })
  cleanups.push(() => { void server.stop(true) })
  return {
    url: (path: string) => `http://127.0.0.1:${server.port}${path}`,
    arrived: (path: string, hit?: number) => nth(path, hit).arrived.promise,
    closed: (path: string, hit?: number) => nth(path, hit).closed.promise,
    open: (path: string, hit?: number) => nth(path, hit).opened.resolve(),
    hits: (path: string) => hits.get(path) ?? 0,
  }
}

/** A loopback server whose response ends after a part of its body. */
function serveCut(): string {
  const server = Bun.listen({ port: 0, hostname: "127.0.0.1", socket: { data(socket) {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nfirst")
    socket.end()
  } } })
  cleanups.push(() => { server.stop(true) })
  return `http://127.0.0.1:${server.port}/cut`
}

const caught = (work: string): string => `(async () => { try { ${work}; return "none" } catch (error) { return [error.name, error instanceof DOMException, error.message, error.code ?? null] } })()`

describe("fetch in a script", () => {
  it("makes requests and reads each kind of response", async () => {
    const [scripts, server] = [await agent(), serve()]
    writeFileSync(scripts.path("body.txt"), "from a file")
    const result = await scripts.run(`
      const get = await fetch("${server.url("/echo?a=1#part")}")
      const got = [get.status, get.ok, get.statusText, get.url, get.headers.get("content-type"), get.bodyUsed, (await get.json()).method, get.bodyUsed]
      const post = async (body, headers) => { const r = await (await fetch(new URL("${server.url("/echo")}"), { method: "post", body, headers })).json(); return [r.method, r.body, r.headers["content-type"] ?? null] }
      const sent = [await post("text"), await post(new URLSearchParams({ a: "b c" })), await post(new Uint8Array([65, 66])), await post(Bun.file("body.txt"), new Headers({ "Content-Type": "text/x" }))]
      const moved = await fetch("${server.url("/moved")}"), still = await fetch("${server.url("/moved")}", { redirect: "manual" }), gone = await fetch("${server.url("/gone")}")
      const none = await fetch("${server.url("/none")}"), head = await fetch("${server.url("/echo")}", { method: "HEAD" })
      const copy = head.clone()
      return [got, sent, [moved.url, moved.redirected, moved.status], [still.status, still.headers.get("location")], [gone.status, gone.ok, await gone.text()], [none.status, none.body, await none.text()], [head.status, head.body], [copy.status, copy.url, copy.headers.get("x-reply"), await copy.text()], (await (await fetch("${server.url("/gone")}")).arrayBuffer()).byteLength]`)
    expect(returned(result)).toEqual([
      [200, true, "OK", server.url("/echo?a=1"), expect.stringContaining("application/json"), false, "GET", true],
      [["POST", "text", null], ["POST", "a=b+c", "application/x-www-form-urlencoded;charset=UTF-8"], ["POST", "AB", null], ["POST", "from a file", "text/x"]],
      [server.url("/echo"), true, 200], [302, "/echo"],
      [404, false, "nothing here"], [204, null, ""], [200, null], [200, server.url("/echo"), "REPLY-HEADER-VALUE", ""], 12,
    ])
  })

  it("records the address, header names, sizes and a hash, and shows them, but no header value and no body", async () => {
    const [scripts, server] = [await agent(), serve()]
    const result = await scripts.run(`
      const secret = ["HEADER", "SECRET"].join("-"), body = ["BODY", "MARKER"].join("-")
      const response = await fetch("${server.url("/echo")}", { method: "POST", headers: { Authorization: secret, "X-Trace": "1" }, body })
      const { headers, body: echoed } = await response.json()
      return [headers.authorization === secret, echoed === body, response.headers.get("x-reply").length]`)
    expect(returned(result)).toEqual([true, true, 18])
    const [input] = scripts.facts("tool.input.completed")
    expect(input?.payload).toMatchObject({ toolName: "fetch", parentToolUseId: "outer1", input: { url: server.url("/echo"), method: "POST", headers: ["authorization", "x-trace"], body_bytes: 11 } })
    const [end] = scripts.facts("tool.result.recorded")
    expect(JSON.stringify(end?.payload.content)).toMatch(/Status 200 from http:\/\/127\.0\.0\.1:\d+\/echo\. Read \d+ bytes\. SHA-256: [0-9a-f]{64}/)
    expect(scripts.outputs.join("\n")).toContain(`-> fetch {"url":"${server.url("/echo")}","method":"POST","headers":["authorization","x-trace"],"body_bytes":11}`)
    const size = /Read (\d+) bytes/.exec(JSON.stringify(end?.payload.content))?.[1]
    const row = resolveToolRowPresentation("fetch", input?.payload.input, scripts.project, { targetDescription: resultTargetName(asRecord(end?.payload)?.details) }).presentation
    expect(row).toEqual({ name: "Fetch", detail: `POST (200, ${size} B) ${server.url("/echo")}` })
    for (const kept of [JSON.stringify(scripts.facts()), scripts.outputs.join("\n"), JSON.stringify(row)]) {
      for (const hidden of ["HEADER-SECRET", "BODY-MARKER", "REPLY-HEADER-VALUE"]) expect(kept).not.toContain(hidden)
    }
  })

  it("gives and records the address of a redirect without its password and its fragment, also when the request fails", async () => {
    const [scripts, server, cut] = [await agent(), serve(), serveCut()]
    const results = [
      await scripts.run(`return (await fetch("${server.url("/moved-password")}")).url`),
      await scripts.run(`return await ${caught(`await fetch("${server.url("/moved-dead")}")`)}`),
      await scripts.run(`return await ${caught(`await (await fetch("${server.url(`/moved-far?to=${cut}`)}")).text()`)}`),
    ].map(returned)
    expect(results).toEqual([
      server.url("/echo"),
      ["TypeError", false, `The request to ${server.url("/moved-dead")} failed: ECONNREFUSED.`, "ECONNREFUSED"],
      ["TypeError", false, `Reading the response from ${cut} failed: ECONNRESET.`, "ECONNRESET"],
    ])
    expect(recorded(scripts)[0]?.[1]).toContain(`from ${server.url("/echo")}. Read 0 bytes, not to the end`)
    expect(recorded(scripts)[2]?.[1]).toMatch(/\/cut\. Read \d+ bytes, not to the end: ECONNRESET\./)
    for (const hidden of ["HOP-PASSWORD", "HOP-FRAGMENT"]) expect(JSON.stringify([results, scripts.facts()])).not.toContain(hidden)
  })

  it("holds a permit until the headers arrive, and none while the script reads the body", async () => {
    const scripts = await agent()
    const held: (() => void)[] = []
    let most = 0
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch({ url }) {
      if (url.endsWith("/ping")) return new Response("pong")
      const headers = Promise.withResolvers<void>()
      held.push(headers.resolve)
      most = Math.max(most, held.length)
      await headers.promise
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1)) } }))
    } })
    cleanups.push(() => { void server.stop(true) })
    const running = scripts.run(`const open = await Promise.all(Array.from({ length: 12 }, () => fetch("${server.url.href}", { signal: new AbortController().signal }))); return open.length`)
    // The gate of the fixture admits four calls at a time. Every body stays open.
    for (let answered = 0; answered < 12; answered++) {
      while (held.length < Math.min(4, 12 - answered)) await tick()
      for (let i = 0; i < 3; i++) await (await fetch(`${server.url.href}ping`)).text()
      held.shift()?.()
    }
    expect(returned(await running)).toBe(12)
    expect(most).toBe(4)
  })

  it("streams a body while the script makes other calls, and holds no permit for it", async () => {
    // The gate of the fixture admits four calls at a time.
    const [scripts, server] = [await agent(), serve()]
    const result = await scripts.run(`
      const open = await Promise.all(Array.from({ length: 6 }, () => fetch("${server.url("/drip")}")))
      const readers = open.map((response) => response.body.getReader()), decoder = new TextDecoder()
      const first = decoder.decode((await readers[0].read()).value)
      const written = await Bun.write("between.txt", first)
      await (await fetch("${server.url("/more")}")).text()
      const second = decoder.decode((await readers[0].read()).value)
      await Promise.all(readers.map((reader) => reader.cancel()))
      return [first, written, second, (await readers[0].read()).done]`)
    expect(returned(result)).toEqual(["first", 5, "second", true])
    expect(readFileSync(scripts.path("between.txt"), "utf8")).toBe("first")
    await server.closed("/drip")
    const drips = recorded(scripts).filter(([, content]) => content.includes("/drip"))
    expect(drips).toHaveLength(6)
    expect(drips.every(([outcome, content]) => outcome === "ok" && content.includes("not to the end: the script did not read the rest"))).toBe(true)
    expect(drips.some(([, content]) => content.includes(`Read 11 bytes, not to the end: the script did not read the rest. SHA-256: ${sha256("firstsecond")}`))).toBe(true)
  })

  it("closes a body that the program left unread, and does not report its call as still running", async () => {
    const [scripts, server] = [await agent(), serve()]
    expect(await scripts.run(`const unread = await fetch("${server.url("/drip")}"); return unread.status`)).toMatchObject({ outcome: "ok", content: "200" })
    await server.closed("/drip")
    expect(recorded(scripts)).toEqual([["ok", expect.stringContaining("Read 0 bytes, not to the end")]])
    // The row says that the size is what the script read, not what the address holds.
    expect(resultTargetName(asRecord(scripts.facts("tool.result.recorded")[0]?.payload)?.details)).toBe("200, 0 B read")
    // A script that throws lists the request with the calls that ran.
    const thrown = String((await scripts.run(`const r = await fetch("${server.url("/drip")}"); throw new Error("mine")`)).content)
    expect(thrown).toContain(`- fetch({"url":"${server.url("/drip")}","method":"GET"})`)
    expect(thrown).not.toContain("still running")
  })

  it("is not kept between scripts with the header values that the script did not read, and says so only when a script uses it", async () => {
    const [scripts, server] = [await agent(), serve()]
    expect((await scripts.run(`const r = await fetch("${server.url("/echo")}"); const theLastResponse = r, all = [r, "theLastResponse"]; const statusOf = () => r.status; let count = 1; return (await r.json()).method`)).content).toBe("GET")
    expect((await scripts.run("return ++count")).content).toBe("2")
    for (const use of ["r.status", "theLastResponse.ok", "all.length", "statusOf()"]) {
      expect((await scripts.run(`return ${use}`)).content).toContain("which was not saved: a response from fetch() is never saved")
    }
    const saved = scripts.saved().map(([, value]) => Buffer.from(Bun.zstdDecompressSync(Buffer.from(value ?? "", "base64"))).toString()).join("\n")
    expect(saved).toContain("statusOf")
    for (const kept of [saved, JSON.stringify(scripts.facts())]) expect(kept).not.toContain("REPLY-HEADER-VALUE")
    expect((await scripts.run("const r = 'new'; return [r, statusOf()].length")).content).toBe("2")
  })

  it("is not kept on the global object either, and the values beside it are", async () => {
    const [scripts, server] = [await agent(), serve()]
    expect((await scripts.run(`globalThis.r = await fetch("${server.url("/echo")}"); globalThis.all = [r]; globalThis.helper = () => "helps"; globalThis.method = (await r.json()).method`)).content).toBe("GET")
    for (const use of ["r.status", "all.length"]) {
      expect((await scripts.run(`return ${use}`)).content).toContain("which was not saved: a response from fetch() is never saved")
    }
    expect((await scripts.run("return helper() + method + Object.keys(globalThis)")).content).toBe("helpsGEThelper,method")
    // A script can put a new response on it. An object that cannot change would keep that one, so nothing is saved.
    expect((await scripts.run(`globalThis.r = await fetch("${server.url("/echo")}"); Object.freeze(globalThis); return r.status`)).content).toContain("Variables not saved for later scripts: helper, method, r.")
    expect((await scripts.run("globalThis.helper = 'new'; return typeof globalThis.r")).content).toBe("undefined")
  })

  it("is no running call once the script has all of it, however long its record takes", async () => {
    const [server, cut] = [serve(), serveCut()]
    const scripts = await agent({ publisher: (own) => ({ ...own, result: async (...end) => {
      for (let i = 0; i < 50; i++) await tick()
      await own.result(...end)
    } }) })
    expect((await scripts.run(`return await (await fetch("${server.url("/bytes?size=3")}")).text()`)).content).toBe("xxx")
    expect((await scripts.run(`return (await fetch("${server.url("/echo")}", { method: "HEAD" })).status`)).content).toBe("200")
    expect((await scripts.run(`return await (await fetch("${cut}")).text().catch((error) => error.name)`)).content).toBe("TypeError")
  })

  it("leaves nothing to end with the script once a response has no more to give", async () => {
    const [scripts, server] = [await agent(), serve()]
    using aborted = spyOn(AbortController.prototype, "abort")
    const each = (work: string) => `for (let i = 0; i < 40; i++) ${work}`
    await scripts.run(`${each(`await fetch("${server.url("/echo")}", { method: "HEAD" })`)}; ${each(`await (await fetch("${server.url("/echo")}")).text()`)}; await fetch("${server.url("/drip")}")`)
    expect(recorded(scripts)).toHaveLength(81)
    // Only the response with a body that nobody read.
    expect(aborted.mock.calls.filter(([reason]) => reason === "unread")).toHaveLength(1)
  })

  it("has no copy of a response with a body, which the platform would buffer without a bound", async () => {
    const [scripts, server] = [await agent(), serve()]
    expect(returned(await scripts.run(`const r = await fetch("${server.url("/gone")}"); return [await ${caught("r.clone()")}, await r.text()]`))).toEqual([
      ["TypeError", false, "fetch cannot clone a response with a body in Code Mode. Read the body once and keep the value.", null], "nothing here",
    ])
  })

  it("reports a network error as a TypeError with its code, and as the call that stopped the script", async () => {
    const [scripts, server] = [await agent(), serve()]
    // Port 1 of the loopback address takes no connection.
    expect(returned(await scripts.run(`return await ${caught('await fetch("http://127.0.0.1:1/")')}`))).toEqual(["TypeError", false, "The request to http://127.0.0.1:1/ failed: ECONNREFUSED.", "ECONNREFUSED"])
    expect(returned(await scripts.run(`return await ${caught(`await fetch("${server.url("/moved-file")}")`)}`))).toEqual(["TypeError", false, `The request to ${server.url("/moved-file")} failed: UnsupportedRedirectProtocol.`, "UnsupportedRedirectProtocol"])
    expect((await scripts.run(`await (await fetch("${server.url("/none")}")).text(); await fetch("http://127.0.0.1:1/")`)).content).toContain('Failed call: fetch({"url":"http://127.0.0.1:1/","method":"GET"})')
  })

  it("refuses other options, addresses, bodies and methods before it makes a call", async () => {
    const [scripts, server] = [await agent(), serve()]
    const url = JSON.stringify(server.url("/echo"))
    const message = async (args: string) => String(asRecord({ value: returned(await scripts.run(`const [, , message] = await ${caught(`await fetch(${args})`)}; return message`)) })?.value)
    for (const option of ["unix", "proxy", "tls", "verbose"]) expect(await message(`${url}, { ${option}: "x" }`)).toContain(`fetch does not support the "${option}" option`)
    expect(await message(`${url}, "POST"`)).toBe("fetch expects its options as an object.")
    expect(await message(`${url}, { method: 200 }`)).toBe('fetch expects its "method" option to be a string.')
    expect(await message(`${url}, { method: "fetch it" }`)).toBe('fetch does not support the method "fetch it".')
    expect(await message(`${url}, { method: "POST", body: { a: 1 } }`)).toContain("A fetch body must be a string")
    expect(await message(`${url}, { redirect: "never" }`)).toContain("redirect must be one of")
    expect(await message(`${url}, { headers: { a: "SECRET\\nx" } }`)).toBe("Header 'a' has invalid value")
    expect(await message('"file:///etc/hosts"')).toBe("fetch cannot be used for filesystem access.")
    expect(await message('"http://user:word@127.0.0.1/"')).toBe("fetch cannot be used with credentials in the URL.")
    for (const address of ['"/echo"', '"data:text/plain,a"', '"ftp://127.0.0.1/"', "undefined"]) expect(await message(address)).toBe("fetch needs an absolute http or https URL.")
    for (const method of ["GET", "HEAD"]) expect(await message(`${url}, { method: "${method}", body: "text" }`)).toBe(`fetch cannot send a body with the method ${method}.`)
    for (const headers of ["false", "null", '""', "0"]) expect(await message(`${url}, { headers: ${headers} }`)).toBe("Type error")
    expect([scripts.facts("tool.input.completed"), server.hits("/echo")]).toEqual([[], 0])
  })

  it("reads a file for its body only once the rest of the request is checked", async () => {
    const [scripts, server] = [await agent(), serve()]
    writeFileSync(scripts.path("body.txt"), "from a file")
    const url = JSON.stringify(server.url("/echo"))
    const refused = [["'/relative'", "method: 'POST'"], ...["redirect: 'never'", "headers: 0", "method: 'fetch it'", "method: 'GET'", "signal: 1", "signal: AbortSignal.abort()"].map((option) => [url, `method: "POST", ${option}`])]
    for (const [address, options] of refused) {
      expect(returned(await scripts.run(`return await ${caught(`await fetch(${address}, { ${options}, body: Bun.file("body.txt") })`)}`))).not.toBe("none")
    }
    expect([scripts.facts("tool.input.completed"), server.hits("/echo")]).toEqual([[], 0])
  })

  it("counts once toward the limit on nested calls, however many parts it reads", async () => {
    const [scripts, server] = [await agent({ service: { limits: { maxToolCalls: 2 } } }), serve()]
    const read = `(await (await fetch("${server.url("/bytes?size=3000000")}")).bytes()).length`
    expect(returned(await scripts.run(`return [${read}, ${read}]`))).toEqual([3_000_000, 3_000_000])
    expect((await scripts.run(`return [${read}, ${read}, ${read}]`)).content).toContain("tool-call limit of 2")
  })
})

// The cases of opencode packages/core/test/codemode/fetch.test.ts at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e, without
// the ones for opencode:// and for the idempotency rule, which nothing here reads.
describe("the time of a request", () => {
  it("ends by the script's signal while it waits for the headers, also after a redirect", async () => {
    const [scripts, server] = [await agent(), serve()]
    for (const [path, hit] of [["/hold", 1], ["/moved-hold", 2]] as const) {
      const running = scripts.run(`const c = new AbortController(); const p = fetch("${server.url(path)}", { signal: c.signal }); await fetch("${server.url("/none?gated")}"); c.abort(); return await ${caught("await p")}`)
      await server.arrived("/hold", hit)
      server.open("/none", hit)
      expect(returned(await running)).toEqual(["AbortError", true, expect.any(String), 20])
      await server.closed("/hold", hit)
    }
    expect(recorded(scripts).filter(([outcome]) => outcome !== "ok")).toEqual(Array.from({ length: 2 }, () => ["interrupted", expect.stringContaining("No response arrived: the script aborted the request")]))
  })

  it("ends by the script's signal while it reads the body", async () => {
    const [scripts, server] = [await agent(), serve()]
    const result = await scripts.run(`const c = new AbortController(); const r = await fetch("${server.url("/drip")}", { signal: c.signal }); const reader = r.body.getReader(); await reader.read(); const next = reader.read(); c.abort(); return await ${caught("await next")}`)
    expect(returned(result)).toEqual(["AbortError", true, expect.any(String), 20])
    await server.closed("/drip")
    expect(recorded(scripts)).toEqual([["interrupted", expect.stringContaining(`Read 5 bytes, not to the end: the script aborted the request. SHA-256: ${sha256("first")}`)]])
  })

  it("ends by AbortSignal.timeout, and an aborted signal makes no request", async () => {
    const [scripts, server] = [await agent(), serve()]
    {
      // The engine ends the time by this clock, which stands still until the request is at the server.
      using clock = spyOn(Date, "now").mockReturnValue(Date.now())
      const running = scripts.run(`return await ${caught(`await fetch("${server.url("/hold")}", { signal: AbortSignal.timeout(20) })`)}`)
      await server.arrived("/hold")
      clock.mockRestore()
      expect(returned(await running)).toEqual(["TimeoutError", true, expect.any(String), 23])
    }
    await server.closed("/hold")
    expect(returned(await scripts.run(`return await ${caught(`await fetch("${server.url("/hold")}", { signal: AbortSignal.abort() })`)}`))).toEqual(["AbortError", true, expect.any(String), 20])
    expect(server.hits("/hold")).toBe(1)
  })

  it("ends by a default of 30 s only when the script gives no signal", async () => {
    const [scripts, server] = [await agent(), serve()]
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const defaults: AbortController[] = []
    using _own = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms !== 30_000) return timeout(ms)
      const limit = new AbortController()
      defaults.push(limit)
      return limit.signal
    })
    const expire = (): void => defaults.at(-1)?.abort(new DOMException("The operation timed out.", "TimeoutError"))
    const timedOut = ["TimeoutError", true, expect.stringContaining("did not end within 30 s"), 23]
    for (const [init, hit] of [["", 1], [", { signal: null }", 2]] as const) {
      const running = scripts.run(`return await ${caught(`await fetch("${server.url("/hold")}"${init})`)}`)
      await server.arrived("/hold", hit)
      expire()
      expect(returned(await running)).toEqual(timedOut)
    }
    const reading = scripts.run(`return await ${caught(`const r = await fetch("${server.url("/drip")}"); await r.text()`)}`)
    await server.arrived("/drip")
    expire()
    expect(returned(await reading)).toEqual(timedOut)
    await server.closed("/drip")
    // The time ends while the script does something else, and the later read says so.
    const own = "{ signal: new AbortController().signal }"
    const busy = scripts.run(`const r = await fetch("${server.url("/drip")}"); await fetch("${server.url("/none?gated")}", ${own}); return await ${caught("await r.text()")}`)
    await server.arrived("/none")
    expire()
    await server.closed("/drip", 2)
    server.open("/none")
    expect(returned(await busy)).toEqual(timedOut)
    expect(defaults).toHaveLength(4)
  })

  it("rejects a signal that is none", async () => {
    const [scripts, server] = [await agent(), serve()]
    for (const value of ["123", "{}", '"abort"', "true"]) {
      expect(returned(await scripts.run(`return await ${caught(`await fetch("${server.url("/echo")}", { signal: ${value} })`)}`))).toEqual(["TypeError", false, "fetch signal must be an AbortSignal.", null])
    }
    expect(server.hits("/echo")).toBe(0)
  })

  it("ends with an interrupted script, whose result names the request", async () => {
    const [scripts, server] = [await agent(), serve()]
    for (const [path, record] of [["/hold", "No response arrived: the request ended with its script"], ["/drip", "not to the end: the request ended with its script"]] as const) {
      const turn = new AbortController()
      const running = scripts.run(`const response = await fetch("${server.url(path)}", { signal: new AbortController().signal }); console.log("headers in"); return await response.text()`, turn.signal)
      await server.arrived(path)
      if (path === "/drip") while (!scripts.outputs.some((output) => output.includes("headers in"))) await tick()
      turn.abort()
      const { outcome, content } = await running
      expect(outcome).toBe("interrupted")
      expect(content).toContain("Calls still running when the program ended, whose effects may have completed: fetch.")
      await server.closed(path)
      expect(recorded(scripts).at(-1)).toEqual(["interrupted", expect.stringContaining(record)])
    }
  })
})

describe("the bytes of a response", () => {
  it("count in the script's budget until it took them, all together for a body that it reads whole", async () => {
    const [scripts, server] = [await agent({ service: { limits: { maxAggregateResultBytes: 1_000_000 } } }), serve()]
    const large = server.url("/bytes?size=5000000")
    const [name, , message] = asRecordArray(returned(await scripts.run(`return await ${caught(`await (await fetch("${large}")).bytes()`)}`)))
    expect(name).toBe("TypeError")
    expect(message).toContain("1000000-byte limit")
    expect(message).toContain("shell command")
    expect(recorded(scripts)).toEqual([["error", expect.stringContaining("not to the end: the script held too much data")]])
    // Read in chunks, the same body never fills the budget, however large the parts are that the network gives.
    const small = await agent({ service: { limits: { maxAggregateResultBytes: 270_000 } } })
    expect(returned(await small.run(`const sizes = []; for (let i = 0; i < 20; i++) { let size = 0; for await (const chunk of (await fetch("${large}")).body) size += chunk.length; sizes.push(size) } return sizes`))).toEqual(Array.from({ length: 20 }, () => 5_000_000))
    // A whole read gives its room back when it ends.
    expect(returned(await scripts.run(`const sizes = []; for (let i = 0; i < 20; i++) sizes.push((await (await fetch("${server.url("/bytes?size=900000")}")).text()).length); return sizes`))).toEqual(Array.from({ length: 20 }, () => 900_000))
  })

  it("count one part at a time for a script that reads on in chunks after a refused whole read", async () => {
    const [scripts, server] = [await agent({ service: { limits: { maxAggregateResultBytes: 270_000 } } }), serve()]
    const result = await scripts.run(`
      const response = await fetch("${server.url("/bytes?size=5000000")}"), reader = response.body.getReader()
      let size = (await reader.read()).value.length
      const refused = await ${caught("await response.text()")}
      for (let step = await reader.read(); !step.done; step = await reader.read()) size += step.value.length
      return [refused.slice(0, 2), size]`)
    expect(returned(result)).toEqual([["TypeError", false], 5_000_000])
  })
})

function asRecordArray(value: JsonValue): string[] {
  return Array.isArray(value) ? value.map(String) : [String(value)]
}

describe("a script with a request", () => {
  const suspending = async () => {
    const workers = workerLog(() => new InProcessInvocationWorker())
    const scripts = await agent({ service: { openWorker: workers.openWorker, limits: { suspendAfterMs: 1 }, pool: { resetTimeoutMs: 600_000 } } })
    /** What the guest answered, to the request for the script's state, in the wait for the call of `url`. */
    const outcomeOf = async (url: string) => {
      for (;; await tick()) {
        for (const { guestMessages } of workers.opened) {
          const call = guestMessages.findIndex((message) => message.type === "call" && asRecord(message.input)?.["url"] === url)
          const outcome = call < 0 ? undefined : guestMessages.slice(call).find((message) => message.type === "suspended" || message.type === "kept")
          if (outcome) return outcome
        }
      }
    }
    return { scripts, outcomeOf }
  }

  it("is suspended while it waits for the headers, without the header values and the body in its state", async () => {
    const { scripts, outcomeOf } = await suspending()
    const answer = Promise.withResolvers<Response>()
    const got: string[] = []
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
      got.push(String(request.headers.get("authorization")), await request.text())
      return await answer.promise
    } })
    cleanups.push(() => { void server.stop(true) })
    const states: Buffer[] = []
    // The host takes the buffer of a state, so the copy is made as the guest posts it.
    using _posted = spyOn(InProcessInvocationWorker.prototype, "postMessage").mockImplementation(function (this: InProcessInvocationWorker, message, options) {
      if (message.type === "start" && "state" in message.program) states.push(Buffer.from(message.program.state))
      return postMessage.call(this, message, options)
    })
    const running = scripts.run(`
      const send = () => fetch("${server.url.href}", { method: "POST", headers: { authorization: ["HEADER", "SECRET"].join("-") }, body: ["BODY", "MARKER"].join("-"), signal: new AbortController().signal })
      const response = await send()
      return [response.status, response.headers.get("x-a"), await response.text()]`)
    expect((await outcomeOf(server.url.href)).type).toBe("suspended")
    answer.resolve(new Response("later", { status: 201, headers: { "x-a": "b" } }))
    expect(returned(await running)).toEqual([201, "b", "later"])
    expect(got).toEqual(["HEADER-SECRET", "BODY-MARKER"])
    expect(states).toHaveLength(1)
    for (const hidden of ["HEADER-SECRET", "BODY-MARKER"]) expect(states[0]?.includes(hidden)).toBe(false)
  })

  // The first wait of each script ends suspended before its headers arrive, so what the guest answers later is about the
  // next wait.
  const waitsAfter = async (program: (drip: string, hold: string) => string) => {
    const [{ scripts, outcomeOf }, server, turn] = [await suspending(), serve(), new AbortController()]
    const [drip, hold] = [server.url("/drip?gated"), server.url("/hold")]
    const running = scripts.run(program(drip, hold), turn.signal)
    expect((await outcomeOf(drip)).type).toBe("suspended")
    server.open("/drip")
    return { server, outcome: (await outcomeOf(hold)).type, async end() {
      turn.abort()
      expect((await running).outcome).toBe("interrupted")
    } }
  }
  const own = "{ signal: new AbortController().signal }"

  it("keeps its Worker while a body is live", async () => {
    const { outcome, end } = await waitsAfter((drip, hold) => `const response = await fetch("${drip}", ${own}); await fetch("${hold}", ${own}); return response.status`)
    expect(outcome).toBe("kept")
    await end()
  })

  it("gives its Worker back once it dropped the response, whose connection does not wait for the end of the script", async () => {
    const { server, outcome, end } = await waitsAfter((drip, hold) => `const status = (await fetch("${drip}", ${own})).status; await fetch("${hold}", ${own}); return status`)
    expect(outcome).toBe("suspended")
    await server.closed("/drip")
    await end()
  })
})

describe("the fetch of an agent", () => {
  const tried = 'return await fetch("http://127.0.0.1:1/").then(() => "made", (error) => error.message)'

  it("follows the grant of the shell, in the same tool text for every agent of the tree", async () => {
    const granted = async (tools: readonly string[]) => {
      const scripts = await agent({ planned: { granted: callerToolGrant(["code", ...tools]) } })
      expect(scripts.exposure.eligibleTools.has("fetch")).toBe(false)
      return { text: scripts.code.description, content: String((await scripts.run(tried)).content) }
    }
    const [shell, web] = [await granted(["bash"]), await granted(["web", "read"])]
    expect(shell.content).toContain("ECONNREFUSED")
    expect(web.content).toContain("The bash tool is not granted to this agent.")
    expect(shell.text).toBe(web.text)
    expect(shell.text).toContain("`fetch(url, { method, headers, body, redirect, signal })`")
  })

  it("is refused without a usable shell, and leaves the tool text when the tree has none", async () => {
    const unusable = await agent({ kernel: { shell: undefined } })
    expect((await unusable.run(tried)).content).toContain("The bash tool is unavailable to this agent now: no session shell runtime available")
    expect(unusable.code.description).toContain("`fetch(url")
    const alone = await agent({ kernel: { shell: undefined, treeHosted: false } })
    const sealed = await agent({ planned: { exposureGate: () => new Map([["bash", "sealed experiment paths cannot be exposed to a shell"]]) } })
    for (const scripts of [alone, sealed]) {
      expect((await scripts.run(tried)).content).toBe("fetch() is not available to this agent, because the bash tool is not.")
      expect(scripts.code.description).not.toContain("`fetch(url")
    }
  })

  it("passes the module gate as the shell tool", async () => {
    const seen: ToolExecutionGateInput[] = []
    const scripts = await agent({ gate: (input) => {
      seen.push(input)
      return { kind: "veto", reason: "not in this experiment" }
    } })
    expect((await scripts.run(tried)).content).toBe("not in this experiment")
    expect(seen.map(({ tool }) => tool)).toEqual(["bash"])
  })
})

/** Each edit of the copied slices that the header of the copy lists. */
const EDITS: readonly (readonly [upstream: string, copy: string])[] = [
  ["      !(init.body instanceof URLSearchParams) &&\n      !(init.body instanceof Blob)\n", "      !(init.body instanceof URLSearchParams)\n"],
  ['String(input).split("#")[0]\n', 'String(input).split("#")[0] ?? ""\n'],
  ["    // Rules match the URL, so `https://user@evil.com` would slip past a rule for `https://evil.com/*`.\n", "    // The URL is recorded, and a password in it would be too.\n"],
]

it("the copied checks are the pinned upstream lines with only their listed edits", async () => {
  const upstream = await Bun.file(new URL("script/upstream-fetch.txt", import.meta.url)).text()
  expect(sha256(upstream)).toBe("5bc598a8bd797507d10923f93bf6c4171b91d85b29a5005112db520db94db2c8")
  for (const [find] of EDITS) expect(upstream.split(find)).toHaveLength(2)
  const edited = EDITS.reduce((text, [find, replace]) => text.replace(find, () => replace), upstream)
  const copy = await Bun.file(new URL("../../../../../src/orchestration/modules/code-mode/script/fetch-checks.ts", import.meta.url)).text()
  expect(copy).toContain(edited)
})
