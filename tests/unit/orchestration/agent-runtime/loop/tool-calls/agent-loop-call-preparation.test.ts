import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ToolCall } from "../../../../../../src/orchestration/agent-runtime/llm/types.js"
import { writeDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/write.js"
import type { RuntimeTool } from "../../../../../../src/orchestration/agent-runtime/tools/types.js"
import { RequestToolMap } from "../../../../../helpers/request-tool-surface.js"
import { turnDispatchHarnesses } from "../../_turn-dispatch.js"

const { harness, makeContext } = turnDispatchHarnesses()

/** A tool that names no path, so each of its calls runs alone. */
function makeTool(execute: RuntimeTool["execute"], name: string): RuntimeTool {
  return { name, action: "shell_exec", description: name, inputSchema: { type: "object" }, isConcurrencySafe: false, execute }
}

describe("the preparation of a message's calls", () => {
  it("runs a call that must be alone after the earlier write of its message, although only the write has a path to resolve", async () => {
    const context = makeContext()
    const seen: boolean[] = []
    const check = makeTool(async () => {
      seen.push(existsSync(join(context.executionCwd, "made", "first.txt")))
      return { content: "checked", outcome: "ok" }
    }, "check")
    const turn = harness({ tools: new RequestToolMap([["write", writeDefinition], ["check", check]]), toolContext: context })
    const calls: ToolCall[] = [
      { id: "write", name: "write", input: { path: "made/first.txt", content: "first" } },
      { id: "check", name: "check", input: {} },
    ]
    for (const call of calls) turn.onToolUse(call)
    expect((await turn.settle(calls)).toolResults.map(({ outcome }) => outcome)).toEqual(["ok", "ok"])
    expect(seen).toEqual([true])
  })

  it("prepares the calls of one message at the same time, and starts them in order", async () => {
    const order: string[] = []
    const laterPrepares = Promise.withResolvers<void>()
    const step = (name: string, prepare: () => Promise<void>): RuntimeTool => ({
      ...makeTool(async () => { order.push(name); return { content: "done", outcome: "ok" } }, name),
      prepareAdmission: async () => { await prepare(); return {} },
    })
    // The earlier preparation ends only once the later one started, so preparations in turn would never end.
    const tools = [step("earlier", () => laterPrepares.promise), step("later", async () => { laterPrepares.resolve() })]
    const turn = harness({ tools: new RequestToolMap(tools.map((tool) => [tool.name, tool])) })
    const calls: ToolCall[] = tools.map(({ name }) => ({ id: name, name, input: {} }))
    for (const call of calls) turn.onToolUse(call)
    expect((await turn.settle(calls)).toolResults.map(({ outcome }) => outcome)).toEqual(["ok", "ok"])
    expect(order).toEqual(["earlier", "later"])
  })

  it("keeps a call's first reading of its path when an earlier call of the message creates a name that differs only in its spaces", async () => {
    const context = makeContext()
    const file = (name: string) => join(context.executionCwd, name)
    const writePrepared = Promise.withResolvers<void>()
    const write: RuntimeTool = {
      ...writeDefinition,
      prepareAdmission: async (...args) => {
        const prepared = await writeDefinition.prepareAdmission?.(...args) ?? {}
        writePrepared.resolve()
        return prepared
      },
    }
    const command = makeTool(async () => {
      await writePrepared.promise
      writeFileSync(file("notes\u00A0today.txt"), "from the command")
      return { content: "made", outcome: "ok" }
    }, "command")
    const turn = harness({ tools: new RequestToolMap([["command", command], ["write", write]]), toolContext: context })
    const calls: ToolCall[] = [
      { id: "command", name: "command", input: {} },
      { id: "write", name: "write", input: { path: "notes today.txt", content: "from the write" } },
    ]
    for (const call of calls) turn.onToolUse(call)
    expect((await turn.settle(calls)).toolResults.map(({ outcome }) => outcome)).toEqual(["ok", "ok"])
    expect(readFileSync(file("notes today.txt"), "utf8")).toBe("from the write")
    expect(readFileSync(file("notes\u00A0today.txt"), "utf8")).toBe("from the command")
  })
})
