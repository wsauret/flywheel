import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"
import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import { countStateRequests } from "../../../../../tests/helpers/state-requests.js"
import { selectNeedsYou } from "../../../../../src/protocol/client/session/needs-you.js"
import type { SessionSummary } from "../../../client/session/view-state.js"
import { fakeSessionSummary } from "../../client-context-fixture.js"
import { accountItems, createAccountGroups, keepPlaces, listedItem, type ListItem } from "./account-items.js"

for (const size of [30, 300]) {
  test(`tool updates skip unrelated projects and selection skips hidden history (${size} chats)`, () => {
    createRoot(dispose => {
      try {
        const [pin, setPin] = createSignal(false)
        const reads = countStateRequests({
          pinned: (projectId: string, id: string) => pin() && projectId === "local" && id === "same",
          active: (index: number) => index < 3,
        })
        const local = feedProject("local", Array.from({ length: size }, (_, index) => ({
          ...feedChat(index === size - 1 ? "same" : String(index), { lastActiveAt: size - index }),
          get active() { return reads.reader.active(index) },
        })), { label: "app" })
        const other = feedChat("same")
        const remote = (step: string) => feedProject("remote", [other, feedChat("busy", { working: true, step })], { label: "app" })
        const [projects, setProjects] = createSignal([local, remote("Start")])
        const groups = createAccountGroups({ projects, pinned: reads.reader.pinned }, () => "local", () => { throw new Error("A listed project needs no catalog") })
        const browser = { groups, local: "local", previewSize: () => 2, scope: () => undefined, filter: () => "" }
        const first = accountItems(browser, undefined, "")
        const visible = first.find(item => item.key === "chat:local/0")
        const sibling = first.find(item => item.key === "chat:remote/same")?.row
        assert.ok(sibling)
        assert.ok(visible)
        assert.equal(visible.project?.label, "local · app")
        reads.take()
        for (const step of ["Read", "Write"]) {
          setProjects([local, remote(step)])
          const next = accountItems(browser, undefined, "")
          assert.equal(next[0]?.row?.session.step, step)
          assert.equal(reads.take().filter(request => request.aggregateId === "local").length, 0)
          assert.equal(next.find(item => item.key === visible.key), visible)
          assert.equal(next.find(item => item.key === "chat:remote/same")?.row, sibling)
        }
        const selected = accountItems(browser, "same", "")
        assert.deepEqual(selected.map(item => item.key), ["chat:remote/busy", "project:remote", "chat:remote/same", "project:local", "chat:local/0", "chat:local/1", "chat:local/2", "chat:local/same"])
        assert.deepEqual(selected.flatMap(item => item.kind === "project" ? [[item.key, item.more]] : []), [["project:remote", false], ["project:local", true]])
        assert.ok(reads.take().length <= 6)
        assert.equal(selected.find(item => item.key === visible.key), visible)
        setPin(true)
        assert.deepEqual(groups()?.recent.filter(entry => entry.pinned).map(entry => entry.key), ["local/same"])
        assert.equal(groups()?.recent[0]?.key, "local/same")
        setPin(false)
        assert.equal(groups()?.recent[3]?.key, "local/3")
        setProjects([local])
        assert.equal(groups()?.projects[0]?.project.label, "app")
      } finally { dispose() }
    })
  })
}

test("the attached project's own chats file like listed ones until the feed lists them, and a publication reworks only what changed", () => {
  createRoot(dispose => {
    try {
      const chat = (id: string, fields: Partial<Omit<SessionSummary, "id" | "kind">> = {}): SessionSummary => fakeSessionSummary({ id, kind: "chat", title: id, active: false, ...fields })
      const sessions = [chat("asks", { awaitingAnswer: true, step: "Which one?" }), chat("busy", { working: true, step: "Read" }), chat("a"), chat("b"), chat("c")]
      const needsYou = selectNeedsYou({ listed: sessions, waiting: { sessions: [{ sessionId: "asks", openedAt: 5 }] }, unread: undefined })
      const [catalog, setCatalog] = createSignal({ sessions, needsYou, turns: { a: 9, b: 8, c: 7 } })
      const reading = feedProject("local", [], { chats: { kind: "reading" } })
      const remote = feedProject("remote", [feedChat("old", { question: { openedAt: 2 } }), feedChat("new", { question: { openedAt: 9 } })])
      const [projects, setProjects] = createSignal([reading, remote])
      const [local, setLocal] = createSignal<string>()
      const groups = createAccountGroups({ projects, pinned: () => false }, local, catalog)
      const items = (filter = "") => accountItems({ groups, local: local(), previewSize: () => 2, scope: () => undefined }, undefined, filter)
      assert.ok(!items().some(item => item.key.startsWith("chat:local")), "a project that is not attached has no own rows")
      setLocal("local")
      const first = items()
      assert.deepEqual(first.map(item => item.key), ["chat:remote/new", "chat:local/asks", "chat:remote/old", "chat:local/busy", "project:local", "chat:local/a", "chat:local/b", "project:remote"])
      assert.equal(first[1]?.row?.session.step, "Which one?")
      const heading = first.find(item => item.key === "project:local")
      assert.deepEqual([heading?.project?.listedCount, heading?.more], [5, true])
      assert.deepEqual(items("c").map(item => item.key), ["chat:local/c"])
      setCatalog(held => ({ ...held, sessions: [...held.sessions], needsYou: { ...held.needsYou } }))
      assert.ok(items().every((item, index) => item.kind !== "chat" || item === first[index]), "an equal catalog reworks nothing")
      setCatalog(held => ({ ...held, sessions: held.sessions.map(session => session.id === "a" ? { ...session, title: "Renamed" } : session) }))
      const next = items()
      assert.equal(next.find(item => item.key === "chat:local/a")?.row?.session.title, "Renamed")
      assert.deepEqual(next.flatMap((item, index) => item.row && item.row !== first[index]?.row ? [item.key] : []), ["chat:local/a"])
      setProjects([feedProject("local", [feedChat("a", { title: "Listed" })]), remote])
      assert.deepEqual(items().flatMap(item => item.project?.id === "local" && item.row ? [item.row.session.title] : []), ["Listed"])
    } finally { dispose() }
  })
})

test("while a row's controls show, the rows stand where they stood and only what they show changes", () => {
  createRoot(dispose => {
    try {
      const chats = (prefix: string, fields: { readonly [id: string]: Partial<ReturnType<typeof feedChat>> } = {}, ids = [1, 2, 3]) =>
        ids.map(n => feedChat(`${prefix}${n}`, { lastActiveAt: (prefix === "a" ? 100 : 50) - n, ...fields[`${prefix}${n}`] }))
      const [projects, setProjects] = createSignal([feedProject("a", chats("a")), feedProject("b", chats("b"))])
      const groups = createAccountGroups({ projects, pinned: () => false }, () => undefined, () => { throw new Error("no catalog") })
      const file = () => accountItems({ groups, local: undefined, previewSize: () => 3, scope: () => undefined }, undefined, "")
      let shown: ListItem[] = file()
      const publish = (...next: ReturnType<typeof projects>) => {
        setProjects(next)
        shown = keepPlaces(shown, file(), "chat:b/b2", key => listedItem(groups(), key))
        return shown.map(item => `${item.gone ? "-" : ""}${item.key.replace(/^(chat|project):(.\/)?/, "")}`)
      }
      const order = ["a", "a1", "a2", "a3", "b", "b1", "b2", "b3"]
      assert.deepEqual(shown.map(item => item.key.replace(/^(chat|project):(.\/)?/, "")), order)
      const quiet = shown.find(item => item.key === "chat:a/a1")
      // The other project gets a newer turn and one of its chats works: it would go to the top.
      const busy = feedProject("b", chats("b", { b3: { working: true, step: "Run tests", lastActiveAt: 900 }, b1: { title: "Renamed" } }))
      assert.deepEqual(publish(projects()[0]!, busy), order)
      assert.equal(shown.at(-1)?.row?.session.step, "Run tests")
      assert.equal(shown.at(-1)?.row?.group, "Recent")
      assert.equal(shown.find(item => item.key === "chat:b/b1")?.row?.session.title, "Renamed")
      assert.ok(shown.find(item => item.key === "chat:a/a1") === quiet, "an unchanged row is not drawn again")
      // Newer chats take the last place of the preview, but the chat that held it is still listed.
      const crowded = feedProject("a", chats("a", { a4: { lastActiveAt: 999 }, a3: { title: "Old" } }, [1, 2, 3, 4]))
      assert.deepEqual(publish(crowded, busy), order, "a new chat above the open row waits")
      assert.equal(shown.find(item => item.key === "chat:a/a3")?.row?.session.title, "Old")
      // A chat that left above keeps its room. One below just leaves.
      const c = feedProject("c", [feedChat("c1", { lastActiveAt: 2000 })])
      const fewer = feedProject("b", chats("b", {}, [2, 4]))
      assert.deepEqual(publish(feedProject("a", chats("a", {}, [1, 3])), fewer, c), ["a", "a1", "-a2", "a3", "b", "-b1", "b2", "b4", "c", "c1"], "what is new comes under its own heading below the open row")
      assert.deepEqual(file().map(item => item.key.split(/[:/]/).at(-1)), ["c", "c1", "a", "a1", "a3", "b", "b2", "b4"], "the order applies once the controls close")
    } finally { dispose() }
  })
})
