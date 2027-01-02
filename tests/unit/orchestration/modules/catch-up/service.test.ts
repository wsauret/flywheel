import { describe, expect, it } from "bun:test"
import { resolve } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { ProjectExecutionStopping } from "../../../../../src/orchestration/app-service/executor/project-execution-channel.js"
import { buildSubagentCompleted } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import type { WriteAnswer } from "../../../../../src/orchestration/modules/catch-up/write-request.js"
import { childRunCreated } from "../../../../helpers/subagent-runs.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"
import { ANSWER, catchUpProjects, HOUR, MINUTE } from "./_catch-up-fixture.js"

const project = catchUpProjects()

describe("when a catch-up is made", () => {
  it("is written one hour after the person left, from their last message on", async () => {
    const p = project()
    const s = p.serve()
    p.final("Before the message.")
    const since = p.now()
    p.person("Ship the list.")
    await s.visit("chat")
    await s.visit()
    p.step("I build it.", "call-1")
    p.final("The list is built.")
    const newest = p.final("The list is live.")
    await p.pass(HOUR - MINUTE)
    expect(s.requests).toEqual([])
    await p.pass(MINUTE)
    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.evidence).toContain("Ship the list.")
    expect(s.requests[0]?.evidence).toContain("[m1] I build it.\n\n[m2] The list is built.\n\n[m3] The list is live.")
    expect(s.requests[0]?.evidence).not.toContain("Before the message.")
    const view = await s.view()
    expect(view).toMatchObject({ since, anchor: { entryId: newest }, content: { headline: "The work stands.", done: [{ text: "It is done." }] } })
    expect(s.patches.at(-1)?.payload).toEqual({ kind: "catch-up.changed", view })
    // Its own fact is the only place that holds the text, so no conversation, model request, or compaction reads it.
    expect(p.store.read({}).filter(({ payload }) => JSON.stringify(payload).includes("The work stands.")).map(({ type }) => type)).toEqual(["catch_up.written"])
  })

  it.each([
    ["the one stop is the newest message", (p: ReturnType<typeof project>) => { p.step(); p.final() }, false],
    ["there is one message", (p: ReturnType<typeof project>) => { p.step() }, false],
    ["the agent went on after its one stop", (p: ReturnType<typeof project>) => { p.final(); p.step() }, true],
    ["the agent stopped twice", (p: ReturnType<typeof project>) => { p.final(); p.final() }, true],
  ])("decides by what the last message covers: %s", async (_name, work, made) => {
    const p = project()
    const s = p.serve()
    p.person()
    await s.visit("chat")
    await s.visit()
    work(p)
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(made ? 1 : 0)
    expect(await s.view() !== null).toBe(made)
  })

  it("starts at the last dismissal when that is later than the person's message", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    p.final("Old one.")
    p.final("Old two.")
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    await s.visit("chat")
    const dismissedAt = p.now()
    await s.service.dismiss("chat", (await s.view())?.id ?? "")
    await s.visit()
    p.final("New one.")
    p.final("New two.")
    await p.pass(HOUR)
    expect(s.requests[1]?.evidence).toContain("[m1] New one.\n\n[m2] New two.")
    expect(s.requests[1]?.evidence).not.toContain("Old two.")
    expect((await s.view())?.since).toBe(dismissedAt)
  })

  it("counts a look at the session as the end of an absence", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(50 * MINUTE)
    // The person passes the session while they go to another one.
    await s.visit("chat")
    await s.visit("other")
    await p.pass(50 * MINUTE)
    expect(s.requests).toEqual([])
    await s.visit("chat")
    expect(s.requests).toEqual([])
    await s.visit()
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(1)
  })
})

describe("what counts as a message of the agent", () => {
  const cut = (p: ReturnType<typeof project>) => p.append("chat", { kind: "assistant", content: [{ type: "text", text: "Cut he" }], incomplete: true })
  const progress = (p: ReturnType<typeof project>, text: string, id: string) => p.append("chat", { kind: "assistant", content: [
    { type: "thinking", thinking: "A private thought.", signature: "sig" },
    { type: "thinking", thinking: text, signature: "sig", presentation: "progress" },
    { type: "tool_use", id, name: "bash", input: {} },
  ] })

  it.each([
    ["a cut message is no stop", (p: ReturnType<typeof project>) => { p.step(); cut(p) }, true],
    ["a cut message before the one report is no second stop", (p: ReturnType<typeof project>) => { cut(p); p.final() }, false],
    ["progress updates are no messages", (p: ReturnType<typeof project>) => { progress(p, "The list builds.", "call-1"); progress(p, "The tests pass.", "call-2") }, false],
  ])("%s", async (_name, work, made) => {
    const p = project()
    const s = p.serve()
    p.person()
    await s.visit("chat")
    await s.visit()
    work(p)
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(made ? 1 : 0)
  })

  it("leaves progress updates and private thoughts out of the request", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    await s.visit("chat")
    await s.visit()
    p.step()
    progress(p, "The list builds.", "call-1")
    p.step()
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(1)
    expect(s.requests[0]?.evidence).not.toContain("The list builds.")
    expect(s.requests[0]?.evidence).not.toContain("private thought")
  })
})

describe("how often a catch-up is written", () => {
  it("writes again at most once an hour and only after new messages", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    await s.visit("chat")
    await s.visit()
    p.final()
    p.final()
    await p.pass(HOUR)
    await p.pass(5 * HOUR)
    expect(s.requests).toHaveLength(1)
    const first = await s.view()
    const newest = p.final("News.")
    await p.settle()
    expect(s.requests).toHaveLength(2)
    p.final("More news.")
    await p.pass(HOUR - MINUTE)
    expect(s.requests).toHaveLength(2)
    expect((await s.view())?.anchor.entryId).toBe(newest)
    expect((await s.view())?.id).not.toBe(first?.id)
    await p.pass(MINUTE)
    expect(s.requests).toHaveLength(3)
  })

  it("goes on from the store after a restart", async () => {
    const p = project()
    const before = p.serve()
    p.person()
    await before.visit("chat")
    await before.visit()
    p.turn("chat.turn.started")
    p.final()
    p.final()
    p.turn("chat.turn.stopped")
    await p.pass(20 * MINUTE)
    await before.stop()
    // The account opens the closed project at this time.
    expect(before.deadlines).toEqual([p.now() + 40 * MINUTE])
    const after = p.serve()
    await p.pass(39 * MINUTE)
    expect(after.requests).toEqual([])
    await p.pass(MINUTE)
    expect(after.requests).toHaveLength(1)
    const view = await after.view()
    await after.stop()
    expect(after.deadlines).toEqual([null])
    const last = p.serve()
    await p.pass(5 * HOUR)
    expect(last.requests).toEqual([])
    expect(await last.view()).toEqual(view)
  })

  it.each([
    ["the request fails", async (): Promise<WriteAnswer> => ({ kind: "failed", reason: "model_unavailable" })],
    ["the task fails", async (): Promise<WriteAnswer> => { throw new Error("no executor") }],
    ["the answer is no JSON", async (): Promise<WriteAnswer> => ({ kind: "answered", text: "Here is your summary." })],
    ["the answer has no headline", async (): Promise<WriteAnswer> => ({ kind: "answered", text: JSON.stringify({ headline: " ", done: [{ text: "Done.", sources: ["m1"] }] }) })],
  ])("makes one attempt for a range and shows nothing when %s", async (_name, failure) => {
    const p = project()
    const s = p.serve()
    s.answers(failure)
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    await p.pass(3 * HOUR)
    await s.visit("chat")
    expect(s.requests).toHaveLength(1)
    expect(await s.view()).toBeNull()
    await s.visit()
    await s.stop()
    const next = p.serve()
    await p.pass(3 * HOUR)
    expect(next.requests).toEqual([])
    p.final("News.")
    await p.settle()
    expect(next.requests).toHaveLength(1)
  })

  it("decides nothing about a range when the project closes during the request", async () => {
    const p = project()
    const s = p.serve()
    s.answers((signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new ProjectExecutionStopping()) }) }))
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(1)
    await s.stop()
    const next = p.serve()
    await p.pass(MINUTE)
    expect(next.requests).toHaveLength(1)
    expect(await next.view()).not.toBeNull()
  })

  it("reads nothing for a change, however many sessions and messages there are", async () => {
    const reads = async (sessions: number, messages: number) => {
      const p = project()
      const counter = countStateRequests(asAsyncEventReadSurface(p.store))
      const s = p.serve({ reader: counter.reader })
      const ids = Array.from({ length: sessions }, (_, index) => `chat-${index}`)
      for (const id of ids) {
        p.person("Go.", id)
        for (let index = 0; index < messages; index += 1) p.final("Said.", id)
      }
      await s.visit(...ids)
      await s.visit()
      counter.take()
      for (let change = 0; change < 20; change += 1) p.final("More.", ids[change % sessions])
      await p.settle()
      return counter.take().length
    }
    expect(await reads(3, 2)).toBe(0)
    expect(await reads(30, 20)).toBe(0)
  })

  it("writes none for a session that no person was at, and none while the module is off", async () => {
    const p = project()
    const s = p.serve()
    p.person("Go.", "unseen")
    p.final("One.", "unseen")
    p.final("Two.", "unseen")
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    s.turn(false)
    await p.pass(3 * HOUR)
    expect(s.requests).toEqual([])
    expect(await s.view()).toBeNull()
    s.turn(true)
    await p.settle()
    expect(s.requests).toHaveLength(1)
  })

  it("lets the running request settle when the module turns off, hides it, and stores no departure", async () => {
    const p = project()
    const s = p.serve()
    const answer = Promise.withResolvers<WriteAnswer>()
    let withdrawn = false
    s.answers((signal) => { signal.addEventListener("abort", () => { withdrawn = true }); return answer.promise })
    p.create("other")
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit("other")
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(1)
    const departures = () => p.store.read({ types: ["catch_up.left"] }).map(({ sessionId }) => sessionId)
    s.turn(false)
    await s.visit("chat")
    await s.visit()
    expect(withdrawn).toBe(false)
    expect(departures()).toEqual(["chat"])
    answer.resolve({ kind: "answered", text: ANSWER })
    await p.settle()
    expect(await s.view()).toBeNull()
    s.turn(true)
    expect((await s.view())?.content?.headline).toBe("The work stands.")
  })

  it("follows no session of a subagent", async () => {
    const p = project()
    const s = p.serve()
    p.create("child", "subagent")
    p.person("Check this too.", "child")
    await s.visit("child")
    await s.visit()
    p.final("One.", "child")
    p.final("Two.", "child")
    await p.pass(HOUR)
    await s.visit("child")
    expect(s.requests).toEqual([])
    expect(await s.view("child")).toBeNull()
    expect(p.store.read({}).filter(({ type }) => type.startsWith("catch_up."))).toEqual([])
  })

  it("counts the hour from a message of the person that came after they left", async () => {
    const p = project()
    const counter = countStateRequests(asAsyncEventReadSurface(p.store))
    const s = p.serve({ reader: counter.reader })
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(30 * MINUTE)
    p.person("And this.")
    p.final("One.")
    p.final("Two.")
    counter.take()
    await p.pass(30 * MINUTE)
    await p.settle()
    expect(counter.take()).toEqual([])
    await p.pass(29 * MINUTE)
    expect(s.requests).toEqual([])
    await p.pass(MINUTE)
    expect(s.requests).toHaveLength(1)
  })

  it("learns of a late message of the person from one look after a restart", async () => {
    const p = project()
    const before = p.serve()
    p.person()
    p.final()
    p.final()
    await before.visit("chat")
    await before.visit()
    await before.stop()
    await p.pass(30 * MINUTE)
    p.person("And this.")
    p.final("One.")
    p.final("Two.")
    const counter = countStateRequests(asAsyncEventReadSurface(p.store))
    const s = p.serve({ reader: counter.reader })
    await p.settle()
    counter.take()
    await p.pass(30 * MINUTE)
    const looked = counter.take().length
    expect(looked).toBeLessThan(6)
    await p.settle()
    await p.pass(29 * MINUTE)
    expect(counter.take()).toEqual([])
    expect(s.requests).toEqual([])
    await p.pass(MINUTE)
    expect(s.requests).toHaveLength(1)
  })

  it("starts none at a return within an hour of a failed attempt", async () => {
    const p = project()
    const s = p.serve()
    s.answers(async () => ({ kind: "failed", reason: "model_unavailable" }))
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    await p.pass(MINUTE)
    p.final("News.")
    await s.visit("chat")
    expect(s.requests).toHaveLength(1)
    expect(await s.view()).toBeNull()
  })

  it.each(["catch_up.written", "read"])("waits an hour after an attempt that the store refused: %s", async (refused) => {
    const p = project()
    const base = { reader: asAsyncEventReadSurface(p.store), writer: asAsyncEventWriter(p.store) }
    let refusing = false
    let refusals = 0
    const refuse = () => { refusals += 1; throw new Error("disk is full") }
    const s = p.serve({
      reader: { ...base.reader, readSlice: async (...query) => refused === "read" && refusing ? refuse() : await base.reader.readSlice(...query) },
      writer: { ...base.writer, append: async (fact, ...rest) => fact.type === refused && refusing ? refuse() : await base.writer.append(fact, ...rest) },
    })
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    refusing = true
    await p.pass(HOUR)
    await p.pass(59 * MINUTE)
    expect(refusals).toBe(1)
    const requests = refused === "read" ? 0 : 1
    expect(s.requests).toHaveLength(requests)
    refusing = false
    await p.pass(MINUTE)
    expect(s.requests).toHaveLength(requests + 1)
    expect(await s.view()).not.toBeNull()
  })

  it.each(["written", "covered"] as const)("finds what the agent wrote after a decision across a restart: %s", async (decision) => {
    const p = project()
    const before = p.serve()
    p.person()
    p.turn("chat.turn.started")
    p.step("One.", "call-1")
    if (decision === "written") p.step("Two.", "call-2")
    await before.visit("chat")
    await before.visit()
    await p.pass(HOUR)
    await p.pass(MINUTE)
    await before.stop()
    // The turn goes on, so its start stays its newest time.
    p.step("Three.", "call-3")
    const s = p.serve()
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(1)
    expect((await s.view())?.anchor.entryId).toBe("call-3")
  })

  it.each(["written", "failed"] as const)("asks nothing again when a turn stopped without words across a restart: %s", async (decision) => {
    const p = project()
    const before = p.serve()
    if (decision === "failed") before.answers(async () => ({ kind: "failed", reason: "model_unavailable" }))
    p.person()
    p.turn("chat.turn.started")
    p.step("One.", "call-1")
    p.step("Two.", "call-2")
    await before.visit("chat")
    await before.visit()
    await p.pass(HOUR)
    expect(before.requests).toHaveLength(1)
    await p.pass(MINUTE)
    p.turn("chat.turn.stopped")
    await before.stop()
    const s = p.serve()
    await p.pass(5 * HOUR)
    await s.visit("chat")
    expect(s.requests).toEqual([])
    expect(await s.view() !== null).toBe(decision === "written")
  })
})

describe("the person returns", () => {
  it("starts at once when none is ready, and keeps its range and place while the agent goes on", async () => {
    const p = project()
    p.person()
    p.final("One.")
    const newest = p.step("Two.", "call-9")
    const s = p.serve()
    const answer = Promise.withResolvers<WriteAnswer>()
    s.answers(() => answer.promise)
    await p.pass(2 * HOUR)
    await s.visit("chat")
    const waiting = await s.view()
    expect(waiting).toMatchObject({ anchor: { entryId: "call-9" } })
    expect(waiting?.content).toBeUndefined()
    expect(newest).not.toBe("call-9")
    p.final("Three.")
    await p.settle()
    answer.resolve({ kind: "answered", text: ANSWER })
    await p.settle()
    expect(await s.view()).toEqual({ ...waiting!, content: (await s.view())!.content! })
    expect(s.requests).toHaveLength(1)
  })

  it("ends the waiting when the request fails", async () => {
    const p = project()
    p.person()
    p.final()
    p.final()
    const s = p.serve()
    const answer = Promise.withResolvers<WriteAnswer>()
    s.answers(() => answer.promise)
    await p.pass(2 * HOUR)
    await s.visit("chat")
    expect(await s.view()).not.toBeNull()
    answer.resolve({ kind: "failed", reason: "model_unavailable" })
    await p.settle()
    expect(s.patches.at(-1)?.payload).toEqual({ kind: "catch-up.changed", view: null })
  })

  it("keeps the box that is there instead of moving it", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    const shown = await s.view()
    const stopped: boolean[] = []
    s.answers((signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { stopped.push(true); reject(new Error("withdrawn")) }) }))
    p.final("News.")
    await p.pass(HOUR)
    expect(s.requests).toHaveLength(2)
    expect(await s.view()).toEqual(shown)
    await s.visit("chat")
    expect(stopped).toEqual([true])
    expect(await s.view()).toEqual(shown)
  })
})

it("names the agents that ended and opens them from their lines", async () => {
  const p = project()
  const s = p.serve()
  const agent = (id: string, parentSessionId: string) => {
    const at = new Date(p.now()).toISOString()
    p.store.append({
      aggregateId: `session:${id}`, sessionId: id, type: "session.created", version: 6, actor: "flywheel", timestamp: p.now(),
      payload: { label: `Check ${id}`, lastUpdated: at, createdAt: at, lifecycleState: "inactive", kind: "subagent", command: "subagent", conversationId: `conv-${id}`, executionCwd: resolve("/workspace"), launchedFrom: { parentSessionId, toolUseId: `launch-${id}` } },
    })
    p.store.append(prepareSessionFactAppend(id, childRunCreated({ childSessionId: id, childRunId: `run-${id}`, parentSessionId, parentToolCallId: `launch-${id}` })))
  }
  agent("early", "chat")
  p.store.append(prepareSessionFactAppend("early", buildSubagentCompleted({ childRunId: "run-early", status: "completed", isError: false, content: "Before.", durationMs: 1 })))
  agent("mine", "chat")
  agent("theirs", "other")
  p.person()
  await s.visit("chat")
  await s.visit()
  for (const id of ["mine", "theirs"]) p.store.append(prepareSessionFactAppend(id, buildSubagentCompleted({ childRunId: `run-${id}`, status: "completed", isError: false, content: JSON.stringify({ summary: "## Result\nAll nine items passed.\nMore." }), durationMs: 1 })))
  p.final()
  p.final()
  s.answers(async () => ({ kind: "answered", text: JSON.stringify({ headline: "Checked.", needsYou: [{ text: "From nowhere.", sources: ["m9"] }], done: [{ text: "The check passed.", sources: ["zz", "a1"] }], problems: "none" }) }))
  await p.pass(HOUR)
  expect(s.requests[0]?.evidence).toContain("Agents that ended, newest first:\n[a1] Check mine (completed): All nine items passed.\n\n")
  expect((await s.view())?.content).toEqual({ headline: "Checked.", needsYou: [], done: [{ text: "The check passed.", source: { kind: "session", sessionId: "mine" } }], open: [] })
})
