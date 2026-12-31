import assert from "node:assert/strict"
import { test } from "node:test"
import { appleKeyboard } from "../controls/mod-key.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: typeof import("./app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

test("a chord that the client answers does not reach the editor around it, and any other key does", async () => {
  const mounted = fixture.mountAppReadiness({ chat: true })
  try {
    const press = (key: string, mod: boolean) => {
      const calls: string[] = []
      const apple = appleKeyboard(navigator.platform)
      mounted.key({ key, metaKey: mod && apple, ctrlKey: mod && !apple, altKey: false, shiftKey: false, target: null,
        preventDefault() { calls.push("preventDefault") }, stopPropagation() { calls.push("stopPropagation") } })
      return calls
    }
    assert.deepEqual(press("k", true).sort(), ["preventDefault", "stopPropagation"])
    assert.ok(find(mounted, "sheet"))
    assert.deepEqual(press("p", true), [])
    assert.deepEqual(press("b", true), [], "a narrow pane has no rail to fold, so the editor keeps the chord")
  } finally { mounted.dispose() }
})

test("the session search opens and reaches its rows by keyboard, and Enter waits for the rows of its own words", async () => {
  const answers: PromiseWithResolvers<{ chats: { sessionId: string; entryId: string; snippet: string }[] }>[] = []
  const mounted = fixture.mountAppReadiness({ chat: true, sessionCount: 3, chatSearch: async ({ request: { query } }) => {
    if (query === "") return { chats: [] }
    const answer = Promise.withResolvers<{ chats: { sessionId: string; entryId: string; snippet: string }[] }>()
    answers.push(answer)
    return answer.promise
  } })
  const selected: string[] = []
  mounted.props.session.select = async (id: string) => { selected.push(id) }
  const landed: string[] = []
  mounted.props.session.openAround = async (id, entryId) => { landed.push(`${id}/${entryId}`); return undefined }
  try {
    await settle()
    mounted.command({ type: "openSheet", sheet: "sessions" })
    const search = mounted.elements().find(node => node.properties.class === "sheet-search")
    const list = find(mounted, "session-list")
    assert.ok(search && list)
    const rows = () => mounted.elements().filter(node => node.properties.role === "option" && list.contains(node))
    const press = (node: typeof search, key: string, isComposing = false) => {
      const event = { key, isComposing, target: node, preventDefault() {}, stopPropagation() {} }
      for (let owner: typeof node | undefined = node; owner; owner = owner.parent) {
        const handler = owner.properties.onKeyDown
        if (typeof handler === "function") handler({ ...event, currentTarget: owner })
      }
    }
    const type = (value: string, field = search) => {
      const input = field.properties.onInput
      assert.ok(typeof input === "function")
      input({ currentTarget: { value } })
    }
    const active = () => search.ownerDocument.activeElement

    assert.equal(rows().length, 3)
    assert.equal(rows().every(row => row.properties.tabIndex === 0), true)
    press(search, "Enter")
    assert.deepEqual(selected, [], "Enter without words opens nothing")
    search.focus()
    press(search, "ArrowDown")
    assert.equal(active(), rows()[0])
    press(rows()[0]!, "ArrowDown")
    assert.equal(active(), rows()[1])
    press(rows()[1]!, "ArrowUp")
    press(rows()[0]!, "ArrowUp")
    assert.equal(active(), search)

    type("kafka")
    assert.equal(rows().length, 3, "the rows before stay while the messages are searched")
    press(search, "Enter")
    await Bun.sleep(220)
    press(search, "Enter")
    press(search, "ArrowDown")
    assert.equal(active(), search, "Down waits for the rows of its own words")
    assert.deepEqual(selected, [], "rows of the search before are not opened")
    answers[0]!.resolve({ chats: [{ sessionId: "chat-2", entryId: "e1", snippet: "the [kafka] lag" }] })
    await settle()
    assert.deepEqual(rows().map(row => row.properties["data-found"]), ["chat-2"])
    press(search, "ArrowDown")
    assert.equal(active(), rows()[0])
    search.focus()
    type("kafkas")
    press(search, "Enter")
    assert.ok(find(mounted, "sheet"), "a found message of the words before is not opened")

    type("Chat 1")
    press(search, "Enter", true)
    assert.ok(find(mounted, "sheet"), "Enter that ends a composition opens nothing")
    press(search, "Enter")
    await settle()
    assert.deepEqual(selected, ["chat-1"])

    mounted.command({ type: "openSheet", sheet: "sessions" })
    const again = mounted.elements().find(node => node.properties.class === "sheet-search")
    assert.ok(again)
    type("kafka", again)
    await Bun.sleep(220)
    answers.at(-1)!.resolve({ chats: [{ sessionId: "chat-2", entryId: "e1", snippet: "the [kafka] lag" }] })
    await settle()
    press(again, "Enter")
    await settle()
    assert.deepEqual(landed, ["chat-2/e1"], "Enter opens a session found by its messages at the message")
  } finally { mounted.dispose() }
})
