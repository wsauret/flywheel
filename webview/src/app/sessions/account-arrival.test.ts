import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { encodeAccountFeedLine, type AccountFeedLine } from "../../../../src/protocol/rpc/account-feed.js"
import { createAccountFeedReader } from "../../../../src/protocol/client/session/account-feed-reader.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { catalogRow } from "../../../../tests/helpers/session-catalog.js"
import { detailView } from "../../../../tests/helpers/runtime-views.js"
import { feedChat, feedProject } from "../../../../tests/helpers/feed-projects.js"
import type { AccountHostCapability } from "../../host.js"

const fixture: typeof import("../app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))

function accountHost() {
  let send: (chunk: Uint8Array) => void = () => {}
  let revoke = () => {}
  const connections: AbortSignal[] = []
  const account: AccountHostCapability = {
    machineId: "m", machineName: "Machine", projectId: "project",
    onRevoked(listener) { revoke = listener; return () => { revoke = () => {} } },
    connect(onData, signal) {
      connections.push(signal)
      send = onData
      return new Promise(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }) })
    },
    async open() { throw new Error("Unexpected open") },
    async forget() { throw new Error("Unexpected removal") },
  }
  return {
    account, connections, revoke: () => revoke(),
    publish(...lines: AccountFeedLine[]) { send(new TextEncoder().encode(lines.map(encodeAccountFeedLine).join(""))) },
  }
}

test("the phone shows the machine before the project answers and keeps the host reader across mounts", async () => {
  const host = accountHost()
  const reader = createAccountFeedReader({ connect: host.account.connect })
  const opened: string[] = []
  const account = { ...host.account, reader, async open(id: string) { opened.push(id) } }
  try {
    host.publish({ kind: "project", project: feedProject("project", []) }, { kind: "project", project: feedProject("other", []) })
    for (const cold of [true, false]) {
      const mounted = fixture.mountAppReadiness({ phone: true, cold, account })
      try {
        const screen = find(mounted, "screen-sessions")
        assert.ok(screen)
        const root = find(mounted, "client")
        assert.ok(root)
        assert.match(JSON.stringify(root.properties.style), /--fw-project-0/)
        assert.equal(root.properties["data-theme"], undefined)
        assert.equal(mounted.elements().some(node => node.properties["aria-label"] === "Change color for project"), false)
        assert.match(mounted.textOf(screen), /2 projects/)
        const start = mounted.elements().find(node => node.properties["aria-label"] === "New session in project")
        assert.ok(start)
        if (!cold) {
          mounted.health({ kind: "faulted", since: 1, refusal: { kind: "project-released" } })
          await Bun.sleep(25)
          assert.ok(screen === find(mounted, "screen-sessions"))
        }
        start.click()
        assert.equal(mounted.newChats.length, 0)
      } finally { mounted.dispose() }
      assert.equal(host.connections.length, 1)
      assert.equal(host.connections[0]?.aborted, false)
    }
    assert.deepEqual(opened, ["project", "project"])
  } finally { reader.close() }
})

test("a cold phone makes the account heading actionable when the project appears", () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ phone: true, cold: true, watching: true, account: host.account })
  try {
    host.publish({ kind: "project", project: feedProject("project", []) })
    const screen = find(mounted, "screen-sessions")
    const heading = find(mounted, "toolbar-heading")
    assert.ok(screen && heading)
    assert.match(mounted.textOf(heading), /^Machine/)
    assert.equal(find(mounted, "toolbar-sessions"), undefined)

    mounted.presence("live")
    assert.ok(find(mounted, "screen-sessions") === screen)
    const button = find(mounted, "toolbar-sessions")
    assert.ok(button)
    // A browser cannot replace the old heading with a button that already contains it.
    assert.ok(!mounted.elements().includes(heading), "the button must own a separate heading")
    assert.match(mounted.textOf(button), /^Machine/)
    button.click()
    assert.match(mounted.text(), /Machine1 project open/)
  } finally { mounted.dispose() }
})

test("the attached chat stays findable while the machine list loads", () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ phone: true, account: host.account })
  try {
    const screen = find(mounted, "screen-sessions")
    assert.ok(screen)
    assert.doesNotMatch(mounted.textOf(screen), /0 projects/)
    const row = find(mounted, "session-title")
    assert.ok(row)
    assert.equal(mounted.textOf(row), "Chat")
    for (const id of ["project", "other"]) host.publish({ kind: "project", project: feedProject(id, [], { label: "same" }) })
    assert.match(mounted.textOf(screen), /2 projects/)
    assert.match(mounted.textOf(screen), /roject · same/)
    assert.match(mounted.textOf(screen), /other · same/)
  } finally { mounted.dispose() }
})

test("a cold phone consumes the search on its list when the destination becomes ready", async () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ phone: true, cold: true, account: host.account, initialAccountTarget: { kind: "search", query: "target" } })
  try {
    host.publish({ kind: "project", project: feedProject("project", []) })
    const search = mounted.elements().find(node => node.properties.type === "search")
    assert.ok(search)
    assert.equal(search.properties.value, "")
    let handled = 0
    Object.assign(mounted.props.host, { onAccountTargetHandled: () => { handled++ } })
    mounted.publish("usable", "/workspace")
    await Bun.sleep(25)
    assert.equal(handled, 1)
    assert.equal(search.properties.value, "target")
    assert.equal(search.properties.placeholder, "Search this project")
    assert.equal(find(mounted, "sheet"), undefined)
  } finally { mounted.dispose() }
})

test("a plain selection clears the host handoff once without selecting a second time", async () => {
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true, cold: true, account: accountHost().account, initialAccountTarget: { kind: "session", sessionId: "chat" } })
  try {
    let handled = 0
    let selections = 0
    Object.assign(mounted.props.host, { onAccountTargetHandled: () => { handled++ } })
    Object.assign(mounted.props.actions, { selectSession: () => { selections++ } })
    mounted.publish("usable", "/workspace")
    await Bun.sleep(25)
    assert.equal(handled, 1)
    assert.equal(selections, 0)
  } finally { mounted.dispose() }
})

test("removing a focused project leaves Escape with the sessions sheet", () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ account: { ...host.account, async forget(id) {
    host.publish({ kind: "project.removed", project: id })
    return "removed"
  } } })
  try {
    host.publish({ kind: "project", project: feedProject("other", []) })
    mounted.command({ type: "openSheet", sheet: "sessions" })
    const button = mounted.elements().find(node => node.properties["aria-label"] === "Remove other from list")
    const sheet = find(mounted, "sheet")
    assert.ok(button && sheet)
    button.focus()
    button.click()
    assert.ok(!mounted.elements().includes(button))
    const focused = button.ownerDocument.activeElement
    assert.ok(focused && sheet.contains(focused))
  } finally { mounted.dispose() }
})

test("run actions recheck the destination's current control and dispatch only to the named chat", async () => {
  for (const action of ["interrupt", "resume"] as const) {
    for (const running of [true, false]) {
      const writes: string[] = []
      const connection = fakeRuntimeConnection({
        queries: { sessionDetail: ({ sessionId }) => ({ view: detailView({
          ...catalogRow(sessionId, "Chat"), activity: running ? "thinking" : "idle", admittedActions: ["chat.resume", "chat.interrupt"],
        }) }) },
        mutations: {
          "chat.interrupt": ({ sessionId }) => { writes.push(`interrupt:${sessionId}`); return { ok: true } },
          "chat.resume": ({ sessionId }) => { writes.push(`resume:${sessionId}`); return { ok: true } },
        },
      })
      const mounted = fixture.mountAppReadiness({ connection, account: accountHost().account, initialAccountTarget: { kind: "session", sessionId: "chat", action } })
      try {
        await Bun.sleep(1)
        if (running === (action === "interrupt")) assert.deepEqual(writes, [`${action}:chat`])
        else {
          assert.deepEqual(writes, [])
          assert.match(mounted.text(), /no longer available/)
        }
      } finally { mounted.dispose() }
    }
  }
})

test("only the visible sheet gets a destination search, and only once", async () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ cold: true, account: host.account, initialAccountTarget: { kind: "search", query: "needle" } })
  try {
    mounted.layout()
    host.publish({ kind: "project", project: feedProject("project", []) })
    mounted.publish("usable", "/workspace")
    await Bun.sleep(25)
    const searches = () => mounted.elements().filter(node => node.properties.type === "search")
    assert.deepEqual(searches().map(node => node.properties.value), ["", "needle"])
    const sheet = find(mounted, "sheet")
    const escape = sheet?.properties.onKeyDown
    assert.ok(typeof escape === "function")
    escape({ key: "Escape", preventDefault() {} })
    assert.equal(searches().length, 1)
    mounted.command({ type: "openSheet", sheet: "sessions" })
    assert.deepEqual(searches().map(node => node.properties.value), ["", ""])
  } finally { mounted.dispose() }
})

test("a wide remote page with a folded rail still opens a visible search", async () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({
    phone: true, wide: true, cold: true, storage: new Map([["flywheel.rail.collapsed", "1"]]),
    account: host.account, initialAccountTarget: { kind: "search", query: "needle" },
  })
  try {
    mounted.layout()
    host.publish({ kind: "project", project: feedProject("project", []) })
    mounted.publish("usable", "/workspace")
    await Bun.sleep(25)
    assert.equal(find(mounted, "sheet-search")?.properties.value, "needle")
  } finally { mounted.dispose() }
})

test("Back clears a project query and returns to View all at the saved offset", () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ phone: true, account: host.account })
  try {
    host.publish(
      { kind: "project", project: feedProject("project", [], { chats: { kind: "reading" } }) },
      ...Array.from({ length: 11 }, (_, index) => ({ kind: "chat" as const, project: "project", chat: feedChat(String(index), { active: false }) })),
      { kind: "project", project: feedProject("project", []) },
    )
    const more = find(mounted, "session-more")
    const scroller = find(mounted, "rail-list")
    assert.ok(more && scroller)
    scroller.scrollTop = 83
    more.click()
    const search = mounted.elements().find(node => node.properties.type === "search")
    const input = search?.properties.onInput
    assert.ok(search && typeof input === "function")
    input({ currentTarget: { value: "missing" } })
    const back = mounted.elements().find(node => node.properties["aria-label"] === "All projects")
    assert.ok(back)
    back.click()
    assert.equal(search.properties.value, "")
    assert.equal(scroller.scrollTop, 83)
    assert.ok(search.ownerDocument.activeElement === find(mounted, "session-more"))
  } finally { mounted.dispose() }
})

test("one feed drives the page title and header, omits only the viewed question and clears on revocation", () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ phone: true, chat: true, account: host.account })
  try {
    const ask = feedChat("chat", { question: { openedAt: 1 } })
    for (const id of ["project", "other"]) {
      host.publish(
        { kind: "project", project: feedProject(id, [], { chats: { kind: "reading" } }) },
        { kind: "chat", project: id, chat: ask },
        { kind: "project", project: feedProject(id, []) },
      )
    }
    assert.equal(mounted.needsYou.at(-1), 2)
    const header = find(mounted, "toolbar-needs")
    assert.ok(header)
    assert.equal(header.properties["aria-label"], "1 session needs you")
    host.publish({ kind: "chat", project: "other", chat: { ...ask, id: "third" } })
    assert.ok(header === find(mounted, "toolbar-needs"))
    assert.equal(header.properties["aria-label"], "2 sessions need you")
    assert.equal(host.connections.length, 1)
    host.revoke()
    assert.ok(host.connections[0]?.aborted)
    host.publish({ kind: "chat", project: "other", chat: ask })
    assert.equal(mounted.needsYou.at(-1), 0)
    assert.equal(find(mounted, "toolbar-needs"), undefined)
  } finally { mounted.dispose() }
})

test("a project New opens the phone composer once, only after admission, without sending a message", async () => {
  const host = accountHost()
  const mounted = fixture.mountAppReadiness({ phone: true, cold: true, account: host.account, initialAccountTarget: { kind: "new" } })
  try {
    assert.equal(mounted.newChats.length, 0)
    mounted.publish("usable", "/workspace")
    await Bun.sleep(25)
    assert.equal(mounted.newChats.length, 1)
    assert.notEqual(find(mounted, "pane")?.properties.inert, true)
    mounted.health({ kind: "healthy" })
    await Bun.sleep(25)
    assert.equal(mounted.newChats.length, 1)
    assert.deepEqual(mounted.sent(), [])
  } finally { mounted.dispose() }
  assert.ok(host.connections[0]?.aborted)
})

test("pins persist across list mounts but never cross a project or machine with the same chat ID", () => {
  const storage = new Map<string, string>()
  for (const [machineId, action] of [["one", "pin"], ["two", "absent"], ["one", "unpin"], ["one", "absent"]] as const) {
    const host = accountHost()
    const mounted = fixture.mountAppReadiness({ phone: true, chat: true, account: { ...host.account, machineId }, storage })
    try {
      for (const id of ["project", "other"]) host.publish(
        { kind: "project", project: feedProject(id, [], { chats: { kind: "reading" } }) },
        { kind: "chat", project: id, chat: feedChat("chat", { title: `${id} work` }) },
        { kind: "project", project: feedProject(id, []) },
      )
      const button = (label: string) => mounted.elements().find(node => node.properties["aria-label"] === label)
      assert.ok(button("Pin project work"))
      const other = action === "unpin" ? "Unpin other work" : "Pin other work"
      const control = button(other)
      assert.ok(control)
      if (action === "absent") continue
      const toggle = (label: string) => {
        const click = button(label)?.properties.onClick
        assert.ok(typeof click === "function")
        click({ stopPropagation() {} })
      }
      toggle(other)
      assert.ok(control === button(action === "unpin" ? "Pin other work" : "Unpin other work"))
      const toolbar = find(mounted, "toolbar-chat")
      const mark = mounted.elements().find(node => node.properties.class === "session-mark" && toolbar?.contains(node))
      assert.ok(mark)
      assert.equal(mark.textContent, "")
      toggle("Pin project work")
      assert.equal(mark.textContent, "★")
      toggle("Unpin project work")
      assert.equal(mark.textContent, "")
    } finally { mounted.dispose() }
  }
})

test("a row action asks for confirmation on the destination and never acts on a fallback selection", () => {
  for (const sessionId of ["chat", "gone"]) {
    const { account } = accountHost()
    const mounted = fixture.mountAppReadiness({ account, initialAccountTarget: { kind: "session", action: "delete", sessionId } })
    try {
      const question = mounted.elements().find(node => node.properties.role === "alertdialog")
      if (sessionId === "chat") {
        assert.ok(question)
        assert.match(mounted.textOf(question), /Delete "Chat"/)
      } else {
        assert.equal(question, undefined)
        assert.match(mounted.text(), /no longer available/)
      }
    } finally { mounted.dispose() }
  }
})
