import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import { accountHost } from "./account-host-fixture.js"

const fixture: typeof import("../../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))

test("a repeat read keeps the offers, and none of them opens until it answers", async () => {
  const host = accountHost()
  const attempts: string[] = []
  const reads: PromiseWithResolvers<{ kind: "used"; id: string; name: string }[]>[] = []
  const offers = (read: number) => ["data", "dash"].map(name => ({ kind: "used" as const, id: `${name}-${read}`, name }))
  const mounted = fixture.mountAppReadiness({ phone: true, account: {
    ...host.account,
    projectOffers: {
      read() { const read = Promise.withResolvers<{ kind: "used"; id: string; name: string }[]>(); reads.push(read); return read.promise },
      async add({ id }) { attempts.push(id); return { kind: "refused", reason: "This choice expired." } },
    },
  } })
  const rows = () => mounted.elements().filter(node => String(node.properties.class).split(" ").includes("add-offer"))
  const choose = async () => { rows()[0]!.click(); await Bun.sleep(1) }
  try {
    const input = mounted.elements().find(node => node.properties.type === "search")?.properties.onInput
    assert.ok(typeof input === "function")
    input({ currentTarget: { value: "da" } })
    reads[0]!.resolve(offers(1))
    await Bun.sleep(1)
    await choose()
    assert.deepEqual(attempts, ["data-1"])
    find(mounted, "add-bar")!.click()
    await Bun.sleep(1)
    // The machine may have spent the refused choice, so the visit reads again over the rows of the last one.
    assert.equal(reads.length, 2)
    const held = rows()
    assert.equal(held.length, 2)
    const page = held[0]!.parent
    assert.ok(page)
    assert.doesNotMatch(mounted.textOf(page), /Reading…/)
    assert.equal(held[0]!.properties["aria-disabled"], true)
    await choose()
    assert.deepEqual(attempts, ["data-1"])
    reads[1]!.reject(new Error("The machine is busy"))
    await Bun.sleep(1)
    assert.ok(rows().every((node, index) => node === held[index]) && rows().length === 2)
    assert.match(mounted.text(), /Not updated: The machine is busy/)
    await choose()
    assert.deepEqual(attempts, ["data-1"])
    mounted.elements().find(node => node.tag === "button" && mounted.textOf(node) === "Retry")!.click()
    reads[2]!.resolve(offers(3))
    await Bun.sleep(1)
    assert.ok(rows().every((node, index) => node === held[index]) && rows().length === 2, "a new id is not another row")
    assert.doesNotMatch(mounted.text(), /Not updated/)
    await choose()
    assert.deepEqual(attempts, ["data-1", "data-3"])
  } finally { mounted.dispose() }
})

test("a refused connection keeps the open chat's row and the found messages, and acts on neither connection", async () => {
  const host = accountHost()
  const opened: unknown[] = []
  const searches: string[] = []
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true, sessionCount: 2, account: { ...host.account, async open(id, target) { opened.push([id, target]) } },
    chatSearch: async ({ request: { query } }) => { if (query !== "") searches.push(query); return { chats: query === "" ? [] : [{ sessionId: "chat-1", entryId: "e1", snippet: "the [kafka] lag" }] } } })
  const rows = () => mounted.elements().filter(node => String(node.properties.class).split(" ").includes("session-row"))
  const row = (key: string) => rows().find(node => node.properties["data-row-key"] === key)
  const found = () => mounted.elements().find(node => node.properties["data-found"] === "chat-1")
  const search = (value: string) => {
    const input = mounted.elements().find(node => node.properties.type === "search")?.properties.onInput
    assert.ok(typeof input === "function")
    input({ currentTarget: { value } })
  }
  const refuse = () => mounted.health({ kind: "faulted", since: 1, refusal: { kind: "project-released" } })
  try {
    // The open chat is past the preview limit, so only its selection keeps its row.
    host.publish(
      { kind: "project", project: feedProject("project", [], { chats: { kind: "reading" } }) },
      ...Array.from({ length: 8 }, (_, index) => ({ kind: "chat" as const, project: "project", chat: feedChat(index === 7 ? "chat" : `c${index}`, { lastActiveAt: 100 - index }) })),
      { kind: "project", project: feedProject("project", []) }, { kind: "ready" },
    )
    await Bun.sleep(25)
    const open = row("chat:project/chat")
    assert.ok(open)
    assert.equal(open.properties["aria-selected"], true)
    refuse()
    await Bun.sleep(25)
    assert.ok(row("chat:project/chat") === open)
    assert.equal(open.properties["aria-selected"], true)
    open.click()
    assert.deepEqual(opened, [["project", { kind: "session", sessionId: "chat" }]])
    mounted.health({ kind: "healthy" })
    await Bun.sleep(25)
    assert.ok(row("chat:project/chat") === open)

    search("kafka")
    await Bun.sleep(220)
    const message = found()
    assert.ok(message)
    refuse()
    await Bun.sleep(25)
    assert.ok(found() === message)
    message.click()
    assert.deepEqual(opened.at(-1), ["project", { kind: "session", sessionId: "chat-1" }])
    search("kafkas")
    await Bun.sleep(220)
    assert.deepEqual(searches, ["kafka"], "a refused connection searches nothing")
    search("kafka")
    mounted.health({ kind: "healthy" })
    await Bun.sleep(220)
    assert.ok(found() === message)
  } finally { mounted.dispose() }
})
