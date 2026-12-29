import { afterEach, describe, expect, it } from "bun:test"
import { createEffect, createMemo, createRoot } from "solid-js"

import { groupAccountSessions } from "../../../../../src/protocol/client/session/session-list-groups.js"
import { selectNeedsYou } from "../../../../../src/protocol/client/session/needs-you.js"
import { encodeAccountFeedLine, type AccountFeedLine } from "../../../../../src/protocol/rpc/account-feed.js"
import { createTerminalChats, type TerminalFeed } from "../../../../../src/tui/shell/terminal/terminal-chats.js"
import { countNeedsYou, reportedNeeds } from "../../../../../src/tui/shell/terminal/terminal-attention.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"
import { statusView } from "../../../../helpers/runtime-views.js"
import { createSignals, session } from "../../hooks/_session-modal-fixtures.js"

const disposers: Array<() => void> = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

const stop = { sessionId: "stopped", ending: { kind: "completed" }, firstLine: "Done.", stoppedAt: 70, stopKey: "s1" } as const

/** The chats of a terminal with one connected project, "a", and the feed when the test has one. */
async function terminalChats(options: { readonly feed: boolean }) {
  let send: (...lines: readonly AccountFeedLine[]) => void = () => {}
  const opened = Promise.withResolvers<void>()
  const feed: TerminalFeed = {
    forget: async () => "unknown",
    setProjectColor: async () => {},
    look: () => { throw new Error("no look at a project in this test") },
    connect: (onData, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { resolve() }, { once: true })
      send = (...lines) => { onData(new TextEncoder().encode(lines.map(encodeAccountFeedLine).join(""))) }
      opened.resolve()
    }),
  }
  const listed = [
    session({ id: "asks", title: "Asks", lifecycleState: "active", createdAt: "2026-05-21T00:00:00.000Z" }), session({ id: "stopped", title: "Stopped", shortTitle: "Stop" }),
    session({ id: "busy", title: "Busy" }), session({ id: "rest", title: "Rest" }),
  ]
  const signals = {
    ...createSignals(), catalogReady: () => true, listedSessions: () => listed, sessionRow: (id: string) => listed.find((row) => row.id === id),
    needsYou: () => selectNeedsYou({ listed, waiting: { sessions: [{ sessionId: "asks", openedAt: 50 }] }, unread: { stopped: [stop], unread: ["busy"], turns: {} } }),
    chatTurns: () => ({ rest: 90 }),
    statusView: (id: string) => id === "busy" ? statusView("generating") : undefined,
  }
  const chats = createRoot((dispose) => {
    disposers.push(dispose)
    const connected = [{ id: "a", projectRoot: "/work/a", name: "a", view: () => ({ signals }) }]
    return createTerminalChats({ feed: options.feed ? feed : undefined, connected: () => connected, ready: () => true })
  })
  if (options.feed) await opened.promise
  return { chats, send: (...lines: readonly AccountFeedLine[]) => { send(...lines) } }
}
const line = (id: string, chats: "reading" | "listed", root = `/work/${id}`): AccountFeedLine =>
  ({ kind: "project", project: { id, root, label: id, lastUsedAt: 1, state: { kind: "asleep" }, attended: false, chats: { kind: chats } } })

describe("the chats of a terminal", () => {
  it("states the one project of a terminal on another machine as the feed would", async () => {
    const { chats } = await terminalChats({ feed: false })
    const [only, ...others] = chats.projects()
    expect(others).toEqual([])
    expect(only).toMatchObject({ root: "/work/a", label: "a", state: { kind: "open" }, chats: { kind: "listed" }, listedCount: 4 })
    expect(only?.listed).toEqual([
      { id: "asks", title: "Asks", lastActiveAt: Date.parse("2026-05-21T00:00:00.000Z"), active: true, working: false, unread: false, question: { openedAt: 50 } },
      { id: "stopped", title: "Stopped", shortTitle: "Stop", lastActiveAt: Date.parse("2026-05-22T00:00:00.000Z"), active: false, working: false, unread: false, stopped: stop },
      { id: "busy", title: "Busy", lastActiveAt: Date.parse("2026-05-22T00:00:00.000Z"), active: false, working: true, unread: true },
      { id: "rest", title: "Rest", lastActiveAt: 90, active: false, working: false, unread: false },
    ])
    const [needs, ...otherNeeds] = chats.needing()
    expect([needs?.id, needs?.needing.count, otherNeeds.length]).toEqual(["a", 2, 0])
    expect(needs?.needing.first).toEqual({ id: "asks", title: "Asks", question: { openedAt: 50 } })
    expect(["asks", "stopped", "busy"].map((id) => needs?.needing.has(id))).toEqual([true, true, false])
    expect(chats.unlisted()).toEqual(["a"])
    expect(chats.forget).toBeUndefined()
  })

  it("answers for a connected project from its connection until the feed listed it, and from the feed from then on", async () => {
    const { chats, send } = await terminalChats({ feed: true })
    expect(chats.unlisted()).toEqual(["a"])
    send(line("a", "reading", "/work/a"), line("b", "reading"), { kind: "ready" })
    expect(chats.projects().map((project) => [project.id, project.listedCount])).toEqual([["b", 0], ["a", 4]])
    expect(chats.unlisted()).toEqual(["a"])

    send(
      { kind: "chat", project: "a", chat: feedChat("asks") }, { kind: "chat", project: "a", chat: feedChat("new", { question: { openedAt: 1 } }) }, line("a", "listed", "/work/a"),
      { kind: "chat", project: "b", chat: feedChat("b1", { question: { openedAt: 2 } }) }, line("b", "listed"),
    )
    expect(chats.unlisted()).toEqual([])
    expect(chats.projects().map((project) => [project.id, project.listed.map((chat) => chat.id)])).toEqual([["a", ["asks", "new"]], ["b", ["b1"]]])
    expect(chats.needing().map(({ id, needing }) => [id, needing.count, needing.first?.id])).toEqual([["a", 1, "new"], ["b", 1, "b1"]])
  })

  // A hot path: it runs for every status change of every project, while the list is closed.
  it("does nothing beyond one chat for a status change in a project of 1,000 chats", async () => {
    const { chats, send } = await terminalChats({ feed: true })
    send(line("b", "reading"), ...Array.from({ length: 1_000 }, (_, index): AccountFeedLine => ({ kind: "chat", project: "b", chat: feedChat(`b${index}`, index === 0 ? { question: { openedAt: 1 } } : {}) })), line("b", "listed"), { kind: "ready" })
    let attentions = 0
    const heard: string[] = []
    createRoot((dispose) => {
      disposers.push(dispose)
      createEffect(() => { chats.needing(); attentions += 1 })
    })
    chats.observe((changes) => { heard.push(...changes.map((change) => change.chat.id)) })
    const before = attentions
    for (let change = 0; change < 5; change++) send({ kind: "chat", project: "b", chat: feedChat("b7", { working: change % 2 === 0 }) })
    // Each change reaches the terminal as one chat, and the chats that need the person stay as they were.
    expect(heard).toEqual(["b7", "b7", "b7", "b7", "b7"])
    expect(attentions).toBe(before)
    send({ kind: "chat", project: "b", chat: feedChat("b7", { question: { openedAt: 3 } }) })
    expect(attentions).toBe(before + 1)
  })

  // The same hot path, for a change in the chats that need the person.
  it.each([10, 1_000])("reads a bounded number of chats for a change among %d that need the person", async (size) => {
    const { chats, send } = await terminalChats({ feed: true })
    const stopped = (at: number) => ({ stopped: { ending: { kind: "completed" as const }, stoppedAt: at, stopKey: `s${at}` } })
    const stops = (id: string, at: number): AccountFeedLine => ({ kind: "chat", project: "b", chat: feedChat(id, stopped(at)) })
    // The connected project has no such chat once the feed lists it.
    send(line("a", "listed"), line("b", "reading"), ...Array.from({ length: size }, (_, index) => stops(`b${index}`, index * 2)), line("b", "listed"), { kind: "ready" })
    const attention = createRoot((dispose) => {
      disposers.push(dispose)
      return createMemo(() => ({ others: countNeedsYou(chats.needing(), { project: "b", sessionId: "b1" }), first: reportedNeeds(chats.needing()).first?.id }))
    })
    const last = `b${size - 1}`
    expect(attention()).toEqual({ others: size - 1, first: last })
    // The terminal holds these very objects, so each read of one counts.
    const read = new Set<string>()
    for (const chat of chats.projects().flatMap((project) => project.listed)) {
      for (const field of ["title", "question", "stopped"] as const) {
        const value = chat[field]
        Object.defineProperty(chat, field, { get: () => { read.add(chat.id); return value } })
      }
    }
    const reads = (change: AccountFeedLine): number => { read.clear(); send(change); return read.size }
    // A binary search over 1,000 chats reads at most ten, and a chat that moves is searched twice.
    for (const { change, others, first } of [
      { change: stops("b7", 5), others: size - 1, first: last },
      { change: stops("new", size * 2), others: size, first: "new" },
      { change: { kind: "chat.removed", project: "b", chat: "new" }, others: size - 1, first: last },
      { change: { kind: "chat", project: "b", chat: feedChat("b1") }, others: size - 1, first: last },
    ] as const) {
      expect(reads(change)).toBeLessThanOrEqual(25)
      expect(attention()).toEqual({ others, first })
    }
  })
})

it("orders the chats that need the person as the list orders Needs you, over projects and as chats change", () => {
  const stopped = (at: number, kind: "completed" | "refused" = "completed") => ({ stopped: { ending: { kind }, stoppedAt: at, stopKey: String(at) } })
  const lists = new Map([
    ["a", [feedChat("old-stop", stopped(4)), feedChat("rest"), feedChat("old-question", { question: { openedAt: 1 } }), feedChat("tie-b", stopped(6)), feedChat("tie-a", stopped(6))]],
    ["b", [feedChat("new-stop", stopped(8, "refused")), feedChat("new-question", { question: { openedAt: 2 }, ...stopped(9) })]],
  ])
  const listed = () => [...lists].map(([id, chats]) => feedProject(id, chats))
  const order = groupAccountSessions({ projects: listed() }).needsYou.map((entry) => entry.row.id)
  expect(order).toHaveLength(6)
  const inTurn: string[] = []
  for (let first = reportedNeeds(listed()).first; first !== undefined; first = reportedNeeds(listed()).first) {
    const { id } = first
    inTurn.push(id)
    for (const [project, chats] of lists) lists.set(project, chats.filter((chat) => chat.id !== id))
  }
  expect(inTurn).toEqual(order)
})

it("counts the chats that need the person without the one in front, also where another project holds its id", () => {
  const asks = feedChat("same", { question: { openedAt: 1 } })
  const projects = [feedProject("a", [asks, feedChat("rest")]), feedProject("b", [asks, feedChat("other", { question: { openedAt: 2 } })])]
  const count = (project: string, sessionId: string | undefined) => countNeedsYou(projects, { project, sessionId })
  expect([count("a", "same"), count("b", "same"), count("a", "rest"), count("a", undefined), count("c", "same")]).toEqual([2, 2, 3, 3, 3])
})
