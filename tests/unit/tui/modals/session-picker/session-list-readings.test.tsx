/** @jsxImportSource @opentui/solid */

import { sep } from "node:path"
import { TextRenderable, type Renderable } from "@opentui/core"
import { testRender } from "../../../../helpers/tui-render.js"
import { Show } from "solid-js"
import { SessionReadingPane } from "../../../../../src/tui/modals/session-picker/session-reading-pane.js"
import { describe, expect, it } from "bun:test"
import { ADD_PROJECT_COPY, type ProjectOffer, type ProjectOffers, type TypedFolders } from "../../../../../src/protocol/client/projects/add-project.js"
import type { ChatSearchResult } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"
import { pressCtrl } from "../../hooks/_session-modal-fixtures.js"
import { withList, type ProjectList } from "../../hooks/overlays/modals/session/_session-project-list.js"

/** Answers that the test gives by the name of what was asked. */
function heldAnswers<Value>() {
  const waiting = new Map<string, PromiseWithResolvers<Value>>()
  const of = (name: string) => {
    const answer = waiting.get(name)
    if (answer === undefined) throw new Error(`nothing asked for ${name}, only ${[...waiting.keys()].join(", ")}`)
    return answer
  }
  return {
    ask: (name: string): Promise<Value> => { const next = Promise.withResolvers<Value>(); waiting.set(name, next); return next.promise },
    asked: () => [...waiting.keys()],
    answer: (name: string, value: Value) => { of(name).resolve(value) },
    fail: (name: string, reason: string) => { of(name).reject(new Error(reason)) },
  }
}

function textsOf(node: Renderable): TextRenderable[] {
  return [...(node instanceof TextRenderable ? [node] : []), ...node.getChildren().flatMap(textsOf)]
}

/** The Sessions list, open in its own column. */
async function withColumn(options: Parameters<typeof withList>[0], run: (t: ProjectList & {
  readonly settle: () => Promise<void>
  readonly frame: () => string
  /** The line of the column that shows this text, or -1. */
  readonly line: (text: string) => number
  readonly node: (text: string) => TextRenderable | undefined
  readonly click: (text: string) => Promise<void>
  readonly key: (name: string) => void
}) => Promise<void>, compact = false): Promise<void> {
  const [{ SessionListColumn, rowsAboveChat }, { ThemeProvider }, { TickPoolProvider }] = await Promise.all([
    import("../../../../../src/tui/modals/session-picker/session-list-column.js"),
    import("../../../../../src/tui/context/theme.js"),
    import("../../../../../src/tui/context/tick-pool-context.js"),
  ])
  await withList(options, async (list) => {
    list.hook.openSessionsModal()
    const { width, height } = compact ? { width: 80, height: 24 } : { width: 60, height: 34 }
    const rows = () => compact ? rowsAboveChat(list.hook, width, height) : height
    const rendered = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
      <SessionListColumn list={list.hook} width={width} height={rows()} />
      <Show when={compact && list.hook.sessionModalResult().rows[list.hook.modalCursor()]}>{row =>
        <SessionReadingPane list={list.hook} row={row()} frontProject="a" width={width} height={height - rows()} compact
          showThinking={false} diffColors={() => "theme"} onMessagesOf={() => {}} onFollowLink={() => {}} />
      }</Show>
    </TickPoolProvider></ThemeProvider>, { width, height })
    const settle = async () => { for (let step = 0; step < 4; step++) await Bun.sleep(1); await rendered.flush() }
    const line = (text: string) => rendered.captureCharFrame().split("\n").findIndex((row) => row.includes(text))
    try {
      await settle()
      await run({
        ...list, settle, line, frame: rendered.captureCharFrame,
        node: (text) => textsOf(rendered.renderer.root).find((node) => node.plainText.includes(text)),
        click: async (text) => { await rendered.mockMouse.click(6, line(text)); await settle() },
        key: (name) => { list.modals.input({ name }) },
      })
    } finally {
      rendered.renderer.destroy()
    }
  })
}

const hit = (sessionId: string) => ({ sessionId, entryId: `entry-${sessionId}`, snippet: "[rollout]" })
const open = { state: { kind: "open" } } as const

describe("the rows of a session search while the messages are searched", () => {
  const alpha = feedProject("a", [feedChat("first", { title: "Older first", lastActiveAt: 9 }), feedChat("second", { title: "Older second", lastActiveAt: 8 }), feedChat("third", { title: "Third", lastActiveAt: 7 })], open)

  async function withSearch(run: (t: Parameters<Parameters<typeof withColumn>[1]>[0], search: ReturnType<typeof heldAnswers<ChatSearchResult>>, excluded: Map<string, readonly string[]>) => Promise<void>, compact = false): Promise<void> {
    const search = heldAnswers<ChatSearchResult>()
    const excluded = new Map<string, readonly string[]>()
    await withColumn({
      projects: [alpha], connected: ["a"],
      search: { a: ({ request }) => {
        if (request.query === "") return Promise.resolve({ chats: [] })
        excluded.set(request.query, request.exclude)
        return search.ask(request.query)
      } },
    }, async (t) => {
      t.hook.handleSessionFilter("older")
      await t.settle()
      t.select("a/second")
      await t.settle()
      await run(t, search, excluded)
    }, compact)
  }

  it("keeps the title matches, their place and the highlight for a longer query, names the query that they match, and acts on none", async () => {
    await withSearch(async (t, search, excluded) => {
      const [node, line] = [t.node("Older second"), t.line("Older second")]
      const footer = t.line("ctrl+n new in")
      expect(t.frame()).toContain("enter open · ctrl+e rename")
      for (const query of ["older r", "older roll"]) {
        t.hook.handleSessionFilter(query)
        await t.settle()
        expect(t.labels()).toEqual(["Recent", "a/first", "a/second"])
        expect(t.selected()).toBe("a/second")
        expect(t.line("Older second")).toBe(line)
        expect(t.node("Older second")).toBe(node)
        expect(t.frame()).toContain('Matches for "older"')
        // The footer keeps its lines and offers only what works.
        expect(t.keys()).toEqual([])
        expect(t.frame()).not.toContain("enter open")
        expect(t.frame()).toContain("esc close")
        expect(t.line("ctrl+n new in")).toBe(footer)
        t.enter()
        for (const letter of ["y", "t", "p", "d", "e"]) pressCtrl(t.modals, letter)
        await t.click("Older second")
        const row = t.hook.sessionModalResult().rows[t.hook.modalCursor()]
        if (row?.kind === "session") t.hook.openFromPreview(row, () => {})
        expect(t.calls).toEqual([])
        expect([t.hook.renameState(), t.hook.modalConfirmDelete(), t.hook.filterQuery()]).toEqual([undefined, undefined, query])
      }
      expect(excluded.get("older roll")).toEqual([])

      t.hook.handleSessionFilter("older rollout")
      await t.settle()
      search.answer("older roll", { chats: [hit("third")] })
      await t.settle()
      expect(t.labels()).toEqual(["Recent", "a/first", "a/second"])
      search.answer("older rollout", { chats: [hit("second")] })
      await t.settle()
      expect(t.labels()).toEqual(["In messages", "a/second"])
      expect(t.node("Older second")).toBe(node)
      expect(t.frame()).not.toContain("Matches for")
      expect(t.frame()).toContain("enter open · ctrl+e rename")
      t.enter()
      expect(t.calls).toEqual(["open a second at entry-second"])
    })
  })

  it("keeps matching titles in place above Retry", async () => {
    await withSearch(async (t, search) => {
      const line = t.line("Older second")
      search.fail("older", "index closed")
      await t.settle()
      expect(t.line("Retry")).toBeGreaterThan(line)
      expect(t.line("Older second")).toBe(line)
      expect(t.selected()).toBe("a/second")
      const reason = t.line("index closed")
      await t.click("Retry")
      expect(t.line("Loading messages...")).toBe(reason)
      expect(t.frame()).not.toContain("Retry")
      expect(t.line("Older second")).toBe(line)
      search.answer("older", { chats: [hit("third")] })
      await t.settle()
      expect(t.line("Older second")).toBe(line)
      expect(t.labels()).toContain("a/third")
    })
  })

  it("lets the title matches go when the search fails, and for a blank or an unrelated query", async () => {
    await withSearch(async (t, search) => {
      t.hook.handleSessionFilter("older roll")
      await t.settle()
      expect(t.labels()).toEqual(["Recent", "a/first", "a/second"])
      search.fail("older roll", "index closed")
      await t.settle()
      expect(t.frame()).toContain("Could not read messages: index closed")
      expect(t.frame()).not.toContain("No sessions match")
      expect(t.toasts).toEqual([])
      expect(t.frame()).toContain("Retry")
      // The chosen title left. The first action only confirms the replacement.
      t.enter()
      expect(t.selected()).toBe("Try again")
      const reason = t.line("index closed")
      expect(t.frame()).toContain("Message search")
      t.enter()
      await t.settle()
      expect(t.line("Loading messages...")).toBe(reason)
      expect(t.frame()).toContain("Message search")
      expect(t.frame()).not.toContain("enter to")
      search.answer("older roll", { chats: [] })
      await t.settle()
      expect(t.frame()).toContain('No sessions match "older roll"')
      t.hook.handleSessionFilter("older")
      t.hook.handleSessionFilter("zebra")
      expect(t.labels()).toEqual([])
      t.hook.handleSessionFilter("older")
      t.hook.handleSessionFilter("")
      expect(t.labels()).toEqual(["Recent", "a/first", "a/second", "a/third"])
    }, true)
  })

  it("keeps the message matches of a shorter query, and acts on none until the longer query answers", async () => {
    await withSearch(async (t, search) => {
      t.hook.handleSessionFilter("rollo")
      await t.settle()
      search.answer("rollo", { chats: [hit("third")] })
      await t.settle()
      t.hook.handleSessionFilter("rollout")
      await t.settle()
      expect(t.selected()).toBe("a/third")
      expect(t.frame()).toContain('Matches for "rollo"')
      t.enter()
      expect(t.calls).toEqual([])
      search.answer("rollout", { chats: [hit("third")] })
      await t.settle()
      t.enter()
      expect(t.calls).toEqual(["open a third at entry-third"])
    })
  })

  it("opens a typed session id with Enter while the matches of its first letters still stand", async () => {
    await withSearch(async (t) => {
      t.hook.handleSessionFilter("0")
      t.setProjects([feedProject("a", [feedChat("0affffffffff", { title: "Listed" })], open)])
      t.hook.handleSessionFilter("0a")
      expect(t.labels()).toEqual(["Recent", "a/0affffffffff"])
      t.hook.handleSessionFilter("0a1b2c3d4e5f")
      await t.settle()
      t.enter()
      expect(t.calls).toEqual(["id 0a1b2c3d4e5f"])
    })
  })

  it.each([{ matches: "with", title: "Kafka log" }, { matches: "without", title: "Other" }])("moves no offer and no chat for a search $matches a title match", async ({ title }) => {
    const search = heldAnswers<ChatSearchResult>()
    const held = (id: string) => ({ request }: { readonly request: { readonly query: string } }) => request.query === "" ? Promise.resolve({ chats: [] }) : search.ask(`${id} ${request.query}`)
    const offers: ProjectOffers = { read: async () => ["one", "two"].map((name) => ({ kind: "new", id: name, name: `kafka-${name}` })), add: async () => ({ kind: "refused", reason: "no" }) }
    await withColumn({ projects: [feedProject("a", [feedChat("a1", { title })], open), feedProject("b", [feedChat("b1")], open)], connected: ["a", "b"], search: { a: held("a"), b: held("b") }, offers }, async (t) => {
      const places = () => ["Not in your list", "kafka-one", "kafka-two"].map(t.line)
      t.hook.handleSessionFilter("kafk")
      await t.settle()
      for (const id of ["a", "b"]) search.answer(`${id} kafk`, { chats: [] })
      await t.settle()
      const before = places()
      expect(before).not.toContain(-1)
      t.hook.handleSessionFilter("kafka")
      await t.settle()
      expect(t.frame()).toContain("Searching messages")
      expect(places()).toEqual(before)
      for (const id of ["a", "b"]) search.answer(`${id} kafka`, { chats: [] })
      await t.settle()
      expect(t.frame()).not.toContain("Searching messages")
      expect(places()).toEqual(before)
      t.hook.handleSessionFilter("kaf")
      await t.settle()
      search.fail("a kaf", "index closed")
      search.answer("b kaf", { chats: [] })
      await t.settle()
      const failed = places()
      expect(failed).not.toContain(-1)
      await t.click("Retry")
      expect(places()).toEqual(failed)
    })
  })
})

describe("the folders of a typed path", () => {
  const folder = (name: string, completion = true): ProjectOffer => ({ kind: "new", id: crypto.randomUUID(), name, folder: `~/${name}`, ...(completion ? { completion } : {}) })
  const found = (...names: string[]): TypedFolders => ({ heading: "Create new project", folders: names.map((name) => folder(name)) })
  const hint = "Tab completes the path."

  async function withFolders(run: (t: Parameters<Parameters<typeof withColumn>[1]>[0], folders: ReturnType<typeof heldAnswers<TypedFolders>>, added: string[]) => Promise<void>): Promise<void> {
    const folders = heldAnswers<TypedFolders>()
    const added: string[] = []
    const offers: ProjectOffers = { read: async () => [], folders: (path) => folders.ask(path), add: async ({ id }) => { added.push(id); return { kind: "refused", reason: "no" } } }
    await withColumn({ projects: [feedProject("a", [], open)], offers }, async (t) => {
      pressCtrl(t.modals, "a")
      t.type("~/s")
      t.key("tab")
      await t.settle()
      folders.answer("~/s", found("serdata", "server"))
      await t.settle()
      t.select("server")
      await t.settle()
      await run(t, folders, added)
    })
  }

  it("keeps the folders and the highlight after an edit, and looks up the typed path before it uses one", async () => {
    await withFolders(async (t, folders, added) => {
      const [node, line] = [t.node("server"), t.line("server")]
      const stands = () => {
        expect(t.labels()).toContain("serdata")
        expect(t.selected()).toBe("server")
        expect([t.node("server"), t.line("server")]).toEqual([node, line])
      }
      t.type("e")
      await t.settle()
      stands()
      expect(t.frame()).toContain(hint)
      expect(folders.asked()).toEqual(["~/s"])
      expect(t.frame().match(/enter \w+ \w+/g)).toEqual(["enter check folder"])
      await t.click("server")
      expect(t.hook.filterQuery()).toBe("~/se")
      t.enter()
      await t.settle()
      expect(folders.asked()).toEqual(["~/s", "~/se"])
      expect(t.hook.filterQuery()).toBe("~/se")
      stands()
      expect(t.frame()).toContain("Updating…")
      // Neither Enter nor Tab acts until the lookup answers.
      expect(t.keys()).toEqual([])
      expect(t.frame()).not.toContain("enter ")

      // The next edit drops the answer to this path.
      t.type("r")
      folders.answer("~/se", found("seldom", "server"))
      await t.settle()
      stands()
      t.key("tab")
      await t.settle()
      expect(folders.asked().at(-1)).toBe("~/ser")
      folders.answer("~/ser", found("serdata", "server"))
      await t.settle()
      stands()
      expect(t.frame()).not.toContain(hint)
      expect(t.frame()).toContain("enter complete path")
      t.enter()
      expect(t.hook.filterQuery()).toBe(`~/server${sep}`)
      expect(added).toEqual([])
    })
  })

  it("keeps the folders while the same path is asked again, and drops them with the reason when another path cannot be read", async () => {
    await withFolders(async (t, folders) => {
      const node = t.node("serdata")
      t.type("/")
      t.key("tab")
      await t.settle()
      folders.answer("~/s/", { heading: "", folders: [], problem: "That folder does not exist." })
      await t.settle()
      expect(t.labels()).toEqual(["That folder does not exist."])
      t.key("tab")
      await t.settle()
      folders.answer("~/s/", { heading: "Projects", folders: [folder("serdata", false), folder("server", false)] })
      await t.settle()
      const again = t.node("serdata")
      expect(again).not.toBe(node)
      expect(t.frame()).toContain("enter add")
      t.key("tab")
      await t.settle()
      expect(t.node("serdata")).toBe(again)
      expect(t.frame()).not.toContain("enter ")
      folders.fail("~/s/", "the service is busy")
      await t.settle()
      expect(t.node("serdata")).toBe(again)
      expect(t.frame()).toContain("enter add")
      expect(t.frame()).toContain("the service is busy")
    })
  })
})

describe("the first read of Add project", () => {
  it.each(["key", "press"] as const)("says in one place that it runs and why it failed, and the %s of Retry reads again there", async (way) => {
    const reads = heldAnswers<readonly ProjectOffer[]>()
    let count = 0
    const offers: ProjectOffers = { read: () => reads.ask(String(++count)), add: async () => ({ kind: "refused", reason: "no" }) }
    await withColumn({ projects: [feedProject("a", [], open)], offers }, async (t) => {
      pressCtrl(t.modals, "a")
      await t.settle()
      const line = t.line("Loading the project list...")
      expect(line).toBeGreaterThan(0)
      expect(t.frame()).not.toContain("enter ")
      // The reason takes more than one line, and the button stands under all of it.
      const reason = "The account service did not answer in time, so the folders are not known."
      reads.fail("1", reason)
      await t.settle()
      expect(t.line("Could not read the project list:")).toBe(line)
      expect(t.frame().replace(/\s+/g, " ")).toContain(`Could not read the project list: ${reason} Retry enter`)
      expect(t.frame()).not.toContain("Loading")
      if (way === "key") t.enter()
      else await t.click("Retry")
      await t.settle()
      expect(reads.asked()).toEqual(["1", "2"])
      expect(t.line("Loading the project list...")).toBe(line)
      expect(t.frame()).not.toContain("Retry")
      reads.answer("2", [{ kind: "used", id: "s", name: "server" }])
      await t.settle()
      expect(t.selected()).toBe("server")
      expect(t.frame()).not.toContain("Loading")
    })
  })

  it("says in the place of the path hint that the first lookup runs", async () => {
    const folders = heldAnswers<TypedFolders>()
    const offers: ProjectOffers = { read: async () => [], folders: (path) => folders.ask(path), add: async () => ({ kind: "refused", reason: "no" }) }
    await withColumn({ projects: [feedProject("a", [], open)], offers }, async (t) => {
      pressCtrl(t.modals, "a")
      t.type("~/s")
      await t.settle()
      const line = t.line("Tab completes the path.")
      expect(line).toBeGreaterThan(0)
      t.enter()
      await t.settle()
      expect(t.line("Loading folders...")).toBe(line)
      folders.answer("~/s", { heading: "", folders: [], problem: "That folder does not exist." })
      await t.settle()
      expect(t.line("That folder does not exist.")).toBe(line)
    })
  })
})

describe("the project offers while they are read again", () => {
  /** The service names each offer anew on every read. */
  const read = (count: number, ...names: string[]): ProjectOffer[] => names.map((name) => ({ kind: "used", id: `${name}-${count}`, name, folder: `~/${name}` }))
  const names = ["serdata", "server"]

  async function withOffers(where: "search" | "page", run: (t: Parameters<Parameters<typeof withColumn>[1]>[0], reads: ReturnType<typeof heldAnswers<readonly ProjectOffer[]>>, added: string[]) => Promise<void>): Promise<void> {
    const reads = heldAnswers<readonly ProjectOffer[]>()
    const added: string[] = []
    let count = 0
    const removal = Promise.withResolvers<"removed">()
    const offers: ProjectOffers = { read: () => reads.ask(String(++count)), add: async ({ id }) => { added.push(id); return { kind: "refused", reason: "Close it there." } } }
    await withColumn({ projects: [feedProject("a", [feedChat("a1", { title: "Serious chat" })], open), feedProject("b", [])], offers, forget: () => removal.promise }, async (t) => {
      t.select("b")
      pressCtrl(t.modals, "d")
      if (where === "page") pressCtrl(t.modals, "a")
      t.type("ser")
      await t.settle()
      reads.answer("1", read(1, ...names))
      await t.settle()
      t.select(where === "page" ? "server" : "Add project server")
      await t.settle()
      // The removal answers now, so the offers are read again.
      removal.resolve("removed")
      await t.settle()
      expect(reads.asked()).toEqual(["1", "2"])
      await run(t, reads, added)
    })
  }

  it.each(["search", "page"] as const)("keep their place and the highlight on the %s, wait with a choice, and take the new answer in place", async (where) => {
    await withOffers(where, async (t, reads, added) => {
      const label = where === "page" ? "server" : "Add project server"
      const [node, line, footer] = [t.node("server"), t.line("server"), t.line("esc close")]
      const stands = () => {
        expect(t.selected()).toBe(label)
        expect([t.node("server"), t.line("server"), t.line("esc close")]).toEqual([node, line, footer])
      }
      expect(node).toBeDefined()
      expect(footer).toBeGreaterThan(line)
      stands()
      expect(t.frame()).toContain("Updating…")
      // The footer offers only what works.
      expect(t.frame()).not.toContain("enter ")
      t.enter()
      await t.click("server")
      expect(added).toEqual([])
      reads.answer("2", read(2, ...names))
      await t.settle()
      stands()
      expect(t.frame()).not.toContain("Updating…")
      expect(t.frame()).toContain("enter add")
      t.enter()
      await t.settle()
      expect(added).toEqual(["server-2"])
    })
  })

  it.each(["search", "page"] as const)("stay on the %s when the repeat read fails, which says so and offers another try", async (where) => {
    await withOffers(where, async (t, reads) => {
      const [node, line] = [t.node("server"), t.line("server")]
      expect(node).toBeDefined()
      reads.fail("2", "gone")
      await t.settle()
      expect([t.node("server"), t.line("server")]).toEqual([node, line])
      expect(t.frame()).toContain("Could not read the project list: gone")
      t.select(ADD_PROJECT_COPY.retry)
      t.enter()
      await t.settle()
      reads.answer("3", read(3, ...names))
      await t.settle()
      expect(t.node("server")).toBe(node)
      expect(t.frame()).not.toContain("Could not read")
    })
  })

  it("stay when Add project opens on an offer that was refused", async () => {
    await withOffers("search", async (t, reads, added) => {
      reads.answer("2", read(2, ...names))
      await t.settle()
      t.enter()
      await t.settle()
      expect(added).toEqual(["server-2"])
      expect(t.frame()).toContain("Close it there.")
      pressCtrl(t.modals, "a")
      await t.settle()
      expect(reads.asked()).toEqual(["1", "2", "3"])
      expect(t.labels()).toContain("server")
    })
  })
})
