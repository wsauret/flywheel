import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: typeof import("./app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

function click(node: ReturnType<typeof find>) {
  const action = node?.properties.onClick
  assert.ok(typeof action === "function")
  action()
}

/** The history entry of a full-size workflow card over the chat. */
const CARD_ENTRY = { flywheelScreen: "chat", flywheelSession: "chat", flywheelDepth: 2, flywheelPlace: { kind: "card", workflowId: "run", chatSessionId: "chat" } }

/** Whether the card covers the chat: its screen shows and the transcript hides. */
function coveredByCard(mounted: Mounted): boolean {
  const classList = find(mounted, "transcript-slot")?.properties.classList
  const hidden = classList instanceof Object && "hidden-for-workflow" in classList && classList["hidden-for-workflow"] === true
  assert.equal(find(mounted, "workflow-card-screen") !== undefined, hidden)
  return hidden
}

test("App opens the asking chat from a question notice over its full-size workflow card, and Back returns to the card", async () => {
  const mounted = fixture.mountAppReadiness({ chat: true, moduleIds: ["workflows"], historyState: CARD_ENTRY })
  try {
    await settle()
    mounted.layout()
    assert.equal(coveredByCard(mounted), true, "the card covers the chat's conversation")
    mounted.openNotice("chat")
    await settle()
    assert.equal(coveredByCard(mounted), false, "the notice shows the conversation that asks")
    globalThis.history.back()
    await settle()
    assert.equal(coveredByCard(mounted), true, "Back returns to the card")
  } finally { mounted.dispose() }
})

for (const phone of [true, false]) for (const from of ["an agent's menu", "a command's row"]) test(`Show in conversation from ${from} on a ${phone ? "phone" : "desktop"} leaves the full-size card that covers the chat, and Back returns to the card`, async () => {
  const mounted = fixture.mountAppReadiness({
    phone, chat: true, moduleIds: ["workflows"], historyState: CARD_ENTRY, storage: new Map([["flywheel.background.filter", from === "a command's row" ? "commands" : "agents"]]),
    background: [
      { id: "check", kind: "subagent", title: "Check", status: "failed", startedAtMs: 1, cardToolUseId: "call-check", target: { kind: "session", sessionId: "check" } },
      { id: "serve", kind: "command", title: "Serve", status: "completed", startedAtMs: 2, cardToolUseId: "call-serve" },
    ],
  })
  try {
    await settle()
    mounted.layout()
    mounted.command({ type: "openSheet", sheet: "background" })
    await settle()
    assert.equal(coveredByCard(mounted), true)
    if (from === "a command's row") {
      const tab = mounted.elements().find(node => node.properties.role === "tab" && node.properties["aria-selected"] === true)
      assert.ok(tab && mounted.textOf(tab).startsWith("Commands"))
      if (phone) assert.equal(tab.ownerDocument.activeElement, tab, "the sheet opens with the focus on its shown tab")
      click(mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith("Serve")))
    } else {
      click(mounted.elements().find(node => node.properties["aria-label"] === "Actions for Check"))
      click(mounted.elements().find(node => node.properties["aria-label"] === "Show in conversation"))
    }
    await settle()
    assert.equal(coveredByCard(mounted), false)
    assert.deepEqual(mounted.landings, [["chat", from === "a command's row" ? "call-serve" : "call-check"]])
    globalThis.history.back()
    await settle()
    assert.equal(coveredByCard(mounted), true)
  } finally { mounted.dispose() }
})

for (const phone of [true, false]) for (const from of ["the session list", "Find"]) test(`A message found with ${from} on a ${phone ? "phone" : "desktop"} leaves the full-size card that covers its chat, and Back returns to the card`, async () => {
  const mounted = fixture.mountAppReadiness({ phone, chat: true, moduleIds: ["workflows"], historyState: CARD_ENTRY, chatSearch: async ({ request: { query } }) => ({ chats: query === "" ? [] : [{ sessionId: "chat", entryId: "found", snippet: "the [kafka] lag" }] }) })
  mounted.props.session.workspace.searchTranscripts = async () => ({ hits: [{ sessionId: "chat", entryId: "found", role: "assistant", snippet: "the [kafka] lag" }], total: 1, page: 1, pageSize: 20 })
  try {
    await settle()
    mounted.layout()
    if (from === "Find") mounted.props.prompts.view()?.openFind()
    else mounted.command({ type: "openSheet", sheet: "sessions" })
    await settle()
    const search = from === "Find" ? mounted.elements().find(node => node.tag === "input" && node.parent?.properties.class === "find-bar") : find(mounted, "sheet-search")
    assert.ok(search)
    const { onInput } = search.properties
    assert.ok(typeof onInput === "function")
    onInput({ currentTarget: { value: "kafka" } })
    await Bun.sleep(220)
    await settle()
    assert.equal(coveredByCard(mounted), true, "a search alone leaves the card")
    for (let owner: typeof search | undefined = search; owner; owner = owner.parent) {
      const handler = owner.properties.onKeyDown
      if (typeof handler === "function") handler({ key: "Enter", target: search, currentTarget: owner, preventDefault() {}, stopPropagation() {} })
    }
    await settle()
    assert.deepEqual(mounted.landings, [["chat", "found"]])
    assert.equal(coveredByCard(mounted), false)
    globalThis.history.back()
    await settle()
    assert.equal(coveredByCard(mounted), true)
  } finally { mounted.dispose() }
})