import { describe, expect, spyOn, test } from "bun:test"
import { createChatEnvironment, managedChat } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/chat-machine.js"
import { eventually } from "../../_in-memory-machine.js"
import { AGENT, machineFixture, trackBuild } from "./_agent-project.js"

const { project, runtimeOf, agentOf, closers } = machineFixture()

describe("a chat machine", () => {
  test("an already drained chat lands its last write on adoption without another turn", async () => {
    const home = project()
    const first = await runtimeOf(home).agent()
    const id = await first.write("last")
    await first.release("handed_over")
    const runtime = runtimeOf(home)
    const { projectRoot } = runtime.project
    const chat = await createChatEnvironment({
      projectRoot, userDataRoot: "/account", sessionId: AGENT, workTree: projectRoot, registry: runtime.registry, signal: undefined, continued: true,
      onFailure: message => { throw new Error(message) },
      claim: async () => {
        const agent = await agentOf(runtime, { chat: true })
        return { agent, release: agent.release }
      },
    })
    await eventually("the idle machine to end", () => !home.running().includes(id))
    expect(home.directory.files).toBe("last")
    // The machine ends before the chat let go of it, and both still write to the store that the cleanup closes.
    expect(await chat.leased?.()).toBe(false)
    await runtime.ends.settled()
  })

  test.each(["clean", "kept", "disconnected"])("a %s chat handoff settles once and preserves uncaptured files", async scenario => {
    const home = project()
    const runtime = runtimeOf(home, { askMs: 60_000 })
    const { projectRoot } = runtime.project
    const errors: string[] = []
    const chat = await createChatEnvironment({
      projectRoot, userDataRoot: "/account", sessionId: AGENT, workTree: projectRoot, registry: runtime.registry, signal: undefined, continued: false,
      onFailure: message => { errors.push(message) },
      claim: async () => {
        const agent = await runtime.agent(AGENT, { chat: true })
        return { agent, release: agent.release }
      },
    })
    await chat.mutationPath(projectRoot)
    const id = home.running()[0]!
    const machine = home.machineAt(id)
    machine.files = "last"
    if (scenario === "disconnected") {
      machine.sockets.reach(false)
      machine.sockets.cut()
      {
        using _timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new Error("capture deadline")))
        await chat.park?.()
      }
      await runtime.ends.settled()
      expect(errors).toHaveLength(1)
      expect(home.running()).toEqual([id])
      machine.sockets.reach(true)
      await chat.mutationPath(projectRoot)
      await chat.park?.()
      expect(home.directory.files).toBe("last")
    } else {
      if (scenario === "kept") home.landings.push(work => ({ kind: "failed", files: ["a.txt"], published: [], reason: "blocked", kept: { gitDir: "/kept", commit: work.work } }))
      expect((await chat.workCopy?.land("handoff"))?.kind).toBe(scenario === "clean" ? "landed" : "unlanded")
      await chat.park?.()
      expect(home.landed).toHaveLength(1)
      expect(errors).toEqual([])
    }
    await runtime.ends.settled()
    expect(home.running()).toEqual([])
  })

  test("a chat adopts a running command without restarting it and lands its final write before release", async () => {
    const home = project()
    const first = runtimeOf(home)
    const before = await first.agent()
    const id = await before.write("first")
    await before.release("handed_over")
    const runtime = runtimeOf(home)
    const done = Promise.withResolvers<{ status: "completed"; content: string }>()
    trackBuild(runtime, done.promise)
    const { projectRoot } = runtime.project
    const errors: string[] = []
    const recovered = await createChatEnvironment({
      projectRoot, userDataRoot: "/account", sessionId: AGENT, workTree: projectRoot, registry: runtime.registry, signal: undefined, continued: true,
      onFailure: message => { errors.push(message) },
      claim: async () => {
        const agent = await runtime.agent(AGENT, { chat: true })
        return { agent, release: agent.release }
      },
    })
    let enabled = false
    const chat = await managedChat({
      destination: () => enabled ? "destination" : undefined,
      continued: true,
      open: async continued => enabled || continued ? recovered : undefined,
    })
    closers.push(() => { chat.workCopy?.release("handed_over") })
    expect(home.running()).toEqual([id])
    home.machineAt(id).files = "last"
    done.resolve({ status: "completed", content: "done" })
    await eventually("the recovered machine to end", () => home.running().length === 0)
    expect(home.directory.files).toBe("last")
    await chat.mutationPath(projectRoot)
    expect(home.cloud.machines).toHaveLength(1)
    enabled = true
    await chat.facts(projectRoot)
    expect(home.cloud.machines).toHaveLength(1)
    await chat.mutationPath(projectRoot)
    expect(home.cloud.machines).toHaveLength(2)
    await chat.park?.()
    await runtime.ends.settled()
    expect(home.running()).toEqual([])
    expect(errors).toEqual([])
  })

  test("a chat reads returned files on the same machine and cannot publish an unresolved conflict", async () => {
    const home = project()
    // The fixture sends no heartbeats. Loss is not part of this conflict.
    const runtime = runtimeOf(home, { askMs: 60_000 })
    const chat = await agentOf(runtime, { chat: true })
    await chat.continues(AGENT, runtime.registry)
    expect(home.running()).toEqual([])
    const id = await chat.write("chat")
    expect(await chat.land("child")).toEqual({ kind: "landed" })
    trackBuild(runtime)
    home.directory.files = "child"
    expect(await chat.read()).toBe("child")
    await chat.write("mine")
    home.directory.files = "theirs"
    expect(await chat.read()).toBe("<<<mine|theirs>>>")
    expect((await chat.land("child")).kind).toBe("refused")
    expect(home.directory.files).toBe("theirs")
    expect(home.running()).toEqual([id])
    await chat.write("resolved")
    expect(await chat.land("child")).toEqual({ kind: "landed" })
    expect(home.directory.files).toBe("resolved")
  })
})
