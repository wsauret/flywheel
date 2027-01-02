import { afterEach, describe, expect, test } from "bun:test"
import { heapStats } from "bun:jsc"
import { mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import { canonicalDirectory } from "../../../../../../src/infra/platform/files/directory-authorities.js"
import { createAccountProjectRegistry } from "../../../../../../src/orchestration/app-service/account/account-project-registry.js"
import { createProjectStates } from "../../../../../../src/orchestration/app-service/account/known/project-states.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { createAccountFeed } from "../../../../../../src/orchestration/app-service/account/connections/account-feed.js"
import type { ProjectSlot } from "../../../../../../src/orchestration/app-service/account/account-service.js"
import { OpenProject } from "./open-project.js"
import type { ProjectReading, ProjectStates } from "../../../../../../src/orchestration/app-service/account/known/project-states.js"
import type { ClosedChatsAnswer, ClosedChatsRequest } from "../../../../../../src/protocol/rpc/closed-chats-schemas.js"
import { createAccountFeedLineReader, type AccountFeedChat, type AccountFeedLine } from "../../../../../../src/protocol/rpc/account-feed.js"
import type { ProjectHolder } from "../../../../../../src/protocol/runtime/project-holder.js"
import { accountAt, projectAt, temporaryDirectories } from "../../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

const chat = (id: string, fields: Partial<AccountFeedChat> = {}): AccountFeedChat => ({ id, title: id, lastActiveAt: 1, active: false, working: false, unread: false, ...fields })
const stopped = (stopKey: string) => ({ ending: { kind: "completed" }, stoppedAt: 5, stopKey }) as const

function harness(...ids: string[]) {
  const asleep = (id: string): ProjectReading => ({ id: projectAt(id), projectRoot: `/work/${id}`, label: id, lastUsedAt: 1, state: { kind: "asleep" } })
  let known = ids.map(asleep)
  const slots = new Map<string, ProjectSlot<OpenProject>>()
  const watchers = new Set<(id: ProjectReading["id"]) => void>()
  const requests: (readonly ClosedChatsRequest[])[] = []
  const released: string[] = []
  const closed = new Map<string, (request: ClosedChatsRequest) => ClosedChatsAnswer["chats"] | undefined>()
  /** The other process that has each project open now. */
  const holders = new Map<string, ProjectHolder>()
  let checks: PromiseWithResolvers<void> | undefined
  let holderReads = 0
  const stateOf = (id: string, holderOf = (root: string) => { holderReads += 1; return holders.get(root) }): ProjectReading["state"] => {
    const slot = slots.get(id)
    if (slot?.state === "open" || slot?.state === "closing") return { kind: slot.state }
    if (slot?.state === "opening") return { kind: "starting" }
    if (slot?.state === "failed") return { kind: "failed", error: String(slot.error) }
    const by = holderOf(`/work/${id}`)
    return by === undefined ? { kind: "asleep" } : { kind: "held", by }
  }
  const now = (project: ProjectReading, holderOf?: (root: string) => ProjectHolder | undefined): ProjectReading => ({ ...project, state: stateOf(project.id, holderOf) })
  const changed = async (id: string): Promise<void> => {
    for (const watcher of watchers) watcher(projectAt(id))
    // Not a timer: one takes at least 1.5 ms on Windows, and a memory test makes thousands of changes.
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
  const registry = countStateRequests<Pick<ProjectStates, "list" | "read" | "watch">>({
    list: (holderOf) => known.map((project) => now(project, holderOf)),
    read(id, holderOf) { const project = known.find((candidate) => candidate.id === id); return project && now(project, holderOf) },
    watch(listener) { watchers.add(listener); return () => { watchers.delete(listener) } },
  })
  const feed = createAccountFeed<OpenProject>({
    known: registry.reader,
    service: { project: (id) => slots.get(id) },
    follow: (project, options) => project.follow(options),
    closedProjects: {
      async read(asked) {
        if (checks) await checks.promise
        requests.push(asked)
        return asked.flatMap((request) => {
          const { projectRoot } = request
          const holder = holders.get(projectRoot)
          const chats = closed.get(projectRoot)?.(request) ?? { kind: "same" }
          return chats.kind === "same" && holder === request.holder ? [] : [{ projectRoot, ...(holder === undefined ? {} : { holder }), chats }]
        })
      },
      async release(projectRoot) { released.push(projectRoot) },
    },
    checkIntervalMs: 5,
  })
  feeds.add(feed)
  return {
    feed, requests, released, watchers, closed, holders, registry,
    get holderReads() { return holderReads },
    /** The checks of the closed projects wait until `resumeChecks`, which resolves once two more ran. */
    pauseChecks() { checks = Promise.withResolvers() },
    async resumeChecks() {
      const ran = requests.length
      checks?.resolve()
      checks = undefined
      while (requests.length < ran + 3) await Bun.sleep(1)
    },
    /** The record of a project changed, as after a use. */
    changed,
    color(id: string, colorSlot: number) {
      known = known.map((project) => project.id === id ? { ...project, colorSlot } : project)
      return changed(id)
    },
    /** The project's folder is at another path now. */
    move(id: string, projectRoot: string) {
      known = known.map((project) => project.id === id ? { ...project, projectRoot } : project)
      return changed(id)
    },
    slot(id: string, slot: ProjectSlot<OpenProject> | undefined) {
      if (slot === undefined) slots.delete(id)
      else slots.set(id, slot)
      for (const watcher of watchers) watcher(projectAt(id))
    },
    add(id: string) {
      known = [...known, asleep(id)]
      return changed(id)
    },
    forget(id: string) {
      known = known.filter((project) => project.id !== id)
      return changed(id)
    },
    /** One client. While `paused`, a write waits as it does for a slow one. */
    client(serve = feed.serve) {
      const lines: AccountFeedLine[] = []
      const reader = createAccountFeedLineReader()
      const closing = new AbortController()
      let gate: PromiseWithResolvers<void> | undefined
      let moved = Promise.withResolvers<void>()
      const done = serve(async (bytes) => {
        await gate?.promise
        lines.push(...reader.push(bytes).lines)
        moved.resolve()
        moved = Promise.withResolvers<void>()
      }, closing.signal)
      return {
        lines, done,
        close: async () => { closing.abort(); gate?.resolve(); await done },
        pause() { gate = Promise.withResolvers<void>() },
        resume() { gate?.resolve(); gate = undefined },
        /** Takes the lines sent so far once `count` have arrived. */
        async take(count: number) {
          while (lines.length < count) await moved.promise
          return lines.splice(0)
        },
      }
    },
  }
}

/** A short name of a line: what it says of which row. */
function said(line: AccountFeedLine): string {
  switch (line.kind) {
    case "ready": return "ready"
    case "project": return `${line.project.id} ${line.project.state.kind === "held" ? `held(${line.project.state.by})` : line.project.state.kind} ${line.project.chats.kind}`
    case "project.removed": return `-${line.project}`
    case "chat": return `${line.project}/${line.chat.id} ${line.chat.title}`
    case "chat.removed": return `-${line.project}/${line.chat}`
  }
}
const whole = (rows: readonly AccountFeedChat[], version = "v1"): ClosedChatsAnswer["chats"] => ({ kind: "whole", version, position: 30, rows })
const once = (answer: ClosedChatsAnswer["chats"]) => (request: ClosedChatsRequest) => request.version === undefined ? answer : undefined

const feeds = new Set<ReturnType<typeof createAccountFeed>>()
afterEach(async () => {
  for (const feed of feeds) await feed.dispose()
  feeds.clear()
})

describe("the account feed", () => {
  test("names every project, says ready, then lists each project as its chats arrive, and serves a later client at once", async () => {
    const h = harness("a", "b")
    const a = new OpenProject([chat("a1"), chat("a2")])
    const b = new OpenProject([chat("b1")], false)
    h.slot("a", { state: "open", runtime: a })
    h.slot("b", { state: "open", runtime: b })
    const first = h.client()
    expect((await first.take(6)).map(said)).toEqual(["a open reading", "b open reading", "ready", "a/a1 a1", "a/a2 a2", "a open listed"])
    b.loaded.resolve()
    expect((await first.take(2)).map(said)).toEqual(["b/b1 b1", "b open listed"])
    const second = h.client()
    expect((await second.take(8)).map(said)).toEqual(["a open reading", "b open reading", "ready", "a/a1 a1", "a/a2 a2", "a open listed", "b/b1 b1", "b open listed"])
    expect([a.followers, b.followers]).toEqual([1, 1])
    await first.close()
    expect(a.followers).toBe(1)
    await second.close()
    expect([a.followers, b.followers, h.watchers.size]).toEqual([1, 1, 1])
    a.set(chat("a1", { title: "new" }))
    b.remove("b1")
    const again = h.client()
    expect((await again.take(7)).map(said)).toEqual(["a open reading", "b open reading", "ready", "a/a1 new", "a/a2 a2", "a open listed", "b open listed"])
    expect([a.reads, b.reads]).toEqual([3, 2])
    await h.feed.dispose()
    await again.done
    expect([a.followers, b.followers, h.watchers.size]).toEqual([0, 0, 0])
  })

  test("waiting chats of two projects each send their own words, and a change of one sends one line", async () => {
    const h = harness("a", "b")
    const a = new OpenProject([chat("same", { working: true, step: "2 agents: Reading the watcher tests" })])
    const b = new OpenProject([chat("same", { working: true, step: "1 command: Run the unit tests" })])
    h.slot("a", { state: "open", runtime: a })
    h.slot("b", { state: "open", runtime: b })
    const web = h.client(h.feed.serveWeb)
    const steps = (lines: readonly AccountFeedLine[]) => lines.flatMap((line) => line.kind === "chat" ? [[line.project, line.chat.step]] : [])
    expect(steps(await web.take(7))).toEqual([["a", "2 agents: Reading the watcher tests"], ["b", "1 command: Run the unit tests"]])
    a.set(chat("same", { working: true, step: "2 agents: Running the feed tests" }))
    await Bun.sleep(5)
    expect(steps(web.lines)).toEqual([["a", "2 agents: Running the feed tests"]])
    await web.close()
  })

  test("web readers share staged rows without host paths or failure details, and remove by the original placement", async () => {
    const h = harness("one", "two", "unknown")
    await h.color("one", 0)
    const open = new OpenProject([chat("same", { working: true, step: "Run tests", error: true })])
    h.slot("one", { state: "open", runtime: open })
    h.slot("two", { state: "failed", error: "private failure at /work/two" })
    h.closed.set("/work/two", () => ({ kind: "unreadable", reason: "private store" }))
    const local = h.client(h.feed.serveWeb)
    const initial = await local.take(7)
    expect(initial.map(said)).toContain("two failed unreadable")
    expect(JSON.stringify(initial)).not.toContain("/work/")
    expect(JSON.stringify(initial)).not.toContain("private")
    const aliases = new Map([["one", "first"], ["two", "second"]])
    let wire = ""
    const phone = h.client((write, closed) => h.feed.serveWeb(async (bytes) => {
      wire += new TextDecoder().decode(bytes)
      await write(bytes)
    }, closed, (id) => aliases.get(id)))
    const snapshot = await phone.take(5)
    expect(snapshot.map(said)).toEqual(["first open reading", "second failed unreadable", "ready", "first/same same", "first open listed"])
    expect(snapshot[0]).toMatchObject({ project: { root: "", colorSlot: 0 } })
    await h.color("one", 8)
    expect(phone.lines.splice(0)).toMatchObject([{ project: { id: "first", colorSlot: 8 } }])
    expect(local.lines.splice(0)).toMatchObject([{ project: { id: "one", colorSlot: 8 } }])
    expect(snapshot[3]).toMatchObject({ chat: { step: "Run tests", error: true } })
    expect(open.followers).toBe(1)
    aliases.clear()
    open.set(chat("same", { title: "long".repeat(5000) }))
    expect((await phone.take(1))[0]).toMatchObject({ project: "first", chat: { title: "long".repeat(5000) } })
    open.remove("same")
    expect((await phone.take(1)).map(said)).toEqual(["-first/same"])
    h.closed.set("/work/renamed", once(whole([chat("same")])))
    await h.move("two", "/work/renamed")
    expect((await phone.take(3)).map(said)).toEqual(["second failed reading", "second/same same", "second failed listed"])
    await h.forget("two")
    expect((await phone.take(1)).map(said)).toEqual(["-second"])
    expect(wire).not.toMatch(/\/work\/|private|unknown/)
    await phone.close()
    await local.close()
  })

  test("web rows hide roots across title fragments and paths in generated excerpts without changing terminal rows", async () => {
    const h = harness("one")
    const prefix = "a".repeat(4093) + " "
    const original = chat("chat", {
      title: prefix + "/work/one: /help and src/app.ts",
      shortTitle: "Fix /work/one",
      working: true, step: "Read /work/one/src/a.ts and /tmp/other/file",
    })
    const open = new OpenProject([original])
    h.slot("one", { state: "open", runtime: open })
    const terminal = h.client()
    const browser = h.client(h.feed.serveWeb)
    const phone = h.client((write, closed) => h.feed.serveWeb(write, closed, () => "alias"))
    expect((await terminal.take(4))[2]).toMatchObject({ chat: original })
    for (const client of [browser, phone]) {
      expect((await client.take(4))[2]).toMatchObject({ chat: {
        title: prefix + ".: /help and src/app.ts", shortTitle: "Fix .",
        step: "Read ./src/a.ts and [path]",
      } })
    }
    const question = chat("chat", {
      title: "API routes /users/me and /help",
      question: { openedAt: 5, line: "Compare /work/one/a.ts with https://example.com/a/b?" },
    })
    open.set(question)
    expect((await terminal.take(1))[0]).toMatchObject({ chat: question })
    for (const client of [browser, phone]) {
      expect((await client.take(1))[0]).toMatchObject({ chat: {
        title: question.title, question: { line: "Compare ./a.ts with https://example.com/a/b?" },
      } })
    }
    const done = chat("chat", {
      stopped: { ...stopped("s1"), firstLine: "Wrote C:\\Users\\me\\file and /home/me/output, ~/notes/a.txt and file:///Users/me/b.txt; see https://example.com/a/b" },
    })
    open.set(done)
    expect((await terminal.take(1))[0]).toMatchObject({ chat: done })
    for (const client of [browser, phone]) {
      expect((await client.take(1))[0]).toMatchObject({ chat: { stopped: { firstLine: "Wrote [path] and [path], [path] and [path]; see https://example.com/a/b" } } })
    }
    await Promise.all([terminal.close(), browser.close(), phone.close()])
  })

  test.each([[2, 1], [200, 12]])("one change sends one line and reads one row with %d chats and %d projects, and an equal row sends none", async (chats, projects) => {
    const ids = Array.from({ length: projects }, (_, index) => `p${index}`)
    const h = harness(...ids)
    const open = ids.map((id) => {
      const project = new OpenProject(Array.from({ length: chats }, (_, index) => chat(`c${index}`)))
      h.slot(id, { state: "open", runtime: project })
      return project
    })
    const client = h.client()
    const other = h.client()
    await client.take(projects * (chats + 2) + 1)
    await other.take(projects * (chats + 2) + 1)
    expect(h.registry.take().filter((call) => call.method === "list")).toHaveLength(1)
    await other.close()
    for (const project of open) project.reads = 0
    open[0]?.set(chat("c1"))
    open[0]?.set(chat("c1", { title: "renamed" }))
    expect((await client.take(1)).map(said)).toEqual(["p0/c1 renamed"])
    open[0]?.remove("c1")
    expect((await client.take(1)).map(said)).toEqual(["-p0/c1"])
    expect(open.reduce((total, project) => total + project.reads, 0)).toBe(3)
    expect(h.registry.take()).toEqual([])
    expect(h.requests).toEqual([])
    await client.close()
  })

  test("says whether a client is attached to each open project, once for each change, and hears no project that it follows no more", async () => {
    const h = harness("a", "b")
    const a = new OpenProject([])
    const leave = a.runtime.holdClient()
    h.slot("a", { state: "open", runtime: a })
    const client = h.client()
    const attended = (lines: readonly AccountFeedLine[]) => lines.flatMap((line) => line.kind === "project" ? [`${line.project.id} ${line.project.attended}`] : [])
    expect(attended(await client.take(4))).toEqual(["a true", "b false", "a true"])
    a.runtime.holdClient()()
    // The service keeps the project held for the return of the client that leaves.
    a.runtime.holdIfOpen()
    leave()
    expect(attended(await client.take(1))).toEqual(["a false"])
    expect(a.runtime.held()).toBe(true)
    a.runtime.holdClient()
    expect(attended(await client.take(1))).toEqual(["a true"])
    // A project that closes has no client, and its runtime tells no one.
    h.slot("a", undefined)
    expect(attended(await client.take(1))).toEqual(["a false"])
    expect(a.attendedWatchers).toBe(0)
    const again = new OpenProject([])
    h.slot("a", { state: "open", runtime: again })
    expect(again.attendedWatchers).toBe(1)
    await client.close()
    expect(again.attendedWatchers).toBe(1)
    await h.feed.dispose()
    expect(again.attendedWatchers).toBe(0)
  })

  test("a slow client gets only the newest value of each row, and nothing for a row that came and went", async () => {
    const h = harness("a")
    const a = new OpenProject([chat("a1"), chat("a2")])
    h.slot("a", { state: "open", runtime: a })
    const client = h.client()
    await client.take(5)
    client.pause()
    a.set(chat("a1", { title: "0" }))
    await Bun.sleep(0)
    for (let index = 1; index <= 500; index += 1) a.set(chat("a1", { title: String(index) }))
    a.set(chat("brief"))
    a.remove("brief")
    a.remove("a2")
    client.resume()
    expect((await client.take(3)).map(said)).toEqual(["a/a1 0", "a/a1 500", "-a/a2"])
    await client.close()
  })

  test("a slow client keeps nothing of the chats and projects that came and went while its write waits", async () => {
    const h = harness("a")
    const a = new OpenProject([chat("a1")])
    h.slot("a", { state: "open", runtime: a })
    const client = h.client()
    await client.take(4)
    client.pause()
    a.set(chat("a1", { title: "waits" }))
    await Bun.sleep(0)
    const comeAndGo = async (count: number): Promise<number> => {
      Bun.gc(true)
      const before = heapStats().heapSize
      for (let index = 0; index < count; index += 1) { a.set(chat(`brief-${index}`)); a.remove(`brief-${index}`) }
      for (let index = 0; index < count / 10; index += 1) { await h.add(`p${index}`); await h.forget(`p${index}`) }
      // What the harness itself keeps of them.
      h.registry.take()
      h.requests.length = 0
      h.released.length = 0
      Bun.gc(true)
      return (heapStats().heapSize - before) / count
    }
    // The first round also pays for what the runtime keeps once. Code that the runtime compiles during a later round
    // only adds to it, and what the feed keeps adds to each round, so the lowest round is what the feed keeps.
    await comeAndGo(5_000)
    expect(Math.min(await comeAndGo(5_000), await comeAndGo(5_000), await comeAndGo(5_000))).toBeLessThan(20)
    client.resume()
    expect((await client.take(1)).map(said)).toEqual(["a/a1 waits"])
    a.remove("a1")
    expect((await client.take(1)).map(said)).toEqual(["-a/a1"])
    await client.close()
  })

  test("the rows stay while a project closes and opens, and only the ones that differ are sent", async () => {
    const h = harness("a")
    h.closed.set("/work/a", once(whole([chat("same"), chat("moves"), chat("goes")])))
    const client = h.client()
    expect((await client.take(6)).map(said)).toEqual(["a asleep reading", "ready", "a/same same", "a/moves moves", "a/goes goes", "a asleep listed"])
    const a = new OpenProject([chat("same"), chat("moves", { title: "moved" }), chat("new")], false)
    h.slot("a", { state: "opening", opening: Promise.resolve(a) })
    expect((await client.take(1)).map(said)).toEqual(["a starting listed"])
    expect(h.released).toEqual(["/work/a"])
    h.slot("a", { state: "open", runtime: a })
    expect((await client.take(1)).map(said)).toEqual(["a open listed"])
    a.loaded.resolve()
    expect((await client.take(3)).map(said).toSorted()).toEqual(["-a/goes", "a/moves moved", "a/new new"])
    // The open project starts from what the closed read covered, and the next closed read from what the open one covered.
    expect(a.announceAfter).toBe(30)
    h.requests.length = 0
    h.closed.set("/work/a", once(whole([chat("same"), chat("moves", { title: "moved" }), chat("new")], "v2")))
    h.slot("a", undefined)
    expect((await client.take(1)).map(said)).toEqual(["a asleep listed"])
    while (h.requests.length < 2) await Bun.sleep(1)
    expect(h.requests[0]).toEqual([{ id: "a", projectRoot: "/work/a", position: 40 }])
    expect(client.lines).toEqual([])
    await client.close()
  })

  test("a closed project that cannot be read keeps its rows and says why, is listed again once it can, and one whose read goes on delays no other", async () => {
    const h = harness("large", "small")
    let reads = 0
    h.closed.set("/work/large", () => (reads += 1) < 3 ? { kind: "reading" } : reads === 3 ? whole([chat("l1")]) : { kind: "unreadable", reason: "a newer release" })
    h.closed.set("/work/small", once(whole([chat("s1")])))
    const client = h.client()
    expect((await client.take(8)).map(said)).toEqual([
      "large asleep reading", "small asleep reading", "ready",
      "small/s1 s1", "small asleep listed", "large/l1 l1", "large asleep listed", "large asleep unreadable",
    ])
    // A project that could not be read on first discovery still sends its first baseline later.
    h.closed.set("/work/new", () => ({ kind: "unreadable", reason: "busy" }))
    await h.add("new")
    expect((await client.take(2)).map(said)).toEqual(["new asleep reading", "new asleep unreadable"])
    h.closed.set("/work/new", once(whole([chat("n1")])))
    await h.resumeChecks()
    expect(client.lines.splice(0).map(said)).toEqual(["new asleep reading", "new/n1 n1", "new asleep listed"])
    await h.forget("new")
    await client.take(1)
    const late = h.client()
    await h.resumeChecks()
    expect(late.lines.splice(0).map(said)).toEqual(["large asleep unreadable", "small asleep reading", "ready", "small/s1 s1", "small asleep listed"])
    // The list did not change meanwhile, so only a caller that names no version gets it.
    h.closed.set("/work/large", once(whole([chat("l1")])))
    expect((await client.take(1)).map(said)).toEqual(["large asleep listed"])
    expect((await late.take(3)).map(said)).toEqual(["large asleep reading", "large/l1 l1", "large asleep listed"])
    await late.close()
    await client.close()
  })

  test("a closed project is held as its last check found it, whatever the list of the projects sees between two checks", async () => {
    const h = harness("a")
    h.closed.set("/work/a", once(whole([])))
    const client = h.client()
    expect((await client.take(3)).map(said)).toEqual(["a asleep reading", "ready", "a asleep listed"])
    // A short run comes and goes between two checks.
    h.pauseChecks()
    h.holders.set("/work/a", "headless")
    await h.changed("a")
    h.holders.delete("/work/a")
    await h.resumeChecks()
    expect(client.lines.map(said)).toEqual([])
    h.holders.set("/work/a", "headless")
    expect((await client.take(1)).map(said)).toEqual(["a held(headless) listed"])
    // One run follows another between two checks.
    h.pauseChecks()
    h.holders.delete("/work/a")
    await h.changed("a")
    h.holders.set("/work/a", "headless")
    await h.resumeChecks()
    expect(client.lines.map(said)).toEqual([])
    h.holders.delete("/work/a")
    expect((await client.take(1)).map(said)).toEqual(["a asleep listed"])
    await client.close()
  })

  test("a removed project leaves every client with one line, and its chats need none", async () => {
    const h = harness("a", "b")
    for (const id of ["a", "b"]) h.closed.set(`/work/${id}`, once(whole([chat(`${id}1`)])))
    const client = h.client()
    await client.take(7)
    await h.forget("a")
    expect((await client.take(1)).map(said)).toEqual(["-a"])
    await client.close()
    expect(h.released).toEqual(["/work/a"])
    await h.feed.dispose()
    expect(new Set(h.released)).toEqual(new Set(["/work/a", "/work/b"]))
  })

  test.each([2, 200])("the change of one record is work for one project of %d", async (projects) => {
    const ids = Array.from({ length: projects }, (_, index) => `p${index}`)
    const h = harness(...ids)
    for (const id of ids) h.closed.set(`/work/${id}`, once(whole([])))
    const client = h.client()
    await client.take(2 * projects + 1)
    expect(h.holderReads).toBe(0)
    h.registry.take()
    await h.move("p1", "/work/renamed")
    // One reading for the record, and one when the feed asks the store at the new path.
    const calls = h.registry.take()
    expect(calls.filter(({ method }) => method === "list")).toHaveLength(0)
    expect(calls.filter(({ method }) => method === "read").length).toBeLessThanOrEqual(2)
    await client.close()
  })

  test("a project whose folder moved keeps its id and its rows, and its chats are read at the new path", async () => {
    const h = harness("a")
    h.closed.set("/work/a", once(whole([chat("c")])))
    const client = h.client()
    expect((await client.take(4)).map(said)).toEqual(["a asleep reading", "ready", "a/c c", "a asleep listed"])
    h.closed.set("/work/renamed", once(whole([chat("c"), chat("d")], "v2")))
    await h.move("a", "/work/renamed")
    const lines = await client.take(2)
    expect(lines.map(said)).toEqual(["a asleep listed", "a/d d"])
    expect(lines[0]).toMatchObject({ project: { id: "a", root: "/work/renamed" } })
    expect(h.released).toEqual(["/work/a"])
    await client.close()
  })

  test("a folder that was renamed before the feed starts gives its open project one row and one follower", async () => {
    const root = canonicalDirectory(temporaryDirectory("flywheel-account-feed-"), "test directory")
    mkdirSync(join(root, "before"))
    await using cleanup = new AsyncDisposableStack()
    const registry = createAccountProjectRegistry(accountAt(join(root, "account")))
    cleanup.defer(() => registry.dispose())
    const { id } = registry.record({ projectRoot: join(root, "before"), label: "before" })
    renameSync(join(root, "before"), join(root, "after"))
    const project = new OpenProject([chat("a1")])
    const known = createProjectStates({ service: () => ({ project: () => ({ state: "open", runtime: project }), watch: () => () => {} }), registry, forgotten() {}, holderOf: () => undefined })
    const feed = createAccountFeed<OpenProject>({
      known, service: { project: () => ({ state: "open", runtime: project }) }, follow: (runtime, options) => runtime.follow(options),
      closedProjects: { read: async () => [], release: async () => {} },
    })
    feeds.add(feed)
    const lines: AccountFeedLine[] = []
    const reader = createAccountFeedLineReader()
    const closing = new AbortController()
    const done = feed.serve(async (bytes) => { lines.push(...reader.push(bytes).lines) }, closing.signal)
    await Bun.sleep(5)

    expect([project.followers, project.attendedWatchers]).toEqual([1, 1])
    expect(lines.filter((line) => line.kind === "project").at(-1)).toMatchObject({ project: { id, root: join(root, "after"), label: "after" } })
    expect(lines.some((line) => line.kind === "project.removed")).toBeFalse()
    closing.abort()
    await done
    await feed.dispose()
    expect([project.followers, project.attendedWatchers]).toEqual([0, 0])
  })

  test("says how many chats of a project wait to join", async () => {
    const waiting = { count: 3, since: 5, running: false }
    const known = { id: projectAt("a"), projectRoot: "/work/a", label: "a", lastUsedAt: 1, state: { kind: "asleep" }, waiting } as const
    const feed = createAccountFeed<OpenProject>({ known: { list: () => [known], read: () => known, watch: () => () => {} }, service: { project: () => undefined }, follow: (runtime, options) => runtime.follow(options), closedProjects: { read: async () => [], release: async () => {} } })
    const lines: AccountFeedLine[] = []
    const reader = createAccountFeedLineReader()
    const closing = new AbortController()
    feeds.add(feed)
    await feed.serve(async (bytes) => { lines.push(...reader.push(bytes).lines); closing.abort() }, closing.signal)
    expect(lines[0]).toMatchObject({ kind: "project", project: { id: "a", waiting } })
  })

  test("a deferred validation keeps existing rows but gives a joining reader only a verified snapshot", async () => {
    const h = harness("a")
    h.closed.set("/work/a", once(whole([chat("c")])))
    const first = h.client()
    await first.take(4)
    let checks = 0
    h.closed.set("/work/a", () => {
      if (++checks === 10) h.pauseChecks()
      return { kind: "deferred" }
    })
    const next = h.client()
    await h.resumeChecks()
    const before = next.lines.splice(0).map(said)
    h.closed.set("/work/a", ({ version }) => version === "v1" ? { kind: "changed", version: "v2", position: 42, rows: [chat("c", { title: "updated" })], removed: [] } : undefined)
    await h.resumeChecks()
    expect(checks).toBeLessThan(10)
    expect(before).toEqual(["a asleep reading", "ready"])
    expect(first.lines.map(said)).toEqual(["a/c updated"])
    expect(next.lines.map(said)).toEqual(["a/c updated", "a asleep listed"])
    await first.close()
    await next.close()
  })

  test("checks closed projects before the first client and across gaps, validates the snapshot on return, and stops without a reader", async () => {
    const h = harness("a")
    h.closed.set("/work/a", once(whole([chat("c")])))
    h.feed.start()
    expect(h.watchers.size).toBe(0)
    await h.resumeChecks()
    const client = h.client()
    expect((await client.take(4)).map(said)).toEqual(["a asleep reading", "ready", "a/c c", "a asleep listed"])
    await client.close()
    h.closed.set("/work/a", ({ version }) => version === "v1" ? { kind: "changed", version: "v2", position: 42, rows: [chat("c", { title: "during gap" })], removed: [] } : undefined)
    await h.resumeChecks()
    expect(h.requests.at(-1)).toEqual([{ id: "a", projectRoot: "/work/a", version: "v2", position: 42 }])
    h.pauseChecks()
    h.closed.set("/work/a", ({ version }) => version === "v2" ? { kind: "changed", version: "v3", position: 43, rows: [chat("c", { title: "just now" })], removed: [] } : undefined)
    const again = h.client()
    expect((await again.take(2)).map(said)).toEqual(["a asleep reading", "ready"])
    await h.resumeChecks()
    expect((await again.take(2)).map(said)).toEqual(["a/c just now", "a asleep listed"])
    await again.close()
    expect(h.requests.slice(1).every((batch) => batch[0]?.version !== undefined)).toBe(true)
    await h.feed.dispose()
    expect(h.released).toEqual(["/work/a"])
    const count = h.requests.length
    await Bun.sleep(15)
    expect(h.requests.length).toBe(count)
  })

  test("a pager that compares rows pages once for each new stop and question, across a close, a mark, and a repeat", async () => {
    const h = harness("a")
    const a = new OpenProject([chat("c", { stopped: stopped("s0") })])
    h.slot("a", { state: "open", runtime: a })
    const client = h.client()
    const held = new Map<string, AccountFeedChat>()
    const pages: string[] = []
    const page = (lines: readonly AccountFeedLine[]) => {
      for (const line of lines) {
        if (line.kind !== "chat") continue
        const before = held.get(line.chat.id)
        if (before && line.chat.announcedStop !== undefined && line.chat.announcedStop !== before.announcedStop) pages.push(line.chat.announcedStop)
        if (before && line.chat.question !== undefined && line.chat.question.openedAt !== before.question?.openedAt) pages.push(`question ${line.chat.question.openedAt}`)
        held.set(line.chat.id, line.chat)
      }
    }
    page(await client.take(4))
    const move = async (row: AccountFeedChat) => { a.set(row); page(await client.take(1)) }
    await move(chat("c", { working: true }))
    await move(chat("c", { stopped: stopped("s1"), announcedStop: "s1" }))
    await move(chat("c", { announcedStop: "s1" }))
    await move(chat("c", { stopped: stopped("s1"), announcedStop: "s1" }))
    await move(chat("c", { question: { openedAt: 7 }, announcedStop: "s1" }))
    expect(pages).toEqual(["s1", "question 7"])
    // The close stops a turn after the open project's last position: the store's reader finds the stop in its baseline.
    h.closed.set("/work/a", once(whole([chat("c", { stopped: stopped("s2"), announcedStop: "s2" })])))
    h.slot("a", undefined)
    page(await client.take(2))
    expect(pages).toEqual(["s1", "question 7", "s2"])
    // The next open knows nothing of an earlier announcement, and the row keeps it.
    const again = new OpenProject([chat("c", { stopped: stopped("s2"), lastActiveAt: 2 })])
    h.slot("a", { state: "open", runtime: again })
    page(await client.take(2))
    expect(held.get("c")).toMatchObject({ lastActiveAt: 2, announcedStop: "s2" })
    await client.close()
    const reconnect = h.client()
    page(await reconnect.take(4))
    expect(held.get("c")?.announcedStop).toBe("s2")
    expect(pages).toEqual(["s1", "question 7", "s2"])
    await reconnect.close()
  })
})
