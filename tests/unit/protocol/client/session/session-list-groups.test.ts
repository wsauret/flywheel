import { describe, expect, test } from "bun:test"
import { selectNeedsYou } from "../../../../../src/protocol/client/session/needs-you.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { groupAccountSessions, groupSessionList } from "../../../../../src/protocol/client/session/session-list-groups.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"
import type { AccountFeedChat } from "../../../../../src/protocol/rpc/account-feed.js"
import type { StoppedChat, UnreadChatsView } from "../../../../../src/protocol/session/unread-protocol-types.js"

const at = (minute: number) => new Date(Date.UTC(2026, 10, 27, 12, minute)).toISOString()
const stop = (sessionId: string, stoppedAt: number): StoppedChat => ({ sessionId, ending: { kind: "completed" }, firstLine: "Done.", stoppedAt, stopKey: `answer-${sessionId}` })

interface Row { readonly id: string; readonly lastUpdated: string; readonly createdAt?: string; readonly working?: boolean }

function grouped(rows: readonly Row[], unread: UnreadChatsView | undefined, waiting: readonly string[] = []) {
  const needsYou = selectNeedsYou({ waiting: { sessions: waiting.map((sessionId, index) => ({ sessionId, openedAt: index })) }, unread, listed: rows })
  return groupSessionList({ rows, needsYou, working: (row) => row.working === true, turns: unread?.turns })
    .map((entry) => [entry.row.id, entry.group, entry.lastActiveAt])
}

describe("groupSessionList", () => {
  test("files Needs you, Working, then Recent by turn time rather than metadata changes", () => {
    const rows: Row[] = [
      { id: "recent-old", lastUpdated: at(59) },
      { id: "asks", lastUpdated: at(1), working: true },
      { id: "working-new", lastUpdated: at(2), working: true },
      { id: "stopped", lastUpdated: at(3) },
      { id: "recent-new", lastUpdated: at(4) },
      { id: "working-old", lastUpdated: at(5), working: true },
    ]
    const turns = { "recent-old": 10, asks: 50, "working-new": 40, stopped: 20, "recent-new": 30, "working-old": 35 }
    expect(grouped(rows, { stopped: [stop("stopped", 25)], unread: [], turns }, ["asks"])).toEqual([
      ["asks", "Needs you", 50],
      ["stopped", "Needs you", 25],
      ["working-new", "Working", 40],
      ["working-old", "Working", 35],
      ["recent-new", "Recent", 30],
      ["recent-old", "Recent", 10],
    ])
  })

  test("a chat with no latest turn takes its creation time, else its last change", () => {
    const rows: Row[] = [
      { id: "created", lastUpdated: at(50), createdAt: at(5) },
      { id: "changed", lastUpdated: at(20) },
      { id: "turned", lastUpdated: at(1) },
    ]
    const turnedAt = Date.parse(at(30))
    expect(grouped(rows, { stopped: [], unread: [], turns: { turned: turnedAt } })).toEqual([
      ["turned", "Recent", turnedAt],
      ["changed", "Recent", Date.parse(at(20))],
      ["created", "Recent", Date.parse(at(5))],
    ])
  })

  test("with no times, every chat is filed by its own times", () => {
    const rows: Row[] = [{ id: "asks", lastUpdated: at(1) }, { id: "busy", lastUpdated: at(2), working: true }, { id: "rest", lastUpdated: at(3) }]
    expect(grouped(rows, undefined, ["asks"])).toEqual([["asks", "Needs you", Date.parse(at(1))], ["busy", "Working", Date.parse(at(2))], ["rest", "Recent", Date.parse(at(3))]])
  })

  test("a chat moves from Working to Needs you when its turn stops unread, and to Recent when it is read", () => {
    const working: Row[] = [{ id: "chat", lastUpdated: at(1), working: true }, { id: "other", lastUpdated: at(2) }]
    expect(grouped(working, { stopped: [], unread: ["chat"], turns: { chat: 10, other: 5 } })).toEqual([["chat", "Working", 10], ["other", "Recent", 5]])
    const resting = working.map((row) => ({ ...row, working: false }))
    expect(grouped(resting, { stopped: [stop("chat", 20)], unread: [], turns: { chat: 20, other: 5 } })).toEqual([["chat", "Needs you", 20], ["other", "Recent", 5]])
    expect(grouped(resting, { stopped: [], unread: [], turns: { chat: 20, other: 5 } })).toEqual([["chat", "Recent", 20], ["other", "Recent", 5]])
  })
})

describe("groupAccountSessions", () => {
  const chat = (id: string, lastActiveAt: number, fields: Partial<AccountFeedChat> = {}): AccountFeedChat => feedChat(id, { lastActiveAt, ...fields })
  const stopped = (stoppedAt: number) => ({ stopped: { ending: { kind: "completed" }, stoppedAt, stopKey: `answer-${stoppedAt}` } }) as const
  const project = (id: string, lastUsedAt: number, listed: readonly AccountFeedChat[], root = `/work/${id}`): FeedProjectChats =>
    feedProject(id, listed, { root, lastUsedAt })
  const keysOf = (list: ReturnType<typeof groupAccountSessions>) => ({
    needsYou: list.needsYou.map((entry) => [entry.key, entry.lastActiveAt]),
    projects: list.projects.map((group) => [group.project.id, group.working.map((entry) => entry.row.id), group.recent.map((entry) => entry.row.id)]),
  })
  // Both projects hold a chat "same", as a copied project folder does.
  const alpha = project("alpha", 1, [chat("same", 10, { question: { openedAt: 50 }, ...stopped(9) }), chat("old", 20), chat("busy", 30, { working: true, unread: true }), chat("done", 5, stopped(70))])
  const beta = project("beta", 2, [chat("same", 60, { question: { openedAt: 40 } }), chat("new", 15), chat("fresh", 25), chat("ended", 6, stopped(80))])

  test("puts Needs you over all projects first, questions before stops, then the groups of each project by latest turn", () => {
    expect(keysOf(groupAccountSessions({ projects: [alpha, beta] }))).toEqual({
      needsYou: [["alpha/same", 10], ["beta/same", 60], ["beta/ended", 80], ["alpha/done", 70]],
      projects: [["alpha", ["busy"], ["old"]], ["beta", [], ["fresh", "new"]]],
    })
  })

  test("orders the projects that work first, also behind a question, each part by latest turn, then the projects with no chat by last use", () => {
    const asks = project("asks", 1, [chat("asks", 8, { working: true, question: { openedAt: 8 } })])
    const projects = [project("unused", 3, []), asks, project("older", 99, [chat("rest", 12)]), alpha, project("used", 9, []), beta]
    expect(groupAccountSessions({ projects }).projects.map((group) => group.project.id)).toEqual(["alpha", "asks", "beta", "older", "used", "unused"])
  })

  test("mixes projects by turn for Working and search without losing duplicate IDs or the active and pinned order", () => {
    const list = groupAccountSessions({
      projects: [alpha, project("front", 2, [chat("busy", 24, { working: true }), chat("newest", 80), chat("active", 2, { active: true })]), beta],
      pinned: (projectId, id) => projectId === "beta" && id === "new",
    })
    expect(list.working.map(entry => entry.key)).toEqual(["alpha/busy", "front/busy"])
    expect(list.recent.map(entry => entry.key)).toEqual(["front/active", "beta/new", "front/newest", "beta/fresh", "alpha/old"])
  })

  test("files the chats of one project as the list of that project does", () => {
    const list = groupAccountSessions({ projects: [alpha] })
    const alone = groupSessionList({
      rows: alpha.listed.map(({ id, working }) => ({ id, working, lastUpdated: at(0) })),
      needsYou: selectNeedsYou({ listed: alpha.listed, waiting: { sessions: [{ sessionId: "same", openedAt: 50 }] }, unread: { stopped: [stop("done", 70), stop("same", 9)], unread: ["busy"], turns: {} } }),
      working: (row) => row.working,
      turns: Object.fromEntries(alpha.listed.map((row) => [row.id, row.lastActiveAt])),
    })
    const flat = [...list.needsYou, ...(list.projects[0]?.working ?? []), ...(list.projects[0]?.recent ?? [])]
    expect(flat.map((entry) => [entry.row.id, entry.group, entry.lastActiveAt])).toEqual(alone.map((entry) => [entry.row.id, entry.group, entry.lastActiveAt]))
  })

  test("tells two projects of one name apart by the end of their paths", () => {
    const projects = [project("p1", 1, [], "/work/client/app"), project("p2", 1, [], "/work/server/app"), project("p3", 1, [], "/work/tool")]
    expect(groupAccountSessions({ projects }).projects.map((group) => group.path)).toEqual(["\u2026/client/app", "\u2026/server/app", undefined])
  })
})
