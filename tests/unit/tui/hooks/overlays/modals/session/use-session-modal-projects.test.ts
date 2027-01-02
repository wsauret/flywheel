import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { remoteProjectStateRoot } from "../../../../../../../src/infra/platform/files/paths.js"
import { releaseLockSync, tryAcquireLockSync } from "../../../../../../../src/infra/process/locks/ownership-file-lock.js"
import { openProject, placeProject, projectsDir } from "../../../../../../../src/infra/projects/project-records.js"
import type { FeedProjectChats } from "../../../../../../../src/protocol/client/session/account-feed-reader.js"
import { encodeAccountFeedLine, createAccountFeedLineReader } from "../../../../../../../src/protocol/rpc/account-feed.js"
import type { ForgetProjectOutcome } from "../../../../../../../src/protocol/runtime/account-attach.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"
import { feedChat, feedProject } from "../../../../../../helpers/feed-projects.js"
import type { QueryAnswer } from "../../../../../../helpers/runtime-dispatch.js"
import { pressCtrl } from "../../../_session-modal-fixtures.js"
import { withList, type ProjectList } from "./_session-project-list.js"

const directory = temporaryDirectories()
const settle = async (): Promise<void> => { for (let step = 0; step < 4; step++) await Bun.sleep(1) }

const chats = (...ids: readonly string[]) => ids.map((id, index) => feedChat(id, { lastActiveAt: 1_000 - index }))
const alpha = feedProject("a", chats("a1", "a2"), { state: { kind: "open" } })
const beta = feedProject("b", chats("b1", "b2"))

describe("the Sessions list of several projects", () => {
  it.each(["drawer", "shortcut"])("converts path pins on first use from the %s, even after another project takes the path", async (first) => {
    const userDataRoot = directory("terminal-pins-")
    const root = directory("original-")
    const original = openProject(userDataRoot, root)
    const moved = placeProject(userDataRoot, original.id, directory("moved-"))
    const replacement = openProject(userDataRoot, root)
    const file = join(userDataRoot, "terminal-pins.json")
    const unknown = `chat:${join(root, "unknown")}\0abcdef012345`
    const session = "0123456789ab"
    const pin = `chat:${original.id}\0${session}`
    fs.writeFileSync(file, JSON.stringify([`chat:${root}\0${session}`, unknown]))
    const projects = [moved, replacement].map((record) => feedProject(record.id, chats(session), { root: record.root }))
    await withList({ userDataRoot, projects }, (t) => {
      if (first === "shortcut") t.hook.togglePin(original.id, session)
      t.hook.openSessionsModal()
      t.select(`${replacement.id}/${session}`)
      expect(t.keys()).toContain("ctrl+p pin")
      t.select(`${original.id}/${session}`)
      expect(t.keys()).toContain(first === "drawer" ? "ctrl+p unpin" : "ctrl+p pin")
      const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
      const expected = first === "drawer" ? [pin, unknown] : [unknown]
      expect(saved).toEqual(expect.arrayContaining(expected))
      expect(saved).toHaveLength(expected.length)
    })
  })

  it("reads unresolved and remote pins without a write lock and never transfers a remote pin to a local project", async () => {
    const userDataRoot = directory("terminal-pins-")
    const remote = remoteProjectStateRoot(userDataRoot, "runtime", "placement")
    fs.mkdirSync(remote, { recursive: true })
    const local = openProject(userDataRoot, remote)
    const file = join(userDataRoot, "terminal-pins.json")
    const unknown = directory("unknown-")
    fs.utimesSync(projectsDir(userDataRoot), 1, 1)
    const ids = [`chat:${remote}\0same`, `chat:${unknown}\0other`]
    fs.writeFileSync(file, JSON.stringify(ids))
    await withList({ userDataRoot, projects: [feedProject(remote, chats("same"))] }, (t) => {
      const lock = tryAcquireLockSync(`${file}.lock`)
      if (lock.kind === "blocked") throw new Error(lock.reason)
      try {
        t.hook.openSessionsModal()
        t.select(`${remote}/same`)
        expect(t.toasts).toEqual([])
        expect(t.keys()).toContain("ctrl+p unpin")
      } finally { releaseLockSync(lock) }
    })
    await withList({ userDataRoot, projects: [feedProject(local.id, chats("same"))] }, (t) => {
      t.hook.openSessionsModal()
      t.select(`${local.id}/same`)
      expect(t.keys()).toContain("ctrl+p pin")
      const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
      expect(saved).toEqual(ids)
      t.hook.closeSessionsModal()
      using reads = spyOn(fs, "readFileSync")
      t.hook.openSessionsModal()
      expect(reads.mock.calls.filter(([path]) => String(path).startsWith(projectsDir(userDataRoot)))).toHaveLength(0)
      t.hook.closeSessionsModal()
      const later = openProject(userDataRoot, unknown)
      // Two entries can be published within the same file system clock tick.
      fs.utimesSync(projectsDir(userDataRoot), 1, 1)
      t.setProjects([feedProject(later.id, chats("other"))])
      t.hook.openSessionsModal()
      t.select(`${later.id}/other`)
      expect(t.keys()).toContain("ctrl+p unpin")
    })
  })

  it("keeps pins by project across restarts and follows the selected chat through activity and pin changes", async () => {
    const userDataRoot = directory("terminal-pins-")
    const group = (active: boolean) => feedProject("b", [
      feedChat("new", { lastActiveAt: 90 }),
      feedChat("old", { lastActiveAt: 10, active }),
      feedChat("middle", { lastActiveAt: 50 }),
      feedChat("working", { working: true }),
      feedChat("active", { lastActiveAt: 20, active: true }),
    ])
    const other = feedProject("a", chats("new", "old"))
    await withList({ userDataRoot, projects: [other, group(false)] }, (t) => {
      t.hook.openSessionsModal()
      t.select("b/middle")
      pressCtrl(t.modals, "p")
      t.select("b/old")
      pressCtrl(t.modals, "p")
      expect(t.keys()).toContain("ctrl+p unpin")
      expect(t.selected()).toBe("b/old")
      expect(t.labels()).toEqual(["Working", "b/working", "", "b", "b/middle", "b/old", "b/active", "b/new", "", "a", "a/new", "a/old"])
      expect(t.calls).toEqual([])
    })
    await withList({ userDataRoot, projects: [other, { ...group(true), root: "/work/moved-b" }] }, (t) => {
      t.hook.openSessionsModal()
      t.select("b/old")
      expect(t.keys()).toContain("ctrl+p unpin")
      expect(t.labels().slice(-8, -4)).toEqual(["b/middle", "b/old", "b/active", "b/new"])
      t.setProjects([other, group(false)])
      expect(t.labels().slice(-8, -4)).toEqual(["b/middle", "b/old", "b/active", "b/new"])
      pressCtrl(t.modals, "p")
      expect(t.selected()).toBe("b/old")
      expect(t.labels().slice(-6, -4)).toEqual(["b/new", "b/old"])
      expect(t.keys()).toContain("ctrl+p pin")
    })
  })

  it("opens on the chat in front, and Enter opens a chat or starts one in the row's own project after the list closed", async () => {
    await withList({ projects: [beta, alpha], connected: ["a"], front: { project: "a", sessionId: "a2" } }, async (t) => {
      t.hook.openSessionsModal()
      expect(t.labels()).toEqual(["a", "a/a1", "a/a2", "", "b", "b/b1", "b/b2"])
      expect(t.selected()).toBe("a/a2")
      // The chat in front stays selected where Working takes it out of its project's group.
      t.hook.closeSessionsModal()
      t.setProjects([feedProject("b", [feedChat("b-busy", { working: true, lastActiveAt: 2_000 }), ...chats("b1", "b2")]), { ...alpha, listed: alpha.listed.map((chat) => chat.id === "a2" ? { ...chat, working: true } : chat) }])
      t.hook.openSessionsModal()
      expect(t.selected()).toBe("a/a2")
      t.select("b/b2")
      t.enter()
      expect(t.hook.isOpen()).toBe(false)
      t.hook.openSessionsModal()
      t.select("b")
      t.enter()
      expect(t.hook.isOpen()).toBe(false)
      expect(t.calls).toEqual(["open b b2", "new b"])
      // Neither needs a connection of the list's own.
      expect(t.clients.filter((id) => id === "b")).toEqual([])
    })
  })

  it("Enter on the chats that wait asks about them and keeps the list open", async () => {
    await withList({ projects: [alpha, { ...beta, waiting: { count: 2, since: 5, running: false } }] }, async (t) => {
      t.hook.openSessionsModal()
      t.select("2 sessions wait in the project folder")
      expect(t.keys()).toEqual([])
      t.enter()
      expect(t.calls).toEqual(["waiting b"])
      expect(t.hook.isOpen()).toBe(true)
    })
  })

  it.each([
    { by: "installed", says: "b is open in the installed Flywheel. Close it there, or work on it from there." },
    { by: "dev", says: "b is open in the dev Flywheel. Close it there, or work on it from there." },
    { by: "headless", says: "b is open in a headless run. Open it here when that run ends." },
    { by: "running-on-another-system", says: "b is open in a Flywheel on another system. Close it there, or work on it from there." },
  ] as const)("opens and changes nothing in a project that $by holds, says who has it, and stays open", async ({ by, says }) => {
    await withList({ projects: [alpha, { ...beta, state: { kind: "held", by } }], connected: ["a"] }, async (t) => {
      t.hook.openSessionsModal()
      for (const act of [
        () => { t.select("b/b1"); t.enter() },
        () => { t.select("b/b1"); pressCtrl(t.modals, "n") },
        () => { t.select("b"); t.enter() },
        () => { t.select("b/b1"); pressCtrl(t.modals, "t") },
        () => { t.select("b/b1"); pressCtrl(t.modals, "d") },
        () => { t.select("b/b1"); pressCtrl(t.modals, "e") },
      ]) {
        act()
        await settle()
        expect(t.toasts.splice(0)).toEqual([`warning: ${says}`])
      }
      expect(t.calls).toEqual([])
      expect([t.hook.modalConfirmDelete(), t.hook.renameState()]).toEqual([undefined, undefined])
      expect(t.hook.isOpen()).toBe(true)
    })
  })

  // Only the project's own view asks whether a holder on another system has ended (PI-INTERACTION-259).
  it("opens the view of a project that another system may have open, and runs nothing in it", async () => {
    const says = "warning: Flywheel on another system, such as a container, may have b open. Close it there. If it has ended, open a session of b to say so."
    await withList({ projects: [alpha, { ...beta, state: { kind: "held", by: "another-system" } }], connected: ["a"], forget: async () => "removed" }, async (t) => {
      t.hook.openSessionsModal()
      t.select("b")
      expect(t.keys()).toEqual([])
      for (const key of ["t", "d", "e"]) {
        t.select("b/b1")
        pressCtrl(t.modals, key)
        await settle()
        expect(t.toasts.splice(0)).toEqual([says])
      }
      expect(t.done()).toEqual([])
      t.enter()
      t.hook.openSessionsModal()
      t.select("b")
      t.enter()
      await settle()
      expect(t.done()).toEqual(["open b b1", "new b"])
      expect(t.toasts).toEqual([])
    })
  })

  it("keeps a typed title, and drops the question of a delete, when another process takes the project before the second key", async () => {
    await withList({ projects: [alpha, beta], connected: ["a"] }, async (t) => {
      t.hook.openSessionsModal()
      t.select("b/b1")
      pressCtrl(t.modals, "e")
      t.type("X")
      t.setProjects([alpha, { ...beta, state: { kind: "held", by: "installed" } }])
      t.enter()
      await settle()
      expect(t.calls).toEqual([])
      expect(t.toasts).toEqual(["warning: b is open in the installed Flywheel. Close it there, or work on it from there."])
      expect(t.hook.renameState()?.title).toBe("b1X")

      t.modals.input({ name: "escape" })
      t.setProjects([alpha, beta])
      pressCtrl(t.modals, "d")
      expect(t.hook.modalConfirmDelete()).toBeDefined()
      t.setProjects([alpha, { ...beta, state: { kind: "held", by: "installed" } }])
      pressCtrl(t.modals, "d")
      expect([t.calls.length, t.toasts.length, t.hook.modalConfirmDelete()]).toEqual([0, 2, undefined])
    })
  })

  describe("a title longer than a line", () => {
    const whole = `${"word ".repeat(64)}zebra`
    // Its 300th and last character is an ellipsis that the person typed.
    const ellipsis = `${"word ".repeat(59)}last…`
    /** The row as it comes off the wire. */
    function wired(id: string, title: string) {
      const [line] = createAccountFeedLineReader().push(new TextEncoder().encode(encodeAccountFeedLine({ kind: "chat", project: "p", chat: feedChat(id, { title }) }))).lines
      if (line?.kind !== "chat") throw new Error("no chat line")
      return line.chat
    }
    const long = (title: string) => [feedProject("a", [wired("a1", title)], { state: { kind: "open" } }), feedProject("b", [wired("b1", title)])]

    it.each([
      { project: "a", title: whole }, { project: "b", title: whole }, { project: "b", title: ellipsis },
    ])("opens for a rename at once with no call to its project, and keeps its end, in $project of which only a is connected", async ({ project, title }) => {
      await withList({ projects: long(title), connected: ["a"] }, async (t) => {
        t.hook.openSessionsModal()
        t.select(`${project}/${project}1`)
        // The search that opens with the list names the projects that it reads.
        t.clients.length = 0
        pressCtrl(t.modals, "e")
        expect(t.hook.renameState()?.title).toBe(title)
        expect(t.clients).toEqual([])
        t.type("X")
        t.enter()
        await settle()
        expect(t.calls).toEqual([`session.rename ${project} ${project}1`])
        expect(t.renames).toEqual([`${title}X`])
      })
    })

    it("matches a word at its end, also in a project that only the feed states", async () => {
      await withList({ projects: long(whole), connected: ["a"] }, (t) => {
        t.hook.openSessionsModal()
        t.hook.handleSessionFilter("zebra")
        expect(t.labels()).toEqual(expect.arrayContaining(["a/a1", "b/b1"]))
      })
    })
  })

  it("marks a chat whose delete waits for its answer, and sends that delete once", async () => {
    const answers: PromiseWithResolvers<{ ok: true } | { ok: false; error: string }>[] = []
    await withList({ projects: [alpha, beta], connected: ["a"], answer: () => { const next = Promise.withResolvers<{ ok: true } | { ok: false; error: string }>(); answers.push(next); return next.promise } }, async (t) => {
      const row = () => t.hook.sessionModalResult().rows[t.hook.modalCursor()]?.id ?? ""
      const marked = () => t.hook.deletingRows().has(row())
      t.hook.openSessionsModal()
      t.select("b/b1")
      for (let press = 0; press < 4; press++) pressCtrl(t.modals, "d")
      expect(t.calls).toEqual(["session.delete b b1"])
      expect([marked(), t.hook.modalConfirmDelete()]).toEqual([true, undefined])
      answers[0]?.resolve({ ok: false, error: "refused" })
      await settle()
      expect(marked()).toBe(false)

      pressCtrl(t.modals, "d")
      pressCtrl(t.modals, "d")
      // A list that opens again still knows the delete that it waits for.
      t.hook.closeSessionsModal()
      t.hook.openSessionsModal()
      t.select("b/b1")
      expect(marked()).toBe(true)
      answers[1]?.resolve({ ok: true })
      await settle()
      // The row stays marked until the change of the runtime takes it away.
      expect([t.selected(), marked()]).toEqual(["b/b1", true])
      t.setProjects([alpha, feedProject("b", chats("b2"))])
      expect([t.selected(), marked()]).toEqual(["b/b2", false])
      expect(t.done()).toHaveLength(3)
    })
  })

  // A sleeping project and one that another client has open are reached the same way.
  it.each([
    { state: "asleep", connected: false }, { state: "open", connected: false }, { state: "open", connected: true },
  ] as const)("acts on the chat of the selected row in its own project, $state, connected=$connected", async ({ state, connected }) => {
    const working = feedChat("busy", { working: true, control: "interrupt", active: true, lastActiveAt: 5 })
    const unread = feedChat("fresh", { unread: true, lastActiveAt: 4 })
    // The same ids live in the project in front, as after a copy of its folder.
    const projects = [feedProject("a", [working, unread, feedChat("rest")], { state: { kind: "open" } }), feedProject("b", [working, unread, feedChat("rest")], { state: { kind: state } })]
    await withList({ projects, connected: ["a", ...connected ? ["b"] : []] }, async (t) => {
      t.hook.openSessionsModal()
      t.select("b/rest")
      pressCtrl(t.modals, "d")
      expect(t.hook.modalConfirmDelete()).toBe(t.hook.sessionModalResult().rows[t.hook.modalCursor()]!.id)
      pressCtrl(t.modals, "d")
      await settle()
      expect(t.done()).toEqual(["session.delete b rest", "tab gone b rest"])
      expect(t.toasts.splice(0)).toEqual(["info: b: Session deleted: rest"])

      pressCtrl(t.modals, "e")
      for (const letter of "ed") t.modals.input({ name: letter, raw: letter, sequence: letter })
      t.enter()
      pressCtrl(t.modals, "y")
      pressCtrl(t.modals, "t")
      t.select("b/fresh")
      pressCtrl(t.modals, "t")
      t.select("b/busy")
      expect(t.keys()).toContain("ctrl+x close session")
      pressCtrl(t.modals, "x")
      await settle()
      expect(t.done()).toEqual([
        "session.rename b rest", "copy rest", "chat.mark_unread b rest", "chat.mark_read b fresh",
        connected ? "tab close b busy" : "session.close b busy",
      ])

      // The call goes out before the list ends its connections.
      if (!connected) {
        expect(t.keys()).toContain("ctrl+g interrupt")
        expect(t.keys().some((key) => key.startsWith("ctrl+r"))).toBe(false)
        pressCtrl(t.modals, "g")
        expect(t.calls).toEqual(["chat.interrupt b busy"])
        expect(t.hook.isOpen()).toBe(false)
      }
      expect(t.release).toHaveBeenCalledTimes(connected ? 0 : 1)
    })
  })

  it("names the project of an action that failed", async () => {
    await withList({ projects: [alpha, beta], connected: ["a"], answer: async () => { throw new Error("its folder is gone") } }, async (t) => {
      t.hook.openSessionsModal()
      t.select("b/b1")
      pressCtrl(t.modals, "t")
      await settle()
      expect(t.toasts).toEqual(["error: b: Mark unread failed for b1: its folder is gone"])
      expect(t.hook.isOpen()).toBe(true)
    })
  })

  it("removes a project that is asleep or could not open from its heading, and offers no such key for one in use", async () => {
    const forgotten: string[] = []
    const failed = feedProject("f", [], { state: { kind: "failed", error: "no folder" } })
    const held = feedProject("h", [], { state: { kind: "held", by: "dev" } })
    const answers = new Map<string, ForgetProjectOutcome>([["b", "removed"], ["f", "in-use"]])
    await withList({ projects: [alpha, beta, failed, held], connected: ["a"], forget: async (id) => { forgotten.push(id); return answers.get(id) ?? "unknown" } }, async (t) => {
      t.hook.openSessionsModal()
      const offered = ["a", "b", "f", "h"].map((row) => { t.select(row); return t.keys() })
      expect(offered).toEqual([[], ["ctrl+d remove project from the list"], ["ctrl+d remove project from the list"], []])
      t.select("b")
      pressCtrl(t.modals, "d")
      await settle()
      t.select("f")
      pressCtrl(t.modals, "d")
      await settle()
      expect(forgotten).toEqual(["b", "f"])
      expect(t.toasts).toEqual(["info: Removed b from the list. Add project brings it back.", "warning: f is in use, so it stays in the list"])
    })
  })

  it("starts in the highlighted project from Needs you, Working, a heading, View all, and search but not a global miss", async () => {
    const many = feedProject("b", [...chats("one", "two", "three", "four", "five", "six"), feedChat("ask", { question: { openedAt: 1 } }), feedChat("busy", { working: true })])
    await withList({ projects: [alpha, many], connected: [alpha.id, many.id],
      search: { [many.id]: async () => ({ chats: [{ sessionId: "six", entryId: "id", snippet: "[match]" }] }) },
    }, async (t) => {
      for (const [query, label] of [["", "b/ask"], ["", "b/busy"], ["", "b"], ["", "View all 8"], ["one", "b/one"], ["match", "b/six"]] as const) {
        t.hook.openSessionsModal()
        t.hook.handleSessionFilter(query)
        await settle()
        t.select(label)
        pressCtrl(t.modals, "n")
        expect(t.done()).toEqual(["new b"])
      }
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("0a1b2c3d4e5f")
      pressCtrl(t.modals, "n")
      expect(t.calls).toEqual([])
      t.hook.handleSessionFilter("")
      t.select("View all 8")
      t.enter()
      t.hook.handleSessionFilter("0a1b2c3d4e5f")
      pressCtrl(t.modals, "n")
      expect(t.calls).toEqual(["new b"])
    })
  })

  it("shows every active Recent session after the pinned ones", async () => {
    const active = chats("a", "b", "c", "d", "e", "f").map((chat) => ({ ...chat, active: true }))
    const project = (count: number) => feedProject("b", [
      feedChat("ask", { question: { openedAt: 1 }, active: true }), feedChat("busy", { working: true, active: true }),
      ...active.slice(0, count), ...chats("new", "old"),
    ])
    const other = feedProject("a", [])
    await withList({ userDataRoot: directory("drawer-size-"), projects: [other, project(6)] }, (t) => {
      t.hook.openSessionsModal()
      expect(t.labels().slice(-10)).toEqual(["b", "b/a", "b/b", "b/c", "b/d", "b/e", "b/f", "View all 10", "", "a"])
      t.select("View all 10")
      t.enter()
      expect(t.selected()).toBe("b/new")
      t.select("b/old")
      pressCtrl(t.modals, "p")
      t.modals.input({ name: "left" })
      t.setProjects([other, project(4)])
      expect(t.labels().slice(-9)).toEqual(["b", "b/old", "b/a", "b/b", "b/c", "b/d", "View all 8", "", "a"])
    })
  })

  it("focuses one project without a cutoff, keeps its pins, and restores the overview on Left", async () => {
    const many = feedProject("b", [...chats(...Array.from({ length: 299 }, (_, index) => `c${index}`)), feedChat("c299", { title: "Needle" })])
    const other = feedProject("a", [feedChat("c299", { title: "Needle", question: { openedAt: 1 } })])
    await withList({
      userDataRoot: directory("drawer-scope-"), projects: [other, many], connected: [other.id],
      search: { [many.id]: async () => ({ chats: [{ sessionId: "c280", entryId: "match", snippet: "[needle]" }] }) },
    }, async (t) => {
      t.hook.openSessionsModal()
      expect(t.labels().slice(-8)).toEqual(["b/c0", "b/c1", "b/c2", "b/c3", "b/c4", "View all 300", "", "a"])
      t.select("View all 300")
      t.enter()
      expect(t.selected()).toBe("b/c5")
      expect(t.labels()).not.toContain("Needs you")
      expect(t.labels()).toContain("b/c299")
      expect(t.clients).not.toContain(many.id)
      t.hook.handleSessionFilter("c")
      expect(t.labels().filter((label) => label.startsWith("b/"))).toHaveLength(300)
      t.clients.length = 0
      t.hook.handleSessionFilter("needle")
      await settle()
      expect(t.clients).toEqual([many.id])
      expect(t.labels()).toEqual(["Recent", "b/c299", "", "In messages", "b/c280"])
      pressCtrl(t.modals, "p")
      expect(t.keys()).toContain("ctrl+p unpin")
      t.hook.handleSessionFilter("")
      expect(t.labels().slice(0, 3)).toEqual(["Recent", "b/c299", "b/c0"])
      t.modals.input({ name: "left" })
      expect(t.selected()).toBe("View all 300")
      expect(t.labels().slice(0, 2)).toEqual(["Needs you", "a/c299"])
      t.enter()
      t.hook.handleSessionFilter("0a1b2c3d4e5f")
      t.enter()
      expect(t.calls).toEqual([])
      t.hook.handleSessionFilter("needle")
      await settle()
      t.select("b/c280")
      t.enter()
      expect(t.calls).toEqual(["open b c280 at match"])
      for (const query of ["", "needle"]) {
        t.hook.openSessionsModal()
        t.select("View all 300")
        t.enter()
        t.hook.handleSessionFilter(query)
        t.modals.input({ name: "escape" })
        expect(t.hook.isOpen()).toBe(false)
      }
    })
  })

  it("holds the cursor on its chat, by project and id, while the chat moves between groups and another project has the same id", async () => {
    const same = feedChat("same", { lastActiveAt: 5 })
    const of = (chat: typeof same) => [feedProject("a", [same, ...chats("a1")], { state: { kind: "open" } }), feedProject("b", [chat, ...chats("b1")])]
    await withList({ projects: of(same) }, (t) => {
      const place = () => [t.selected(), t.hook.sessionModalResult().rows[t.hook.modalCursor()]?.kind === "session" && t.hook.modalCursor()]
      t.hook.openSessionsModal()
      t.select("b/same")
      expect(place()).toEqual(["b/same", 6])
      for (const [change, index] of [[{ working: true }, 1], [{}, 6], [{ question: { openedAt: 9 } }, 1]] as const) {
        t.setProjects(of({ ...same, ...change }))
        expect(place()).toEqual(["b/same", index])
      }
      // A project whose folder got another name is still the same project.
      t.setProjects(of(same).map((project) => ({ ...project, root: `/work/renamed-${project.id}` })))
      expect(place()).toEqual(["b/same", 6])
    })
  })

  it("reads and groups the chats only while it is open", async () => {
    let reads = 0
    const { listed, ...rest } = alpha
    const counted = (): FeedProjectChats => ({ ...rest, get listed() { reads += 1; return listed } })
    await withList({ projects: [counted(), beta] }, (t) => {
      t.setProjects([counted(), beta])
      expect(reads).toBe(0)
      t.hook.openSessionsModal()
      expect(reads).toBeGreaterThan(0)
      t.hook.closeSessionsModal()
      const before = reads
      t.setProjects([counted(), beta])
      expect(reads).toBe(before)
    })
  })

})

describe("the search over several projects", () => {
  const hit = (sessionId: string) => ({ sessionId, entryId: `entry-${sessionId}`, snippet: "[kafka]" })
  const three = [alpha, feedProject("b", chats("b1", "b2"), { state: { kind: "open" } }), feedProject("c", chats("c1")), feedProject("empty", [])]

  it("searches the projects with a tab, each under its own heading, and a late answer moves no row of another", async () => {
    const late = Promise.withResolvers<{ chats: readonly ReturnType<typeof hit>[] }>()
    await withList({
      projects: three, connected: ["a", "b"],
      search: { "a": () => late.promise, "b": async () => ({ chats: [hit("b2"), hit("b1")] }) },
    }, async (t) => {
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("kafka")
      await settle()
      // The second project answered, and waits below the first. The highlight
      // waits for a chat, so no key does anything.
      expect([t.labels(), t.status(), t.selected()]).toEqual([["Search messages in c too"], "Searching messages…", "none"])
      expect(t.keys()).toEqual([])
      t.enter()
      expect(t.clients).not.toContain("c")
      late.resolve({ chats: [hit("a1")] })
      await settle()
      expect(t.labels()).toEqual(["In messages · a", "a/a1", "", "In messages · b", "b/b2", "b/b1", "Search messages in c too"])
      expect(t.selected()).toBe("a/a1")
      t.select("b/b1")
      t.enter()
      expect(t.calls).toEqual(["open b b1 at entry-b1"])
    })
  })

  it("adds the other projects at one row for as long as the list is open, and says once why one cannot be searched", async () => {
    let refused = 0
    await withList({
      projects: three, connected: ["a"],
      search: {
        "b": async () => ({ chats: [hit("b1")] }),
        "c": async () => { refused += 1; throw new Error("its folder is gone") },
      },
    }, async (t) => {
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("kafka")
      await settle()
      expect(t.labels()).toEqual(["Search messages in b and c too"])
      expect(t.selected()).toBe("Search messages in b and c too")
      pressCtrl(t.modals, "n")
      expect(t.calls).toEqual([])
      expect(t.clients).not.toContain("b")
      t.enter()
      expect([t.labels(), t.status()]).toEqual([[], "Searching messages…"])
      await settle()
      expect(t.labels()).toEqual(["In messages · b", "b/b1", "Try again"])
      expect(t.hook.sessionModalResult().rows.at(-1)).toMatchObject({ what: "messages in c" })
      // A longer query searches the added projects too.
      t.hook.handleSessionFilter("kafka lag")
      await settle()
      expect(refused).toBe(2)
      expect(t.toasts).toHaveLength(0)
      t.hook.closeSessionsModal()
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("kafka")
      await settle()
      expect(t.labels()).toEqual(["Search messages in b and c too"])
    })
  })

  /** Three projects that hold every message search until the test answers it. */
  async function withHeldSearches(connected: readonly string[], run: (t: ProjectList, answer: (id: string, query: string, ...found: string[]) => Promise<void>) => Promise<void>): Promise<void> {
    const waiting = new Map<string, PromiseWithResolvers<{ chats: readonly ReturnType<typeof hit>[] }>>()
    const projects = ["a", "b", "c"].map((id) => feedProject(id, [...chats(`${id}1`, `${id}2`), feedChat(`${id}-launch`, { title: `launch ${id}` })]))
    const held = (id: string): QueryAnswer<"chatSearch"> => ({ request }) => {
      if (request.query === "") return Promise.resolve({ chats: [] })
      const next = Promise.withResolvers<{ chats: readonly ReturnType<typeof hit>[] }>()
      waiting.set(`${id} ${request.query}`, next)
      return next.promise
    }
    await withList({ projects, connected, search: { "a": held("a"), "b": held("b"), "c": held("c") } }, async (t) => {
      await run(t, async (id, query, ...found) => {
        const search = waiting.get(`${id} ${query}`)
        if (search === undefined) throw new Error(`no search of ${id} for ${query}`)
        search.resolve({ chats: found.map(hit) })
        await settle()
      })
    })
  }

  it("shows an added project below the ones that already show, and says that it searches also under title matches", async () => {
    await withHeldSearches(["a", "c"], async (t, answer) => {
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("kafka")
      await settle()
      await answer("a", "kafka", "a1")
      await answer("c", "kafka", "c1")
      const shown = ["In messages · a", "a/a1", "", "In messages · c", "c/c1"]
      expect(t.labels()).toEqual([...shown, "Search messages in b too"])
      t.select("Search messages in b too")
      t.enter()
      await settle()
      expect([t.labels(), t.status()]).toEqual([shown, "Searching messages…"])
      await answer("b", "kafka", "b1")
      expect(t.labels()).toEqual([...shown, "", "In messages · b", "b/b1"])

      t.hook.handleSessionFilter("launch")
      expect(t.status()).toBe('Matches for "kafka" · Searching messages…')
      expect(t.labels().slice(1, 4).sort()).toEqual(["a/a-launch", "b/b-launch", "c/c-launch"])
    })
  })

  it.each([["a", "b"], ["b", "a"]] as const)("switches the rows of a longer query once, when %s answers before %s, and a project below them after that", async (first, second) => {
    await withHeldSearches(["a", "b", "c"], async (t, answer) => {
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("kafka")
      await settle()
      await answer("a", "kafka", "a1")
      await answer("b", "kafka", "b1")
      await answer("c", "kafka")
      const older = ["In messages · a", "a/a1", "", "In messages · b", "b/b1"]
      t.hook.handleSessionFilter("kafka lag")
      await settle()
      const newer = { a: ["a1", "a2"], b: ["b2"] } as const
      await answer("c", "kafka lag", "c1")
      await answer(first, "kafka lag", ...newer[first])
      expect([t.labels(), t.status()]).toEqual([older, 'Matches for "kafka" · Searching messages…'])
      await answer(second, "kafka lag", ...newer[second])
      expect(t.labels()).toEqual(["In messages · a", "a/a1", "a/a2", "", "In messages · b", "b/b2", "", "In messages · c", "c/c1"])
    })
  })

  it("counts more than two other projects, and leaves the text of a session id to Enter", async () => {
    await withList({ projects: [...three, feedProject("d", chats("d1")), feedProject("e", chats("e1"))], connected: ["a"] }, async (t) => {
      t.hook.openSessionsModal()
      t.hook.handleSessionFilter("kafka")
      await settle()
      expect(t.labels()).toEqual(["Search messages in 4 more projects"])
      t.hook.handleSessionFilter("0123456789ab")
      await settle()
      expect(t.labels()).toEqual([])
      t.enter()
      expect(t.calls).toEqual(["id 0123456789ab"])
    })
  })
})
