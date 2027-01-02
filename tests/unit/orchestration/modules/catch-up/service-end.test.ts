import { describe, expect, it } from "bun:test"
import type { WriteAnswer } from "../../../../../src/orchestration/modules/catch-up/write-request.js"
import { ANSWER, catchUpProjects, HOUR, MINUTE } from "./_catch-up-fixture.js"

const project = catchUpProjects()

describe("the end of a catch-up", () => {
  const written = async () => {
    const p = project()
    const s = p.serve()
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    expect(await s.view()).not.toBeNull()
    return { p, s }
  }

  it("is a dismissal, on every client and after a restart", async () => {
    const { p, s } = await written()
    await s.visit("chat")
    await s.service.dismiss("chat", "another")
    expect(await s.view()).not.toBeNull()
    await s.service.dismiss("chat", (await s.view())?.id ?? "")
    expect(s.patches.at(-1)?.payload).toEqual({ kind: "catch-up.changed", view: null })
    expect(await s.view()).toBeNull()
    await s.stop()
    expect(await p.serve().view()).toBeNull()
  })

  it("is a message of the person, also one that came while no service ran", async () => {
    const { p, s } = await written()
    p.person("Thanks.")
    await p.settle()
    expect(s.patches.at(-1)?.payload).toEqual({ kind: "catch-up.changed", view: null })
    await s.stop()
    expect(await p.serve().view()).toBeNull()

    const other = await written()
    await other.s.stop()
    other.p.person("Thanks.")
    expect(await other.p.serve().view()).toBeNull()
  })

  it("is a message of the person while it is written", async () => {
    const p = project()
    const s = p.serve()
    const answer = Promise.withResolvers<WriteAnswer>()
    s.answers(() => answer.promise)
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    await s.visit("chat")
    expect((await s.view())?.content).toBeUndefined()
    p.person("I am back.")
    await p.settle()
    answer.resolve({ kind: "answered", text: ANSWER })
    await p.settle()
    expect(await s.view()).toBeNull()
  })
})

describe("a message that the runtime holds", () => {
  it("ends the box at once, on every client and after a restart", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    p.final()
    p.final()
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    await s.visit("chat")
    expect(await s.view()).not.toBeNull()
    await s.accept()
    expect(s.patches.at(-1)?.payload).toEqual({ kind: "catch-up.changed", view: null })
    expect(await s.view()).toBeNull()
    await s.stop()
    const next = p.serve()
    await next.visit("chat")
    expect(await next.view()).toBeNull()
    expect(next.requests).toEqual([])
  })

  it("withdraws the one that is written, and the next starts at that message", async () => {
    const p = project()
    const s = p.serve()
    const answer = Promise.withResolvers<WriteAnswer>()
    s.answers(() => answer.promise)
    p.person()
    p.final("Old one.")
    p.final("Old two.")
    await s.visit("chat")
    await s.visit()
    await p.pass(HOUR)
    await s.visit("chat")
    expect(await s.view()).not.toBeNull()
    await s.accept()
    expect(await s.view()).toBeNull()
    answer.resolve({ kind: "answered", text: ANSWER })
    await p.settle()
    expect(await s.view()).toBeNull()
    await s.visit()
    p.final("New one.")
    p.final("New two.")
    await p.pass(HOUR)
    expect(s.requests[1]?.evidence).toContain("[m1] New one.\n\n[m2] New two.")
  })

  it("stores nothing when no box stands", async () => {
    const p = project()
    const s = p.serve()
    p.person()
    await s.visit("chat")
    await s.accept()
    expect(p.store.read({}).filter(({ type }) => type.startsWith("catch_up."))).toEqual([])
  })
})

describe("a newer decision", () => {
  /** A box from two updates of an unfinished turn. */
  const unfinished = async () => {
    const p = project()
    const s = p.serve()
    p.person()
    await s.visit("chat")
    await s.visit()
    p.step("One.", "call-1")
    p.step("Two.", "call-2")
    await p.pass(HOUR)
    expect(await s.view()).not.toBeNull()
    await p.pass(5 * MINUTE)
    return { p, s }
  }

  it.each([
    ["the one report covers the absence", "covered", HOUR],
    ["the refresh fails", "failed", HOUR],
    ["the person returns before the next one is due", "covered", 10 * MINUTE],
  ] as const)("ends the older box when %s", async (_name, reason, wait) => {
    const { p, s } = await unfinished()
    s.answers(async () => ({ kind: "failed", reason: "model_unavailable" }))
    if (reason === "covered") p.final("The one report.")
    else p.step("Three.", "call-3")
    await p.pass(wait)
    await s.visit("chat")
    expect(await s.view()).toBeNull()
    expect(s.patches.at(-1)?.payload).toEqual({ kind: "catch-up.changed", view: null })
    expect(s.requests).toHaveLength(reason === "failed" ? 2 : 1)
    expect(p.store.read({ types: ["catch_up.declined"] }).map(({ payload }) => payload.reason)).toEqual([reason])
    await s.stop()
    const next = p.serve()
    await next.visit("chat")
    expect(await next.view()).toBeNull()
  })

  it("leaves the box alone while the person is there, also after a restart", async () => {
    const { p, s } = await unfinished()
    await s.visit("chat")
    const shown = await s.view()
    p.final("The one report.")
    await p.pass(2 * HOUR)
    expect(await s.view()).toEqual(shown)
    await s.stop()
    const next = p.serve()
    await next.visit("chat")
    expect(await next.view()).toEqual(shown)
  })
})
