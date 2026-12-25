import { describe, expect, it, spyOn } from "bun:test"
import { join } from "node:path"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { planSessionContent } from "../../../../../src/infra/substrate/session-content.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { toolResultMessages } from "../../../../../src/orchestration/agent-runtime/loop/turn/agent-state.js"
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { CodeModeServiceOptions } from "../../../../../src/orchestration/modules/code-mode/service.js"
import { forkConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-fork.js"
import { ConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree.js"
import { ConversationTreeStorage } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-storage.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { codeModeServices, codeToolOver, InProcessInvocationWorker, workerLog } from "../../../../helpers/code-mode-worker.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { capabilityAccessHolding } from "../../agent-runtime/tools/_fixtures.js"
import { turnDispatchHarnesses } from "../../agent-runtime/_turn-dispatch.js"
import { sharedTool } from "./_code-tool-fixtures.js"

const temporary = temporaryDirectories()
const { harness, makeContext } = turnDispatchHarnesses()
const codeModeService = codeModeServices()

/** A store of chats whose scripts run through the real dispatcher and guest, and whose results fold through the real
 *  conversation. */
function chats(options: CodeModeServiceOptions = {}, holdMs = 60_000, called: readonly RuntimeTool[] = []) {
  const store = createSqliteEventStore(join(temporary("code-variables-"), "events.sqlite"))
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const code = codeToolOver(new Map(called.map((tool) => [tool.name, tool])), codeModeService(options), undefined, holdMs)
  const tools = new Map([code, ...called].map((tool) => [tool.name, tool]))
  const cleanup = new DisposableStack()
  cleanup.defer(() => store.close())
  let calls = 0

  const open = async (id: string, how: "create" | "open" = "create") => {
    const storage = await ConversationTreeStorage[how]({ sessionId: id, conversationId: id, store: reader, writer })
    cleanup.defer(() => storage.dispose())
    const facts = createSessionFactWriter({ sessionId: id, writer })
    cleanup.defer(() => facts.dispose())
    const notices: string[] = []
    const backgroundTasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text) } })
    const tree = new ConversationTree(storage)
    const commit = async (messages: Parameters<ConversationTree["appendMessages"]>[0]) => {
      const outcome = await tree.appendMessages(messages)
      if (outcome.kind !== "committed") throw outcome.cause
    }
    return {
      storage,
      /** Runs the scripts of one request and commits their results. */
      async request(...scripts: string[]) {
        const uses = scripts.map((input) => ({ id: `call-${++calls}`, name: code.name, input: { input } }))
        const turn = harness({ tools, toolContext: { ...makeContext(), sessionId: id, sessionEventWriter: facts, backgroundTasks, capabilityAccess: capabilityAccessHolding(["background-commands"]) }, committedTree: () => storage.getState() })
        for (const use of uses) turn.onToolUse({ ...use, modelRequestId: "request" })
        const { toolResults } = await turn.settle(uses)
        await commit([{ kind: "assistant", content: uses.map((use) => ({ type: "tool_use" as const, ...use })) }, ...toolResultMessages(toolResults)])
        return toolResults.map(({ outcome, content }) => `${outcome}: ${content.map((part) => part.type === "text" ? part.text : "").join("")}`)
      },
      /** The notices of the scripts that ended in the background, once none runs. */
      async ended() {
        while (backgroundTasks.activeTaskCount() > 0) await Bun.sleep(1)
        return notices
      },
      async values() {
        const state = await storage.getState()
        return new Map(await state.toolState.snapshot(state.leafId, code.name))
      },
      /** Commits a result whose private change sets `key`, as another build would have. */
      async replace(key: string, value: string) {
        const { reference, nodes } = planSessionContent(JSON.stringify([[key, value]]))
        store.stageSessionContentNodes(id, nodes)
        const use = `call-${++calls}`
        await commit([
          { kind: "assistant", content: [{ type: "tool_use", id: use, name: code.name, input: {} }] },
          { kind: "toolResult", toolUseId: use, content: [{ type: "text", text: "ok" }], toolState: { type: "tool_state_reference", owner: code.name, content: reference } },
        ])
      },
      async fork(destination: string) {
        await forkConversationTree({ source: await storage.captureCommittedActiveBranch(), sourceSessionId: id, destinationConversationId: destination, destinationSessionId: destination, store: reader, writer })
        return await open(destination, "open")
      },
    }
  }
  return { open, store, [Symbol.dispose]: () => cleanup.dispose() }
}

describe("script variables of a chat", () => {
  it("keep functions, classes and values for later scripts, also after a throw, a parse error and a fresh open", async () => {
    using store = chats()
    const chat = await store.open("a")
    expect(await chat.request("const rows = [1, 2, 3]; let total = 0; function add(n) { total += n; return total } class Box { constructor(v) { this.v = v } }")).toEqual(["ok: null"])
    expect(await chat.request("add(rows.length); const box = new Box(rows); store('saved', 1); throw new Error('late')")).toEqual([expect.stringContaining("Error: late")])
    expect(await chat.request("const total = ;")).toEqual([expect.stringContaining("SyntaxError")])
    // A later script can declare a name again.
    expect(await chat.request("const rows = 'new'; return [rows, total, box.v, box instanceof Box, load('saved')]")).toEqual([`ok: ${JSON.stringify(["new", 3, [1, 2, 3], true, 1], null, 2)}`])
    const reopened = await store.open("a", "open")
    expect(await reopened.request("return [rows, add(1)]")).toEqual([`ok: ${JSON.stringify(["new", 4], null, 2)}`])
  })

  it("give the name inputs to the input blocks of one script, also after its value was dropped", async () => {
    using store = chats()
    const chat = await store.open("a")
    const block = "// @input: note <<'END'\nnew\nEND\nreturn inputs.note"
    await chat.request("let inputs = 'old'")
    expect(await chat.request(block)).toEqual(["ok: new"])
    expect(await chat.request("return inputs")).toEqual(["ok: old"])
    expect(await chat.request("inputs = ['ghp_', 'a'.repeat(36)].join('')")).toEqual([expect.stringContaining("Variables not saved for later scripts: inputs")])
    expect(await chat.request("return inputs")).toEqual([expect.stringContaining("it uses 'inputs', which was not saved")])
    expect(await chat.request(block)).toEqual(["ok: new"])
  })

  it("follow the branch through a fork and a rewind", async () => {
    using store = chats()
    const source = await store.open("source")
    await source.request("let n = 1; store('n', 1)")
    const before = await source.storage.getLeafId()
    await source.request("n = 2; store('n', 2)")
    const fork = await source.fork("fork")
    await fork.request("n = 10")
    expect(await fork.request("return n + load('n')")).toEqual(["ok: 12"])
    expect(await source.request("return n + load('n')")).toEqual(["ok: 4"])
    await source.storage.setLeafId(before)
    expect(await source.request("return n + load('n')")).toEqual(["ok: 2"])
    const other = await store.open("other")
    expect(await other.request("return typeof n")).toEqual(["ok: undefined"])
  })

  it("run the scripts of one request in call order, each after the one before, and keep a value that a later one restores", async () => {
    using store = chats()
    const chat = await store.open("a")
    await chat.request("let n = 1; store('n', 1)")
    expect(await chat.request(
      "for (let i = 0; i < 20_000; i++) {} n = 2; store('n', 2); store('extra', 1); return n",
      "const seen = [n, load('n')]; n = 1; store('n', 1); store('extra', undefined); return seen",
      "throw new Error(String(n + load('n')))",
      "return [n, load('n'), typeof load('extra')]",
    )).toEqual(["ok: 2", `ok: ${JSON.stringify([2, 2], null, 2)}`, expect.stringContaining("Error: 2"), `ok: ${JSON.stringify([1, 1, "undefined"], null, 2)}`])
    expect(await chat.request("return [n, load('n'), typeof load('extra')]")).toEqual([`ok: ${JSON.stringify([1, 1, "undefined"], null, 2)}`])
  })

  it("are saved by a script that was suspended between its changes, before the next script of its request starts", async () => {
    const workers = workerLog(() => new InProcessInvocationWorker())
    const wait = sharedTool("wait", async () => {
      const suspensions = (): number => workers.opened[0]?.guestMessages.filter(({ type }) => type === "suspended").length ?? 0
      for (const before = suspensions(); suspensions() === before;) await new Promise((resolve) => setImmediate(resolve))
      return { outcome: "ok", content: "waited" }
    })
    using store = chats({ openWorker: workers.openWorker, limits: { suspendAfterMs: 5 } }, 60_000, [wait])
    const chat = await store.open("a")
    await chat.request("let n = 1; const add = (by) => { n += by; return n }; let replaced = 'old'; store('n', 1)")
    expect(await chat.request(
      "add(1); store('n', 2); globalThis.early = 1; const replaced = await tools.wait({}); globalThis.late = early + 1; class Made { v = n } const made = new Made(); return add(10)",
      "return [n, add(1), replaced, made.v, made instanceof Made, load('n'), early, late]",
    )).toEqual(["ok: 12", `ok: ${JSON.stringify([12, 13, "waited", 2, true, 2, 1, 2], null, 2)}`])
    expect(workers.opened).toHaveLength(1)
    expect(await chat.request("return [n, replaced]")).toEqual([`ok: ${JSON.stringify([13, "waited"], null, 2)}`])
    // A throw saves the changes from both sides of the move too.
    expect(await chat.request(
      "n = 20; store('n', 20); store('early', 1); await tools.wait({}); n += 1; store('n', load('n') + 1); store('late', 1); throw new Error('after the move')",
      "return [n, load('n'), load('early'), load('late')]",
    )).toEqual([expect.stringContaining("Error: after the move"), `ok: ${JSON.stringify([21, 21, 1, 1], null, 2)}`])
    expect(workers.opened[0]?.guestMessages.filter(({ type }) => type === "suspended")).toHaveLength(2)
  })

  it("stay as they were for a script that ends in the background, which holds up no later script of its request", async () => {
    // The test ends the foreground hold of the slow script itself, so no script races a timer on a busy machine.
    const hold = 59_999
    using timers = spyOn(globalThis, "setTimeout")
    const [waits, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const wait = sharedTool("wait", async () => {
      waits.resolve()
      await release.promise
      return { outcome: "ok" as const, content: "" }
    })
    using store = chats({}, hold, [wait])
    const chat = await store.open("a")
    await chat.request("let n = 1; store('n', 1)")
    timers.mockClear()
    const slow = "n = 2; store('n', 2); await tools.wait({}); return n"
    const results = chat.request(slow, "return [n, load('n')]", `// @options: {"background": true}\nn = 3; return n`, "return [n, load('n')]")
    await waits.promise
    const [endHold] = timers.mock.calls.find(([, delay]) => delay === hold) ?? []
    if (typeof endHold !== "function") throw new TypeError("The slow script set no foreground hold")
    endHold()
    expect(await results).toEqual([
      expect.stringMatching(/^ok: The script reached the foreground limit and continues in the background[\s\S]*\nIt saves no variables and no store\(\) values\.\n/),
      `ok: ${JSON.stringify([1, 1], null, 2)}`,
      expect.stringMatching(/^ok: The script runs in the background/),
      `ok: ${JSON.stringify([1, 1], null, 2)}`,
    ])
    release.resolve()
    const notices = await chat.ended()
    const note = "The variables and store() changes of this script were not saved, because it ended in the background."
    expect(notices.toSorted()).toEqual([expect.stringContaining(`<result>\n2\n\n${note}\n</result>`), expect.stringContaining(`<result>\n3\n\n${note}\n</result>`)])
    expect(await chat.request("return [n, load('n')]")).toEqual([`ok: ${JSON.stringify([1, 1], null, 2)}`])
  })

  it("stay as they were when a script times out, and its result says so", async () => {
    using store = chats({ limits: { activeMs: 10_000 } })
    const chat = await store.open("a")
    await chat.request("let n = 1; store('n', 1)")
    expect(await chat.request('// @options: {"timeout_ms": 30}\nn = 2; store("n", 2); while (true) {}', "return [n, load('n')]")).toEqual([
      expect.stringMatching(/^error: [\s\S]*variables and store\(\) changes of this script were not saved/),
      `ok: ${JSON.stringify([1, 1], null, 2)}`,
    ])
  })

  it("are never saved with a recognized secret, whose value no result, record or stored entry holds", async () => {
    using info = spyOn(Log.create({ service: "code-mode" }), "info")
    using store = chats()
    const chat = await store.open("a")
    const secret = `"Bearer" + "\\t" + "a".repeat(30)`
    const [saved] = await chat.request(`const token = ${secret}; const header = () => token.length; const plain = 1`)
    expect(saved).toContain("token")
    expect(saved).toContain("recognized secret")
    expect(info.mock.calls).toEqual([["script variables dropped", { toolUseId: "call-1", reason: "secret", names: 1, characters: expect.any(Number) }]])
    const refused = await chat.request("return plain + token.length")
    expect(refused).toEqual([expect.stringContaining("The script did not start")])
    expect(refused[0]).toContain("'token'")
    expect(refused[0]).toContain("recognized secret")
    // A kept function that reads the variable is refused for the same reason.
    expect(await chat.request("return header()")).toEqual(refused)
    expect(await chat.request("return plain")).toEqual(["ok: 1"])
    expect(await chat.request("const token = 'ok'; return header()")).toEqual(["ok: 2"])
    expect(await chat.request("return token")).toEqual(["ok: ok"])
    const stored = [...(await chat.values()).values()].map((value) => Buffer.from(Bun.zstdDecompressSync(Buffer.from(value, "base64"))).toString())
    expect(stored.length).toBeGreaterThan(2)
    expect(JSON.stringify([saved, refused, stored])).not.toContain("aaaaaaaaaa")
  })

  it("reset once after a change of the engine build, by name, while store() values stay", async () => {
    using store = chats()
    const chat = await store.open("a")
    await chat.request("const rows = [1]; const count = () => rows.length; store('n', 7)")
    using info = spyOn(Log.create({ service: "code-mode" }), "info")
    const key = "flywheel:variables/root"
    const root = JSON.parse(Buffer.from(Bun.zstdDecompressSync(Buffer.from((await chat.values()).get(key) ?? "", "base64"))).toString())
    root.header.build = "0000000000000000"
    await chat.replace(key, Buffer.from(Bun.zstdCompressSync(JSON.stringify(root))).toString("base64"))
    expect(await chat.request("return rows")).toEqual([expect.stringContaining("Flywheel update")])
    const [first] = await chat.request("const fresh = 1; return load('n')")
    expect(first).toStartWith("ok: 7")
    expect(first).toContain("rows, count")
    expect(info.mock.calls).toEqual([["script variables reset, because this script engine cannot read them", { toolUseId: "call-4", names: 2 }]])
    expect(await chat.request("return fresh")).toEqual(["ok: 1"])
    const [refused] = await chat.request("return count()")
    expect(refused).toContain("The script did not start")
    expect(refused).toContain("Flywheel update")
    expect(await chat.request("const rows = [1, 2]; return rows.length")).toEqual(["ok: 2"])
    expect(await chat.request("return rows.length + load('n')")).toEqual(["ok: 9"])
  })
})
