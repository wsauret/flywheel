import { describe, expect, spyOn, test } from "bun:test"
import { createAccountFeedReader, waitFor, type AccountFeedReader, type FeedChatChange } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { nextNeedingChat, type NeedingPlace } from "../../../../../src/protocol/client/session/needing-chats.js"
import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { hold, IDLE, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { brokenReadingRule, shownOfHeld, type DrivenReading, type ReadingRuntime, type Scope } from "../../../../helpers/reading-orders.js"
import { encodeAccountFeedLine, type AccountFeedChat, type AccountFeedLine, type AccountFeedProject, type FeedChats } from "../../../../../src/protocol/rpc/account-feed.js"

const chat = (id: string, fields: Partial<AccountFeedChat> = {}): AccountFeedChat => ({ id, title: id, lastActiveAt: 1, active: false, working: false, unread: false, ...fields })
const project = (id: string, chats: FeedChats["kind"] = "reading", state: AccountFeedProject["state"] = { kind: "asleep" }): AccountFeedLine =>
  ({ kind: "project", project: { id, root: `/work/${id}`, label: id, lastUsedAt: 1, state, attended: false, chats: chats === "unreadable" ? { kind: chats, reason: "locked" } : { kind: chats } } })
const listed = (projectId: string, ...chats: readonly AccountFeedChat[]): readonly AccountFeedLine[] => [...chats.map((row): AccountFeedLine => ({ kind: "chat", project: projectId, chat: row })), project(projectId, "listed")]
const ready: AccountFeedLine = { kind: "ready" }

/** The read of the machine's list. A choice is another machine, whose reader takes the place of the last. A lost lane is a
 *  connection that waits for the network. The one quiet retry after a refusal gets the same refusal, so a refusal here is
 *  one that the reader has to say. */
function projectList({ client, read }: ReadingRuntime): DrivenReading {
  let lane = 0
  const waiting = new Set<() => void>()
  const stop = client.onLane((opened) => { lane = opened; for (const go of waiting) go() })
  const online = () => new Promise<void>((resolve) => {
    if (lane !== 0) { resolve(); return }
    const go = () => { waiting.delete(go); resolve() }
    waiting.add(go)
  })
  let held: Held<AccountFeedReader> = IDLE
  let reader: AccountFeedReader | undefined
  let scope: Scope = "A"
  const open = () => {
    const from = scope
    let refused: { readonly cause: unknown } | undefined
    const opened: AccountFeedReader = createAccountFeedReader({
      wait: (ms, signal) => refused ? Promise.resolve() : waitFor(ms, signal),
      async connect(onData, signal) {
        if (refused) {
          const { cause } = refused
          refused = undefined
          throw cause
        }
        const ended = new Promise<undefined>((resolve) => { signal.addEventListener("abort", () => { resolve(undefined) }, { once: true }) })
        for (;;) {
          try {
            const text = await Promise.race([read(from, (answer) => answer.text), ended])
            if (text === undefined) return
            onData(new TextEncoder().encode([project(text), ...listed(text), ready].map(encodeAccountFeedLine).join("")))
            return await ended
          } catch (cause) {
            if (!(cause instanceof RuntimeLaneLost)) {
              refused = { cause }
              throw cause
            }
            lane = 0
            await online()
            if (signal.aborted) return
          }
        }
      },
    })
    return opened
  }
  const shown = () => {
    if (!reader) return IDLE
    const now = reader
    const reading = now.reading()
    held = hold(held, scope, reading.kind === "ready" ? { kind: "ready", value: now } : reading)
    return held
  }
  return {
    choose(next) { reader?.close(); scope = next; reader = open(); shown() },
    retry: () => reader?.retry(),
    shown: () => shownOfHeld(shown(), (value) => value.projects()[0]?.id ?? ""),
    dispose() { reader?.close(); stop() },
  }
}

/** A reader over connections that the test opens, feeds, and breaks. */
function feed() {
  const connections: { send(...lines: AccountFeedLine[]): void; raw(text: string): void; end(cause?: Error): Promise<void>; readonly signal: AbortSignal }[] = []
  const delays: number[] = []
  let time = 0
  let opened = Promise.withResolvers<void>()
  const reader = createAccountFeedReader({
    now: () => time, random: () => 1,
    wait: async (ms) => { delays.push(ms) },
    connect(onData, signal) {
      const ended = Promise.withResolvers<void>()
      const raw = (text: string) => { onData(new TextEncoder().encode(text)) }
      signal.addEventListener("abort", () => { ended.resolve() }, { once: true })
      connections.push({
        signal, raw,
        send: (...lines) => { raw(lines.map(encodeAccountFeedLine).join("")) },
        async end(cause) {
          opened = Promise.withResolvers<void>()
          if (cause) ended.reject(cause)
          else ended.resolve()
          await opened.promise
        },
      })
      opened.resolve()
      return ended.promise
    },
  })
  let notices = 0
  reader.subscribe(() => { notices += 1 })
  return {
    reader, connections, delays,
    get connection() { const last = connections.at(-1); if (!last) throw new Error("no connection"); return last },
    view: () => Object.fromEntries(reader.projects().map((entry) => [entry.id, [entry.chats.kind, ...entry.listed.map((row) => row.title)]])),
    notices: () => notices,
    reopened: () => opened.promise,
    /** The next connection, which the reader opens without an end of the last. */
    next() { opened = Promise.withResolvers(); return opened.promise },
    pass(ms: number) { time += ms },
  }
}

describe("account feed reader", () => {
  test("keeps the rules of a reading in every short order of events", async () => {
    expect(await brokenReadingRule(projectList)).toBeUndefined()
  })

  test("says why the first list does not come once the reads keep failing, and recovers by itself or on Retry", async () => {
    const f = feed()
    expect(f.reader.reading()).toEqual({ kind: "reading" })
    await f.connection.end(new Error("one"))
    expect(f.reader.reading()).toEqual({ kind: "reading" })
    const refused = new Error("two")
    await f.connection.end(refused)
    expect(f.reader.reading()).toEqual({ kind: "failed", cause: refused })
    // Every connection names the projects and stops before it lists the chats of one.
    f.connection.send(project("a"), ready)
    expect(f.reader.reading()).toEqual({ kind: "ready", value: f.reader.projects(), newer: { kind: "failed", cause: refused } })
    const last = new Error("three")
    await f.connection.end(last)
    expect(f.reader.reading()).toEqual({ kind: "ready", value: f.reader.projects(), newer: { kind: "failed", cause: last } })
    const before = f.connections.length
    const reopened = f.next()
    f.reader.retry()
    expect(f.reader.reading()).toEqual({ kind: "ready", value: f.reader.projects(), newer: { kind: "reading" } })
    await reopened
    expect(f.connections.length).toBe(before + 1)
    expect(f.connections[before - 1]!.signal.aborted).toBe(true)
    f.connection.send(project("a"), ready, ...listed("a", chat("a1")))
    for (const cause of ["five", "six", "seven"]) await f.connection.end(new Error(cause))
    expect(f.reader.reading()).toEqual({ kind: "ready", value: f.reader.projects() })
    expect(f.view()).toEqual({ a: ["listed", "a1"] })
    f.reader.close()
  })

  test("shows a project's chats once it is listed whole, then each change, with one notice for each read", () => {
    const f = feed()
    f.connection.send(project("a"), project("b"), ready, { kind: "chat", project: "a", chat: chat("a1") })
    expect(f.view()).toEqual({ a: ["reading"], b: ["reading"] })
    f.connection.send(...listed("a", chat("a1"), chat("a2")))
    expect(f.view()).toEqual({ a: ["listed", "a1", "a2"], b: ["reading"] })
    const [a, b] = f.reader.projects()
    const before = f.notices()
    f.connection.send({ kind: "chat", project: "a", chat: chat("a1", { title: "renamed" }) }, { kind: "chat.removed", project: "a", chat: "a2" })
    expect(f.view()).toEqual({ a: ["listed", "renamed"], b: ["reading"] })
    expect(f.notices()).toBe(before + 1)
    expect(f.reader.projects()[0]).not.toBe(a)
    expect(f.reader.projects()[1]).toBe(b)
    f.connection.send(ready)
    expect(f.notices()).toBe(before + 1)
    f.connection.send({ kind: "project.removed", project: "b" })
    expect(f.view()).toEqual({ a: ["listed", "renamed"] })
    // A removed project that opens again has its earlier id, and lists its chats from the start.
    f.connection.send(project("b"), { kind: "chat", project: "b", chat: chat("b1") })
    expect(f.view()).toEqual({ a: ["listed", "renamed"], b: ["reading"] })
    f.connection.send({ kind: "chat", project: "b", chat: chat("b2") }, project("b", "listed"))
    expect(f.view()).toEqual({ a: ["listed", "renamed"], b: ["listed", "b1", "b2"] })
    f.reader.close()
  })

  test("keeps what it held over a restart until the new connection lists each project whole and names every one", async () => {
    const f = feed()
    f.connection.send(project("a"), project("gone"), ready, ...listed("a", chat("a1"), chat("a2")), ...listed("gone", chat("g1")))
    // The break leaves a half of a line, which the next connection never sees.
    f.connection.raw('{"flywheel":"account.feed","kind":"chat"')
    await f.connection.end(new Error("the service restarted"))
    expect(f.connections).toHaveLength(2)
    expect(f.view()).toEqual({ a: ["listed", "a1", "a2"], gone: ["listed", "g1"] })
    f.connection.send(project("a", "reading", { kind: "starting" }))
    expect(f.view()).toEqual({ a: ["listed", "a1", "a2"], gone: ["listed", "g1"] })
    expect(f.reader.projects()[0]?.state).toEqual({ kind: "starting" })
    f.connection.send(ready, { kind: "chat", project: "a", chat: chat("a2", { title: "newer" }) })
    expect(f.view()).toEqual({ a: ["listed", "a1", "a2"] })
    // A second break drops what the connection had sent of a list that never came whole.
    await f.connection.end()
    f.connection.send(project("a"), ready, ...listed("a", chat("a3")))
    expect(f.view()).toEqual({ a: ["listed", "a3"] })
    f.reader.close()
  })

  test("a project that a new connection cannot read keeps the chats that it held", async () => {
    const f = feed()
    f.connection.send(project("a"), ready, ...listed("a", chat("a1")))
    await f.connection.end()
    f.connection.send(project("a"), ready, project("a", "unreadable"))
    expect(f.view()).toEqual({ a: ["unreadable", "a1"] })
    f.reader.close()
  })

  test("names each chat that changed, never those of a project's first list, and over a new connection only those that differ", async () => {
    const f = feed()
    const heard: (readonly FeedChatChange[])[] = []
    f.reader.subscribe((changes) => { heard.push(changes) })
    const names = () => heard.splice(0).map((changes) => changes.map(({ project: id, before, chat: { title } }) => `${id}: ${before?.title ?? "new"} -> ${title}`))
    f.connection.send(project("a"), ready, ...listed("a", chat("a1"), chat("a2")))
    expect(names()).toEqual([[]])
    // Two changes of one chat in one read are one change from what the terminal last saw.
    f.connection.send({ kind: "chat", project: "a", chat: chat("a1", { title: "first" }) }, { kind: "chat", project: "a", chat: chat("a1", { title: "second" }) }, { kind: "chat", project: "a", chat: chat("a3") })
    expect(names()).toEqual([["a: a1 -> second", "a: new -> a3"]])
    await f.connection.end()
    f.connection.send(project("a"), ready, ...listed("a", chat("a1", { title: "second" }), chat("a2", { title: "changed meanwhile" }), chat("a3")))
    expect(names()).toEqual([["a: a2 -> changed meanwhile"]])
    f.reader.close()
  })

  test("keeps the chats that need the person, and their identity while other chats change", () => {
    const f = feed()
    f.connection.send(project("a"), ready, ...listed("a", chat("asks", { question: { openedAt: 5 } }), chat("rests")))
    const needing = f.reader.projects()[0]?.needing
    expect([needing?.count, needing?.first?.id, needing?.has("asks"), needing?.has("rests")]).toEqual([1, "asks", true, false])
    expect([needing?.get("asks")?.question, needing?.get("rests")]).toEqual([{ openedAt: 5 }, undefined])
    f.connection.send({ kind: "chat", project: "a", chat: chat("rests", { working: true }) })
    expect(f.reader.projects()[0]?.needing).toBe(needing!)
    f.connection.send({ kind: "chat", project: "a", chat: chat("asks") }, { kind: "chat", project: "a", chat: chat("rests", { stopped: { ending: { kind: "completed" }, stoppedAt: 6, stopKey: "s" } }) })
    expect(f.reader.projects()[0]?.needing).toMatchObject({ count: 1, first: { id: "rests" } })
    f.connection.send({ kind: "chat.removed", project: "a", chat: "rests" })
    expect(f.reader.projects()[0]?.needing).toMatchObject({ count: 0, first: undefined })
    f.reader.close()
  })

  test("finds the next chat that needs the person after a place, also when the chat of that place needs nobody now", () => {
    const f = feed()
    const stopped = (stoppedAt: number) => ({ stopped: { ending: { kind: "completed" as const }, stoppedAt, stopKey: "s" } })
    f.connection.send(project("a"), project("b"), ready,
      ...listed("a", chat("old", stopped(3)), chat("asks", { question: { openedAt: 5 } }), chat("rests")),
      ...listed("b", chat("new", stopped(9)), chat("also", { question: { openedAt: 2 } })))
    const after = (place?: NeedingPlace) => nextNeedingChat(f.reader.projects(), place)
    const seen: string[] = []
    let place: NeedingPlace | undefined
    for (let step = 0; step < 5; step++) { const entry = after(place); place = entry?.place; seen.push(entry?.chat.id ?? "none") }
    expect(seen).toEqual(["asks", "also", "new", "old", "asks"])
    const reached = after(after()?.place)?.place
    f.connection.send({ kind: "chat", project: "b", chat: chat("also") })
    expect(after(reached)?.chat.id).toBe("new")
    f.reader.close()
  })

  // A hot path: every status change of every project runs it, with the list closed.
  test("walks no chats of a project for a change of one of them until a caller reads its list", () => {
    const f = feed()
    f.connection.send(project("a"), ready, ...listed("a", ...Array.from({ length: 1_000 }, (_, index) => chat(`a${index}`))))
    using values = spyOn(Map.prototype, "values")
    const walks = () => values.mock.contexts.filter((map) => map instanceof Map && map.size >= 1_000).length
    for (let change = 0; change < 10; change++) f.connection.send({ kind: "chat", project: "a", chat: chat("a7", { title: `change ${change}` }) })
    expect(f.reader.projects()[0]?.listedCount).toBe(1_000)
    expect(walks()).toBe(0)
    const [a] = f.reader.projects()
    expect(a?.listed.find((row) => row.id === "a7")?.title).toBe("change 9")
    expect(a?.listed).toBe(a!.listed)
    expect(walks()).toBe(1)
    f.reader.close()
  })

  test("connects again by itself with growing delays, from the first one after a connection that served, and never after close", async () => {
    const f = feed()
    await f.connection.end()
    await f.connection.end(new Error("refused"))
    const refused = f.connection
    const next = refused.end()
    await next
    expect(f.delays).toEqual([250, 500, 1_000])
    f.pass(60_000)
    await f.connection.end()
    expect(f.delays.at(-1)).toBe(250)
    // A line that this build cannot read ends the connection that sent it.
    const bad = f.connection
    bad.raw("not a line\n")
    expect(bad.signal.aborted).toBe(true)
    f.reader.close()
    expect(f.connection.signal.aborted).toBe(true)
    const count = f.connections.length
    await Bun.sleep(0)
    expect(f.connections.length).toBeLessThanOrEqual(count + 1)
  })
})
