import { describe, expect, it } from "bun:test"

import { groupAccountSessions } from "../../../../../src/protocol/client/session/session-list-groups.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import type { AccountFeedChat, KnownProjectState } from "../../../../../src/protocol/rpc/account-feed.js"
import { formatTimeAgo } from "../../../../../src/protocol/client/format.js"
import { commandRowText } from "../../../../../src/tui/modals/session-picker/picker-helpers.js"
import { chatRowId, firstHiddenChat, pickerRowsFor, shownPickerRows, type PickerRowsInput } from "../../../../../src/tui/modals/session-picker/picker-rows.js"
import type { PickerRow } from "../../../../../src/tui/modals/session-picker/picker-types.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"

const HOUR = 60 * 60_000
const NOW = 100 * 24 * HOUR
const chat = (id: string, hoursAgo: number, fields: Partial<AccountFeedChat> = {}) => feedChat(id, { lastActiveAt: NOW - hoursAgo * HOUR, ...fields })
const stopped = (hoursAgo: number, firstLine?: string): Pick<AccountFeedChat, "stopped"> => ({ stopped: { ending: { kind: "completed" }, stoppedAt: NOW - hoursAgo * HOUR, stopKey: "s", ...(firstLine === undefined ? {} : { firstLine }) } })

function rowsOf(projects: readonly FeedProjectChats[], input: Partial<Omit<PickerRowsInput, "list">> = {}) {
  return pickerRowsFor({
    list: groupAccountSessions({ projects }),
    catalogOf: () => undefined, query: "", tabRows: new Set(), ...input,
  })
}

/** One line for each row, as the list draws it: a heading, a chat with what stands at its right, or the words of the row. */
function lines(rows: readonly PickerRow[]): string[] {
  return rows.map((row) => {
    switch (row.kind) {
      case "header": return [row.label, row.path].filter(Boolean).join("  ")
      case "new": return [row.project.label, row.path, row.state].filter(Boolean).join("  ")
      case "note": return `  ${row.text}`
      case "reading": return `  reading ${row.what}`
      case "corrupt": return `  ! ${row.sessionId}`
      case "session":
      case "found": return `  ${row.chat.id} [${[row.projectName, formatTimeAgo(row.lastActiveAt, NOW)].filter(Boolean).join("  ")}]`
      default: return `  ${commandRowText(row)}`
    }
  })
}

describe("the rows of one project", () => {
  it("heads each group that has a chat, Needs you, then Working, then Recent, with a spacer between groups and no project level", () => {
    const { rows } = rowsOf([feedProject("only", [
      chat("today", 1), chat("waiting-old", 30, { question: { openedAt: 1 } }), chat("waiting-new", 2, { question: { openedAt: 2 }, active: true }),
      chat("stopped", 9, stopped(3, "All tests pass.")), chat("working", 40, { working: true }), ...Array.from({ length: 7 }, (_, index) => chat(`old-${index}`, 50 + index)),
    ])])
    expect(lines(rows)).toEqual([
      "Needs you", "  waiting-new [2h]", "  waiting-old [1d]", "  stopped [3h]", "",
      "Working", "  working [2d]", "",
      "Recent", "  today [1h]", ...Array.from({ length: 7 }, (_, index) => `  old-${index} [2d]`),
    ])
  })
})

describe("the rows of several projects", () => {
  it("shows Needs you and then Working over all projects, each row with its project, then a group for each project with its newest and View all", () => {
    const flywheel = feedProject("flywheel-dev", [chat("audit", 1), chat("slow", 3, { working: true, unread: true }), ...Array.from({ length: 6 }, (_, index) => chat(`old-${index}`, 10 + index))], { state: { kind: "open" } })
    const data = feedProject("data", [chat("zone", 2, { question: { openedAt: NOW - 2 * HOUR } }), chat("done", 5, stopped(4)), chat("rules", 72), chat("long", 6, { working: true }), chat("new", 1, { working: true })])
    expect(lines(shownPickerRows(rowsOf([data, flywheel]), undefined))).toEqual([
      "Needs you", "  zone [data  2h]", "  done [data  4h]", "",
      "Working", "  new [data  1h]", "  slow [flywheel-dev  3h]", "  long [data  6h]", "",
      "data  asleep", "  rules [3d]", "",
      "flywheel-dev", "  audit [1h]", "  old-0 [10h]", "  old-1 [11h]", "  old-2 [12h]", "  old-3 [13h]", "  View all 8",
    ])
  })

  it("keeps the heading of a project whose chats all work, counts them under View all, and lists them in the view of that project", () => {
    const busy = feedProject("busy", [chat("one", 1, { working: true }), chat("two", 2, { working: true })])
    const part = feedProject("part", [chat("three", 3, { working: true }), ...Array.from({ length: 6 }, (_, index) => chat(`old-${index}`, 10 + index))])
    const overview = rowsOf([busy, part], { tabRows: new Set([chatRowId("busy", "two")]) })
    expect(lines(shownPickerRows(overview, undefined))).toEqual([
      "Working", "  one [busy  1h]", "  two [busy  2h]", "  three [part  3h]", "",
      "busy  asleep", "",
      "part  asleep", "  old-0 [10h]", "  old-1 [11h]", "  old-2 [12h]", "  old-3 [13h]", "  old-4 [14h]", "  View all 7",
    ])
    expect(firstHiddenChat(overview, "part")).toBe(chatRowId("part", "old-5"))
    expect(lines(rowsOf([part], { scoped: true }).rows).slice(0, 5)).toEqual(["Working", "  three [3h]", "", "Recent", "  old-0 [10h]"])
  })

  it("says the state of each project, and why one has no whole list, and keeps its known chats", () => {
    const states: readonly (readonly [string, KnownProjectState, string])[] = [
      ["open", { kind: "open" }, "open"], ["asleep", { kind: "asleep" }, "asleep  asleep"], ["starting", { kind: "starting" }, "starting  starting"], ["closing", { kind: "closing" }, "closing  closing"],
      ["held-installed", { kind: "held", by: "installed" }, "held-installed  open in the installed Flywheel"], ["held-dev", { kind: "held", by: "dev" }, "held-dev  open in the dev Flywheel"],
      ["held-run", { kind: "held", by: "headless" }, "held-run  open in a headless run"], ["held-away", { kind: "held", by: "another-system" }, "held-away  may be open on another system"],
      ["held-container", { kind: "held", by: "running-on-another-system" }, "held-container  open in a Flywheel on another system"],
      ["failed", { kind: "failed", error: "its folder is gone" }, "failed  could not open"],
    ]
    const { rows } = rowsOf(states.map(([id, state], index) => feedProject(id, [chat(`${id}-chat`, 1 + index)], { state })))
    expect(lines(rows).filter((line) => line !== "" && !line.startsWith("  "))).toEqual(states.map((entry) => entry[2]))
    expect(lines(rows).slice(-3)).toEqual(["failed  could not open", "  Could not open: its folder is gone", "  failed-chat [10h]"])
    // A client that tries again and again moves nothing in the list.
    const failed = (state: KnownProjectState) => lines(rowsOf([feedProject("failed", [chat("failed-chat", 1)], { state }), feedProject("other", [])]).rows)
    expect(failed({ kind: "starting", error: "its folder is gone" })).toEqual(failed({ kind: "failed", error: "its folder is gone" }))

    expect(lines(rowsOf([
      feedProject("unread", [chat("kept", 1)], { chats: { kind: "unreadable", reason: "its history is locked" } }),
      feedProject("first", [], { chats: { kind: "reading" }, lastUsedAt: 2 }),
      feedProject("empty", []),
      feedProject("again", [chat("held", 2)], { chats: { kind: "reading" } }),
    ]).rows)).toEqual([
      "unread  asleep", "  Its sessions cannot be read: its history is locked", "  kept [1h]", "",
      "again  asleep", "  held [2h]", "",
      "first  asleep", "  Reading sessions…", "",
      "empty  asleep",
    ])
  })

  it("has one row for the chats that wait in the project's folder, after its listed chats, also in a list of one project", () => {
    const waiting = (count?: number) => ({ waiting: { ...(count === undefined ? {} : { count }), since: 1, running: false } })
    expect(lines(rowsOf([feedProject("a", [chat("one", 1)], waiting(3)), feedProject("b", [], waiting(1)), feedProject("c", [], waiting(0)), feedProject("d", [], waiting())]).rows)).toEqual([
      "a  asleep", "  one [1h]", "  3 sessions wait in the project folder", "",
      "b  asleep", "  1 session waits in the project folder", "",
      "c  asleep", "",
      "d  asleep", "  Some sessions may wait in the project folder",
    ])
    expect(lines(rowsOf([feedProject("only", [chat("one", 1)], waiting(3))]).rows)).toEqual(["Recent", "  one [1h]", "", "  3 sessions wait in the project folder"])
    expect(lines(rowsOf([feedProject("a", [], waiting(3)), feedProject("b", [])], { query: "chats" }).rows)).toEqual([])
  })

  it("tells two projects of one name apart, and two chats of one id by their project", () => {
    const copies = [feedProject("p1", [chat("same", 1)], { root: "/work/client/app" }), feedProject("p2", [chat("same", 2)], { root: "/work/server/app" })]
    const { rows } = rowsOf(copies)
    expect(lines(rows)).toEqual(["app  …/client/app  asleep", "  same [1h]", "", "app  …/server/app  asleep", "  same [2h]"])
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length)

    // Where no heading names the project, the row does, by the same path.
    const asking = copies.map((copy) => ({ ...copy, listed: copy.listed.map((listed) => ({ ...listed, question: { openedAt: 1 } })) }))
    expect(lines(rowsOf(asking).rows).slice(0, 3)).toEqual(["Needs you", "  same […/client/app  1h]", "  same […/server/app  2h]"])
    const working = copies.map((copy) => ({ ...copy, listed: copy.listed.map((listed) => ({ ...listed, working: true })) }))
    expect(lines(rowsOf(working).rows).slice(0, 3)).toEqual(["Working", "  same […/client/app  1h]", "  same […/server/app  2h]"])
    expect(lines(rowsOf(copies, { query: "same" }).rows)).toEqual(["Recent", "  same […/client/app  1h]", "  same […/server/app  2h]"])
    expect(lines(rowsOf(working, { query: "same" }).rows)).toEqual(["Working", "  same […/client/app  1h]", "  same […/server/app  2h]"])
  })

  it("ends a group with the unreadable sessions of its connected project, and gives its chats their catalog rows", () => {
    const list = [feedProject("a", [chat("one", 1)]), feedProject("b", [chat("two", 2)])]
    const { rows } = rowsOf(list, { catalogOf: (id) => id === "a" ? { rows: new Map(), errors: [{ sessionId: "broken", scope: "metadata", reason: "bad fact" }, { sessionId: "one", scope: "output", reason: "no output" }] } : undefined })
    expect(lines(rows).slice(0, 4)).toEqual(["a  asleep", "  one [1h]", "  ! broken", ""])
  })

  it("keeps a chat with a tab and the selected chat past the limit, and names the first hidden chat", () => {
    const many = feedProject("many", Array.from({ length: 250 }, (_, index) => chat(`c${index}`, index)))
    const other = feedProject("other", [chat("x", 500)])
    const shownChats = (rows: readonly PickerRow[]) => rows.flatMap((row) => row.kind === "session" && row.project.id === "many" ? [row.chat.id] : row.kind === "more" ? [commandRowText(row)] : [])
    const first = rowsOf([many, other], { tabRows: new Set([chatRowId("many", "c9")]) })
    expect(shownChats(shownPickerRows(first, undefined))).toEqual(["c0", "c1", "c2", "c3", "c4", "c9", "View all 250"])
    // The selection holds its chat while newer chats push it past the limit.
    expect(shownChats(shownPickerRows(first, chatRowId("many", "c7")))).toEqual(["c0", "c1", "c2", "c3", "c4", "c7", "c9", "View all 250"])
    expect(firstHiddenChat(first, "many")).toBe(chatRowId("many", "c5"))
  })

  it("shows every pinned chat first, also past the limit, and then the active ones", () => {
    const many = feedProject("many", [chat("active", 1, { active: true }), ...Array.from({ length: 9 }, (_, index) => chat(`c${index}`, 2 + index))])
    const list = groupAccountSessions({ projects: [many, feedProject("other", [])], pinned: (_project, id) => /c[3-8]/.test(id) })
    expect(lines(shownPickerRows(pickerRowsFor({ list, catalogOf: () => undefined, query: "", tabRows: new Set() }), undefined)).slice(1, 9))
      .toEqual(["  c3 [5h]", "  c4 [6h]", "  c5 [7h]", "  c6 [8h]", "  c7 [9h]", "  c8 [10h]", "  active [1h]", "  View all 10"])
  })

  it("matches titles, short titles and ids of every project at once, past the limit, with group headings and each project named", () => {
    const projects = [
      feedProject("a", [...Array.from({ length: 8 }, (_, index) => chat(`a${index}`, 1 + index)), chat("a-old", 90, { title: "Kafka lag" })]),
      feedProject("b", [chat("b1", 1, { title: "Other", shortTitle: "Kafka" }), chat("kafka-id", 2, { title: "Named by id" }), chat("asks", 3, { title: "Kafka?", question: { openedAt: 1 } })]),
    ]
    expect(lines(rowsOf(projects, { query: "kaf" }).rows)).toEqual(["Needs you", "  asks [b  3h]", "", "Recent", "  b1 [b  1h]", "  kafka-id [b  2h]", "  a-old [a  4d]"])
    expect(lines(rowsOf([projects[0]!], { query: "kaf" }).rows)).toEqual(["Recent", "  a-old [4d]"])
    const busy = feedProject("busy", Array.from({ length: 200 }, (_, index) => chat(`busy-${index}`, 1, { title: "Kafka", working: true })))
    const capped = rowsOf([...projects, busy], { query: "kaf" })
    expect(lines(shownPickerRows(capped, undefined))).not.toContain("Recent")
    expect(lines(shownPickerRows(capped, chatRowId("a", "a-old"))).slice(-2)).toEqual(["Recent", "  a-old [a  4d]"])
  })
})
