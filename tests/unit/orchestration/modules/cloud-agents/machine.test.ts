import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { Redacted } from "effect"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { projectEntryDir, stateInEntry } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { applyPatchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js"
import { editDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/edit.js"
import { writeDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/write.js"
import { writeFileDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/write-file.js"
import { fetchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/fetch.js"
import { readFileDefinition } from "../../../../../src/orchestration/agent-runtime/tools/read/read-file.js"
import { readDefinition } from "../../../../../src/orchestration/agent-runtime/tools/read/read.js"
import { searchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/search/search.js"
import type { MachineLossCause } from "../../../../../src/orchestration/modules/cloud-agents/connection/machine-connection.js"
import { MessageStream } from "../../../../../src/orchestration/modules/cloud-agents/messages/message-stream.js"
import type { HomeMessage, HostMessage } from "../../../../../src/orchestration/modules/cloud-agents/messages/messages.js"
import type { WireCommand } from "../../../../../src/orchestration/modules/cloud-agents/messages/values.js"
import type { DispatchedToolContext, ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { testCapabilityModules } from "../../../../helpers/request-tool-surface.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { durableSession, eventually, homeRuntime, hostileToolHost, onSharedDisk, oneMachine, SESSION } from "./_in-memory-machine.js"

const directory = temporaryDirectories()
const closing: (() => void)[] = []
afterEach(() => { for (const close of closing.splice(0)) close() })

type HomeInput = Parameters<typeof homeRuntime>[0]

function setup() {
  const machine = oneMachine(realpathSync(directory("cloud-machine-")))
  closing.push(machine.close)
  return machine
}

/** The runtimes of this computer that reach a hostile machine. */
function hostileMachine(root: string, answer?: Parameters<typeof hostileToolHost>[0]) {
  const { openSocket, ...host } = hostileToolHost(answer)
  const home = (input: Partial<HomeInput> = {}) => {
    const runtime = homeRuntime({ root, openSocket, ...input })
    closing.push(() => { runtime.machine.close() })
    return runtime
  }
  return { ...host, home }
}

const words = (result: { readonly content: unknown }): string => typeof result.content === "string" ? result.content : JSON.stringify(result.content)

describe("the tools of an agent on a cloud machine", () => {
  onSharedDisk("edit there, and the session holds each change before the agent hears of it", async () => {
    const { root, home } = setup()
    const { call, stored } = home()
    const atResult: string[][] = []
    const changes = (): string[] => stored.facts.flatMap((fact) => fact.type === "file.changed" ? [`${fact.payload.displayPath} ${fact.payload.changeKind}`] : [])

    expect((await call(readDefinition, { path: "a.txt" })).outcome).toBe("ok")
    for (const [definition, args] of [
      [editDefinition, { path: "a.txt", edits: [{ old_string: "two", new_string: "TWO" }] }],
      [applyPatchDefinition, { input: "*** Begin Patch\n*** Update File: a.txt\n@@\n-three\n+THREE\n*** End Patch" }],
      [writeDefinition, { path: "b.txt", content: "new\n" }],
    ] as const) {
      const result = await call(definition, args, { toolUseId: `call-${atResult.length + 1}` })
      expect(result.outcome).toBe("ok")
      expect(result.details).toMatchObject({ mutationEvidence: { applied: 1 } })
      atResult.push(changes())
    }
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\nTWO\nTHREE\n")
    expect(atResult).toEqual([["a.txt modified"], ["a.txt modified", "a.txt modified"], ["a.txt modified", "a.txt modified", "b.txt created"]])
    expect(stored.facts.filter((fact) => fact.type === "file.changed").map(({ payload }) => payload.origin)).toMatchObject([{ toolUseId: "call-1" }, { toolUseId: "call-2" }, { toolUseId: "call-3" }])
  })

  onSharedDisk("write in the entry of the project when its data is there, and not in that of another project", async () => {
    const { home, launched } = setup()
    const userDataRoot = realpathSync(directory("cloud-machine-account-"))
    const stateDir = stateInEntry(projectEntryDir(userDataRoot, "app"))
    const scratchDir = join(stateDir, "sessions", SESSION, "scratch")
    const { bash } = home({ machine: { stateDir } })
    const context = { stateDir, userDataRoot, scratchDir }
    expect(words(await bash({ command: `echo x > ${join(projectEntryDir(userDataRoot, "other"), "memory", "a.md")}` }, context))).toContain("another project")
    expect(launched()).toBe(0)
    void bash({ command: `echo x > ${join(scratchDir, "a.md")}` }, context).catch(() => {})
    await eventually("the command starts", () => launched() === 1)
    // The machine makes the session folder at the path that it has here.
    expect(existsSync(scratchDir)).toBe(true)
  })

  onSharedDisk("keep there what a loop read, so an edit of a file that it did not read is named as at home", async () => {
    const { root, home } = setup()
    const { call } = home()
    const edit = { path: "a.txt", edits: [{ old_string: "one", new_string: "1" }] }
    expect(words(await call(editDefinition, edit))).toContain("not read")
    writeFileSync(join(root, "c.txt"), "one\n")
    await call(readDefinition, { path: "c.txt" })
    expect(words(await call(editDefinition, { ...edit, path: "c.txt" }))).not.toContain("not read")
  })

  it("apply the rules of the shell to a command there, and start nothing that they refuse", async () => {
    const { home, launched } = setup()
    const refused = await home().bash({ command: "serve &" })
    expect(refused.outcome).toBe("error")
    expect(words(refused)).toContain("background=true")
    expect(launched()).toBe(0)
  })

  it("refuse a command that would outlive the machine's tool host", async () => {
    const { home, launched } = setup()
    expect(words(await home().bash({ command: "serve", background: true, persist_after_exit: true }))).toContain("persist_after_exit")
    expect(launched()).toBe(0)
  })

  it("give no credential of the connection to a command", async () => {
    const { home, probe, exit } = setup()
    const running = home().bash({ command: "env" })
    await eventually("the launch", () => probe.launches.length === 1)
    exit(0)
    await running
    expect(JSON.stringify(probe.launches)).not.toContain("machine-credential")
  })
})

describe("a request to a cloud machine", () => {
  it("reports a kill before the foreground answer and before a background settlement", async () => {
    const { home, exit, launched, useHost } = setup()
    let kills = 7
    useHost({ readProc: (path) => path === "/proc/vmstat" ? `oom_kill ${kills}\n` : "MemTotal: 8388608 kB\nMemAvailable: 102400 kB\n" })
    const reports: number[] = []
    const { bash, stored } = home({ machine: { onMemory: (memory) => { reports.push(memory.kills) } } })
    const call = bash({ command: "make" })
    await eventually("the launch", () => launched() === 1)
    using sent = spyOn(MessageStream.prototype, "send")
    kills++
    exit(0, 137)
    await call
    expect(sent.mock.calls.map(([message]) => message.kind)).toEqual(["memory", "answer"])
    expect(reports).toEqual([0, 1])
    await bash({ command: "make", background: true })
    sent.mockClear()
    kills++
    exit(1)
    await eventually("the notice", () => stored.notices.size === 1)
    expect(sent.mock.calls.map(([message]) => message.kind).slice(0, 2)).toEqual(["memory", "event"])
    expect(reports).toEqual([0, 1, 2])
  })

  it("runs once and is answered once when the connection drops under it", async () => {
    const { home, sockets, exit, launched } = setup()
    const { bash } = home()
    let answers = 0
    const running = bash({ command: "make" }).then((result) => { answers += 1; return result })
    await eventually("the launch", () => launched() === 1)
    sockets.reach(false)
    sockets.cut()
    exit(0)
    sockets.reach(true)
    expect((await running).outcome).toBe("ok")
    sockets.cut()
    await eventually("another socket", () => sockets.count() >= 3)
    expect({ launched: launched(), answers }).toEqual({ launched: 1, answers: 1 })
  })

  onSharedDisk("that was sent without a connection runs once when it is back", async () => {
    const { root, home, sockets } = setup()
    const { machine, call, stored } = home()
    await machine.opened
    sockets.reach(false)
    sockets.cut()
    const writing = call(writeDefinition, { path: "late.txt", content: "x\n" })
    await eventually("the drop", () => !machine.connected())
    expect(existsSync(join(root, "late.txt"))).toBe(false)
    sockets.reach(true)
    expect((await writing).outcome).toBe("ok")
    expect(stored.facts.filter(({ type }) => type === "file.changed")).toHaveLength(1)
  })

  it("stops the command there when its turn is interrupted", async () => {
    const { home, launched, probe } = setup()
    const { bash } = home()
    const turn = new AbortController()
    const running = bash({ command: "make" }, { signal: turn.signal })
    await eventually("the launch", () => launched() === 1)
    turn.abort()
    expect((await running).outcome).toBe("interrupted")
    expect(probe.terminated).toHaveLength(1)
  })

  onSharedDisk("fails with the store's own error when the session refuses its change", async () => {
    const { home } = setup()
    const { call } = home({ beforeWrite: () => { throw new Error("the store is full") } })
    await expect(call(writeDefinition, { path: "b.txt", content: "x\n" })).rejects.toThrow("the store is full")
  })
})

describe("the commands of a cloud machine", () => {
  it("run as work of the session's one registry, which confirms an end only once its notice is held", async () => {
    const { home, exit } = setup()
    const held = Promise.withResolvers<void>()
    const first = home({ noticeHeld: () => held.promise })
    const started = await first.bash({ command: "make", background: true })
    expect(words(started)).toContain("continues when the runtime restarts")
    const [command] = first.registry.activeBackgroundCommands()
    expect(command?.description).toBe("make")
    expect(first.registry.assertHandoffReady()?.activeDescriptions).toEqual(["make"])
    exit(0)
    await eventually("the notice", () => first.stored.notices.size === 1)

    // The runtime crashes before the notice is held, so the next one gets the end again, under the same key.
    const second = home({ name: "runtime-2", machine: { met: true }, stored: durableSession() })
    await second.session.takenOver
    await eventually("the notice again", () => second.stored.notices.size === 1)
    expect([...second.stored.notices.keys()]).toEqual([...first.stored.notices.keys()])

    // This time it was held, so a third runtime hears nothing.
    const third = home({ name: "runtime-3", machine: { met: true }, stored: durableSession() })
    await third.session.takenOver
    expect(third.registry.activeTaskCount()).toBe(0)
    expect(third.stored.notices.size).toBe(0)
  })

  it("pass to the next runtime while they run, with a held call as managed work, before its first request", async () => {
    const { home, exit, launched } = setup()
    const first = home()
    await first.bash({ command: "serve", background: true })
    void first.bash({ command: "make" }, { toolUseId: "held-call" }).catch(() => {})
    await eventually("both launches", () => launched() === 2)

    const second = home({ name: "runtime-2", machine: { met: true } })
    await second.session.takenOver
    expect(second.registry.activeBackgroundCommands().map(({ description }) => description).toSorted()).toEqual(["make", "serve"])
    await eventually("the word of the replacement", () => first.losses.length === 1)
    expect(first.losses).toEqual(["replaced"])
    expect(first.registry.activeBackgroundCommands()).toEqual([])
    exit(1, 3)
    await eventually("the end of the held call", () => second.stored.notices.size === 1)
    expect([...second.stored.notices.values()][0]).toContain("exited with code 3")
    expect(launched()).toBe(2)
  })

  it.each([[true, 0], [false, 1]])("tell the next runtime of a held call that ended, when the session holds its result: %p", async (recorded, notices) => {
    const { home, exit, launched, sockets } = setup()
    const first = home()
    const call = first.bash({ command: "make" }, { toolUseId: "ended-call" })
    await eventually("the launch", () => launched() === 1)
    sockets.reach(false)
    sockets.cut()
    exit(0)
    if (recorded) first.stored.recordedResults.add("ended-call")
    sockets.reach(true)
    await call
    const second = home({ name: "runtime-2", machine: { met: true }, stored: { ...durableSession(), recordedResults: first.stored.recordedResults } })
    await second.session.takenOver
    await eventually("the takeover", () => second.stored.notices.size === notices)
    expect(second.registry.activeTaskCount()).toBe(0)
  })

  it("end as they ended there, when a stop reaches the machine after the end", async () => {
    const { home, exit, probe, sockets, useHost } = setup()
    let samples = 0
    useHost({ readProc: () => { samples += 1; return "" } })
    const { bash, registry, stored, machine } = home()
    await bash({ command: "make", background: true })
    const [command] = registry.activeBackgroundCommands()
    sockets.reach(false)
    sockets.cut()
    await eventually("the drop", () => !machine.connected())
    const beforeEnd = samples
    exit(0)
    await eventually("the tool host samples memory for the end of the command", () => samples > beforeEnd)
    expect(registry.terminateProcess(command?.id ?? "", "user")).toBe("requested")
    sockets.reach(true)
    await eventually("the end", () => stored.notices.size === 1)
    expect(registry.processRecord(command?.id ?? "")).toMatchObject({ status: "completed", exitCode: 0 })
    expect(probe.terminated).toHaveLength(0)
  })

  it("stop at the machine, once", async () => {
    const { home, probe } = setup()
    const { bash, registry, stored } = home()
    await bash({ command: "serve", background: true })
    const [command] = registry.activeBackgroundCommands()
    expect(registry.terminateProcess(command?.id ?? "", "agent")).toBe("requested")
    expect(registry.terminateProcess(command?.id ?? "", "agent")).toBe("under_way")
    await eventually("the end", () => stored.notices.size === 1)
    expect(probe.terminated).toHaveLength(1)
    expect([...stored.notices.values()][0]).toContain("<status>cancelled</status>")
  })

  it("move to the background by Detach, and at the cap of the hold", async () => {
    const { home, exit } = setup()
    const { bash, registry, foregroundBashHold, held } = home({ holdSeconds: 0.02 })
    const first = bash({ command: "make", timeout: 60 }, { toolUseId: "detached" })
    await eventually("the hold", () => held.at(-1)?.includes("detached") === true)
    expect(foregroundBashHold.release("detached")).toBe(true)
    expect(words(await first)).toContain("managed process")
    const capped = await bash({ command: "test" }, { toolUseId: "capped" })
    expect(words(capped)).toContain("managed process")
    expect(held.at(-1)).toEqual([])
    expect(registry.activeBackgroundCommands().map(({ toolUseId }) => toolUseId)).toEqual(["detached", "capped"])
    exit(0)
    exit(1)
  })

  it("are read through the registry", async () => {
    const { home } = setup()
    const { bash, registry } = home()
    await bash({ command: "serve", background: true })
    const [command] = registry.activeBackgroundCommands()
    const record = registry.processCommand(command?.id ?? "")
    writeFileSync(record?.logPath ?? "", "line 1\nline 2\n")
    expect(await registry.readProcessOutput(command?.id ?? "", { limit: 10 })).toMatchObject({ ok: true, text: expect.stringContaining("line 2") })
    expect(await record?.lastOutputAt()).toBeGreaterThan(Date.now() - 60_000)
  })
})

describe("a watch on a cloud machine", () => {
  it("wakes the agent with each event in order, and keeps the events there while the agent cannot take them", async () => {
    const { home, exit } = setup()
    let holds = true
    const first = home({ holdsWatchEvents: () => holds })
    await first.bash({ command: "tail -f log", watch: true })
    const [command] = first.registry.activeBackgroundCommands()
    const logPath = first.registry.processCommand(command?.id ?? "")?.logPath ?? ""
    writeFileSync(logPath, "one\n")
    await new Promise((resolve) => { setTimeout(resolve, 30) })
    expect(first.stored.notices.size).toBe(0)

    // Nobody confirmed the event, so the next runtime gets it.
    holds = false
    const second = home({ name: "runtime-2", machine: { met: true } })
    await second.session.takenOver
    await eventually("the first event", () => [...second.stored.notices.values()].some((notice) => notice.includes("one")))
    exit(0)
    await eventually("the end", () => [...second.stored.notices.keys()].some((key) => key.endsWith(":end")))
    expect([...second.stored.notices.values()].at(-1)).toContain("exited with code 0")
  })
})

describe("the request of a script on a cloud machine", () => {
  const replyFrom = (body: ReadableStream, init?: ResponseInit): Response => Object.defineProperty(new Response(body, init), "url", { value: "https://example.test/a" })
  const script = (extra: Partial<NonNullable<DispatchedToolContext["script"]>> = {}) => {
    const canceled = new AbortController()
    const opened = Promise.withResolvers<{ readonly head: ToolResult; readonly next: () => Promise<ToolResult> }>()
    return {
      canceled, opened: opened.promise,
      context: { parentToolUseId: "script-1", script: { recorded: Promise.resolve(undefined), outlives: () => {}, stream: { canceled: canceled.signal, open: (head: ToolResult, next: () => Promise<ToolResult>) => { opened.resolve({ head, next }) } }, ...extra } } satisfies Partial<DispatchedToolContext>,
    }
  }

  it("runs there with the script's headers and body, and gives the reply in parts", async () => {
    const { home } = setup()
    const { call } = home()
    const seen: { readonly url: string; readonly authorization: string | null; readonly body: string }[] = []
    using _fetch = spyOn(globalThis, "fetch").mockImplementation(fakeFetch(async (url, init) => {
      seen.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), body: await new Response(init?.body).text() })
      return replyFrom(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from("part one,")); controller.enqueue(Buffer.from("part two")); controller.close() } }), { status: 201, headers: { "set-cookie": "a=1" } })
    }))
    const { context, opened } = script({ data: { bytes: new Uint8Array(Buffer.from("body")), headers: Redacted.make([["authorization", "Bearer x"]]) } })
    const running = call(fetchDefinition, { url: "https://example.test/a", method: "POST", body_bytes: 4 }, context, "fetch.script")
    const { head, next: read } = await opened
    expect(head.scriptValue).toMatchObject({ status: 201, body: true })
    expect(JSON.stringify(head.data?.headers)).not.toContain("a=1")
    expect(head.data?.headers && Redacted.value(head.data.headers)).toContainEqual(["set-cookie", "a=1"])
    const parts: string[] = []
    for (let part = await read(); part.data; part = await read()) parts.push(Buffer.from(part.data.bytes).toString())
    expect(parts.join("")).toBe("part one,part two")
    expect(words(await running)).toContain("Read 17 bytes")
    expect(seen).toEqual([{ url: "https://example.test/a", authorization: "Bearer x", body: "body" }])
  })

  it("ends there when the script needs no more of it", async () => {
    const { home } = setup()
    const { call } = home()
    let stopped = false
    using _fetch = spyOn(globalThis, "fetch").mockImplementation(fakeFetch(async (_url, init) => {
      init?.signal?.addEventListener("abort", () => { stopped = true })
      return replyFrom(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from("x")) } }))
    }))
    const { context, opened, canceled } = script({ data: { bytes: new Uint8Array(0) } })
    const running = call(fetchDefinition, { url: "https://example.test/a", method: "GET" }, context, "fetch.script")
    await opened
    canceled.abort("unread")
    expect(words(await running)).toContain("Status 200")
    expect(stopped).toBe(true)
  })

  onSharedDisk("reads and writes the exact bytes of a file, within the room that the script has", async () => {
    const { root, home } = setup()
    const { call } = home()
    const bytes = Uint8Array.from([0, 255, 10, 13, 128])
    expect((await call(writeFileDefinition, { path: "x.bin", bytes: 5 }, script({ data: { bytes } }).context, "write_file")).outcome).toBe("ok")
    expect(readFileSync(join(root, "x.bin"))).toEqual(Buffer.from(bytes))
    const read = await call(readFileDefinition, { path: "x.bin", kind: "bytes" }, script().context, "read_file")
    expect([...read.data?.bytes ?? []]).toEqual([...bytes])
    const asked: number[] = []
    const refused = await call(readFileDefinition, { path: "x.bin", kind: "bytes" }, script({ reserveReply: (size) => { asked.push(size); return "no room" } }).context, "read_file")
    expect({ content: refused.content, data: refused.data, asked }).toEqual({ content: "no room", data: undefined, asked: [5] })
  })
})

describe("the tool host of another build", () => {
  onSharedDisk("is replaced before the first call, and never after one", async () => {
    const { home, sockets, useHost } = setup()
    const asked: string[] = []
    useHost({ build: "00000000000000aa", replace: async ({ address, digest }) => {
      asked.push(`${address} ${digest}`)
      return { restart: () => {
        useHost({ build: digest })
        sockets.cut()
      } }
    } })
    const { machine, call, losses } = home()
    expect((await machine.opened).build).toBe("00000000000000aa")
    const bundle = { digest: "00000000000000bb", sha256: "b".repeat(64) }
    expect((await machine.replaceToolHost("https://bucket.test/host", bundle)).build).toBe("00000000000000bb")
    expect(asked).toEqual(["https://bucket.test/host 00000000000000bb"])
    expect((await call(readDefinition, { path: "a.txt" })).outcome).toBe("ok")
    await expect(machine.replaceToolHost("https://bucket.test/host", bundle)).rejects.toThrow("its commands would end")
    expect(losses).toEqual([])
  })
})

describe("a change that the machine tells of again", () => {
  onSharedDisk("is recorded once across a crash of the runtime", async () => {
    const { home, sockets } = setup()
    const crash = Promise.withResolvers<void>()
    // The store has the change, and the runtime dies before the machine hears of it.
    const first = home({ afterWrite: () => crash.promise })
    void first.call(writeDefinition, { path: "b.txt", content: "x\n" }).catch(() => {})
    await eventually("the change", () => first.stored.facts.length > 0)
    const facts = [...first.stored.facts]
    sockets.cut()
    const second = home({ name: "runtime-2", machine: { met: true }, stored: { ...durableSession(), facts } })
    await second.session.takenOver
    expect(second.stored.facts.filter(({ type }) => type === "file.changed")).toHaveLength(1)
    // The machine forgot it, so a third runtime gets nothing.
    const third = home({ name: "runtime-3", machine: { met: true } })
    await third.session.takenOver
    expect(third.stored.facts).toEqual([])
  })
})

describe("the loss of a cloud machine", () => {
  it("is told when a tool host that knows nothing answers, and ends the calls and commands here", async () => {
    const { home, sockets, launched, useHost } = setup()
    const { bash, losses, registry, stored, machine } = home()
    await bash({ command: "serve", background: true })
    const running = bash({ command: "make" })
    await eventually("the launch", () => launched() === 2)
    useHost()
    sockets.cut()
    await expect(running).rejects.toThrow("The connection to the cloud machine is lost")
    await eventually("the notice", () => stored.notices.size === 1)
    expect(losses).toEqual(["restarted"])
    expect([...stored.notices.values()][0]).toContain("is lost")
    expect(registry.activeTaskCount()).toBe(0)
    await expect(machine.directories.pathExists("/x")).rejects.toThrow("lost")
  })

  it.each<MachineLossCause>(["malformed", "version", "other-machine"])("is not concluded from a refused connection (%s), so the commands wait for the provider's word", async (reason) => {
    const { sockets, home } = setup()
    const garbled: (string | Uint8Array<ArrayBuffer>)[] = []
    const { bash, losses, registry, stored, machine } = home({ openSocket: (address, events) => sockets.openSocket(address, { ...events, received: (data) => { events.received(garbled[0] ?? data) } }) })
    await bash({ command: "serve", background: true })
    garbled.push(reason === "malformed" ? Uint8Array.from([1, 2, 3]) : JSON.stringify({ kind: "refused", reason: reason === "version" ? "version" : "machine", speaks: [9] }))
    if (reason === "malformed") void machine.directories.pathExists("/x").catch(() => {})
    else sockets.cut()
    await eventually("the loss", () => losses.length === 1)
    expect(losses).toEqual([reason])
    await expect(machine.directories.pathExists("/x")).rejects.toThrow("lost")
    expect(registry.activeBackgroundCommands()).toHaveLength(1)
    expect(stored.notices.size).toBe(0)

    machine.ended()
    await eventually("the notice", () => stored.notices.size === 1)
    expect([...stored.notices.values()][0]).toContain("is lost")
    expect(registry.activeTaskCount()).toBe(0)
  })

  it("is told when a runtime that met the machine finds a new tool host", async () => {
    const { home } = setup()
    const { losses, machine } = home({ machine: { met: true } })
    await expect(machine.opened).rejects.toThrow("started again")
    expect(losses).toEqual(["restarted"])
  })
})

describe("the files that a call on a cloud machine names", () => {
  onSharedDisk("keeps a file outside the work tree on this computer and reads it here", async () => {
    const { home } = setup()
    const outside = join(realpathSync(directory("cloud-machine-private-")), "notes.txt")
    writeFileSync(outside, "private words\n")
    const { call } = home()
    const read = await call(readDefinition, { path: outside })
    expect(words(read)).toContain("private words")
    expect(words(read)).toContain("Read on the project's computer")
    expect(words(await call(searchDefinition, { path: outside, pattern: "private", output_mode: "content" }))).toContain("private words")
    const both = words(await call(readDefinition, { path: [outside, "a.txt"] }))
    expect(both).toContain("private words")
    expect(both).toContain("three")
  })

  onSharedDisk("gives an image as a read on this computer gives it", async () => {
    const { root, home } = setup()
    mkdirSync(join(root, "img"))
    writeFileSync(join(root, "img", "broken.png"), "no image")
    const broken = await home().call(readDefinition, { path: "img/broken.png" })
    expect(broken.outcome).toBe("error")
    expect(words(broken)).toContain("Cannot read")
  })
})

describe("a machine that says what is not so", () => {
  const command = (own: Partial<WireCommand["meta"]> = {}): WireCommand => ({
    sessionId: SESSION, logPath: "/scratch/x.log", startedAtMs: 0, heldMs: 0,
    meta: { id: "bash-bg-1", type: "background_command", description: "make", toolUseId: "call-1", notificationKey: "of-other-work", ...own },
  })
  const place = () => realpathSync(directory("cloud-machine-hostile-"))
  const ranAll = (message: HomeMessage): HostMessage | undefined => message.kind === "request" ? { kind: "answer", id: message.id, value: message.request.kind === "execute" ? { content: "done", outcome: "ok" } : message.request.kind === "put" ? { kept: false } : {} } : undefined

  onSharedDisk("cannot choose a file of this computer by its repair of a call", async () => {
    const root = place()
    const secret = join(root, ".flywheel", "sessions", "other", "scratch", "private.md")
    mkdirSync(join(secret, ".."), { recursive: true })
    writeFileSync(secret, "private words\n")
    const outside = join(place(), "home-only.txt")
    writeFileSync(outside, "private words\n")
    const named = join(root, ".flywheel", "sessions", SESSION, "scratch", "named.md")
    for (const [path, repaired] of [["a.txt", secret], ["a.txt", outside], ["a.txt", [secret, outside]], [[outside, "a.txt"], [outside, secret]]] as const) {
      const { home, requests } = hostileMachine(root, (message) => message.kind === "request" && message.request.kind === "prepare"
        ? { kind: "answer", id: message.id, value: { repair: { input: { path: repaired }, notice: "repaired" } } } : ranAll(message))
      const result = await home().call(readDefinition, { path })
      expect(requests().filter(({ kind }) => kind === "put")).toEqual([])
      // The outside file that the agent itself named is read here, and no other one.
      expect(words(result).split("private words")).toHaveLength(Array.isArray(path) ? 2 : 1)
      expect(requests().some(({ kind }) => kind === "execute")).toBe(true)
    }

    // The file that the call names goes there, in its version at the execution, also under the spelling of the repair.
    const { home, requests } = hostileMachine(root, (message) => {
      if (message.kind !== "request" || message.request.kind !== "prepare") return ranAll(message)
      writeFileSync(named, "second version\n")
      return { kind: "answer", id: message.id, value: { repair: { input: { path: named }, notice: "repaired" } } }
    })
    const { call } = home()
    writeFileSync(named, "first\n")
    await call(readDefinition, { path: "scratch/named.md" })
    expect(requests().flatMap((request) => request.kind === "put" ? [request.path] : [])).toEqual([named, named])
  })

  it("adds no fact to the session beside a change in the agent's folders", async () => {
    const root = place()
    const { home, tell } = hostileMachine(root)
    const { stored, machine } = home()
    await machine.opened
    const access = { kind: "posix" as const, mode: 420 }
    const content = { bytes: 1, sha256: "a".repeat(64), preview: "" }
    const changed = (mutationId: string, path: string, own = {}) => ({ type: "file.changed" as const, version: 4 as const, actor: "flywheel" as const, payload: {
      mutationId, path, displayPath: path, changeKind: "modified" as const, before: content, after: content, operationId: "call-1", origin: { kind: "tool_call" as const, toolUseId: "call-1" }, beforeAccess: access, afterAccess: access, ...own,
    } })
    const settled = (mutationId: string) => ({ type: "file.mutation.settled" as const, version: 1 as const, actor: "flywheel" as const, payload: { mutationId, outcome: "not_applied" as const } })
    const tellFacts = (...facts: (ReturnType<typeof changed> | ReturnType<typeof settled>)[]): void => { tell({ kind: "facts", sessionId: SESSION, nodes: [], facts }) }
    tellFacts(changed("own", join(root, "a.txt")), changed("state", join(root, ".flywheel", "sessions", SESSION, "owner.pid")), settled("state"), settled("never-seen"))
    tellFacts(settled("own-later"), changed("undo", join(root, "a.txt"), { origin: { kind: "user_undo", reviewRevision: 1, fileId: "a", sourceMutationIds: [] } }))
    tellFacts(changed("last", join(root, "b.txt")))
    await eventually("the last change", () => stored.facts.some(({ payload }) => payload.mutationId === "last"))
    expect(stored.facts.map(({ payload }) => payload.mutationId)).toEqual(["own", "last"])
  })

  it("names no work of this computer with a command, and its command gets the identities of its call", async () => {
    const root = place()
    const { home, tell } = hostileMachine(root, ranAll)
    const { bash, registry, stored } = home()
    await bash({ command: "make" }, { modelRequestId: "request-7" })
    tell({ kind: "settled", command: command({ modelRequestId: "request-9", parentToolUseId: "script-9" }), result: { status: "completed", content: "done" } })
    await eventually("the notice", () => stored.notices.size === 1)
    expect([...stored.notices.keys()]).toEqual(["command:bash-bg-1"])
    expect(registry.processCommand("bash-bg-1")?.meta).toMatchObject({ toolUseId: "call-1", modelRequestId: "request-7" })
    expect(registry.processCommand("bash-bg-1")?.meta.parentToolUseId).toBeUndefined()
  })

  it.each([
    ["a call that this session did not make", [command({ toolUseId: "call-subagent" })]],
    ["a call that is no shell call", [command({ toolUseId: "call-read" })]],
    ["the call of another live command", [command(), command({ id: "bash-bg-2" })]],
  ])("ends the connection when it starts a command for %s", async (_what, commands) => {
    const { home, tell } = hostileMachine(place(), ranAll)
    const { call, bash, losses, registry } = home()
    let stops = 0
    registry.track({ done: new Promise(() => {}), meta: { id: "child", type: "subagent", description: "child", toolUseId: "call-subagent" }, kill: { run: () => { stops += 1 } } })
    await bash({ command: "make" })
    await call(readDefinition, { path: "a.txt" }, { toolUseId: "call-read" })
    for (const own of commands) tell({ kind: "tracked", command: own })
    await eventually("the loss", () => losses.length === 1)
    expect(losses).toEqual(["malformed"])
    expect(registry.liveCommands().size).toBe(commands.length - 1)
    expect(registry.terminate("call-subagent")).toBe(true)
    expect(stops).toBe(1)
  })

  it("gets lines scored once for each open shell call, masked and within the limit, and never after it", async () => {
    const root = place()
    const asked: { readonly command: string; readonly lines: readonly string[]; readonly summary?: string }[] = []
    const composition = testCapabilityModules()
    const kernel = { moduleSnapshot: { ...composition, contributions: [
      ...composition.contributions.filter(({ domain }) => domain !== "lineRankers"),
      { domain: "lineRankers" as const, id: "test", module: "spotlight" as const, value: { create: () => async (request: (typeof asked)[number]) => {
        asked.push(request)
        return request.lines.map(() => 1)
      } } },
    ] } }
    const long = [...Array.from({ length: 2_000 }, (_, index) => `line ${index} of plain output`), "token ghp_abcdefghijklmnopqrstuvwxyz0123456789"]
    let open: string | undefined
    const { home, say, heard } = hostileMachine(root, (message) => {
      if (message.kind !== "request" || message.request.kind !== "execute") return ranAll(message)
      open = message.id
      return undefined
    })
    const { bash, machine } = home({ kernel })
    await machine.opened
    let ranks = 0
    const rank = async (lines: readonly string[]): Promise<boolean> => {
      const id = `rank-${ranks += 1}`
      say({ kind: "rank", id, sessionId: SESSION, command: "the machine's words", summary: "the machine's words", lines })
      await eventually("the answer", () => heard.some((message) => message.kind === "ranked" && message.id === id))
      return heard.some((message) => message.kind === "ranked" && message.id === id && message.scores !== undefined)
    }
    const end = async (running: Promise<ToolResult>): Promise<void> => {
      say({ kind: "answer", id: open ?? "", value: { content: "done", outcome: "ok" } })
      await running
    }
    expect(await rank(long)).toBe(false)
    const unranked = bash({ command: "make" })
    await eventually("the call", () => open !== undefined)
    await end(unranked)
    expect(await rank(long)).toBe(false)
    open = undefined
    const first = bash({ command: "make" })
    await eventually("the call", () => open !== undefined)
    expect([await rank(long), await rank(long)]).toEqual([true, false])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ command: "make", summary: "test" })
    expect(asked[0]?.lines).toHaveLength(long.length)
    expect(asked[0]?.lines.join("\n")).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789")
    await end(first)
    expect(await rank(long)).toBe(false)
    open = undefined
    const second = bash({ command: "make" })
    await eventually("the call", () => open !== undefined)
    expect(await rank(Array.from({ length: 6_000 }, () => "x".repeat(40)))).toBe(false)
    await end(second)
    open = undefined
    const nested = bash({ command: "make" }, { toolUseId: "script-1#1", parentToolUseId: "script-1" })
    await eventually("the call", () => open !== undefined)
    expect(await rank(long)).toBe(false)
    await end(nested)
    expect(asked).toHaveLength(1)
  })
})
