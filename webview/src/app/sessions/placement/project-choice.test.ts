import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot } from "solid-js"
import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import { createAccountSessions } from "../../../client/session/account/account-sessions.js"
import type { AccountHostCapability, AccountTarget } from "../../../host.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { fakeClient } from "../../client-context-fixture.js"
import { accountHost } from "../rows/account-host-fixture.js"
import { openProject } from "../session-actions.js"

const fixture: typeof import("../../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))

/** An account host whose opens wait. `left` holds the projects that the page left for. */
function slowHost() {
  const host = accountHost()
  const opens: { readonly id: string; readonly target: AccountTarget; answer(): void }[] = []
  const left: string[] = []
  const account: AccountHostCapability = {
    ...host.account,
    async open(id, target, leave = async commit => { commit() }) {
      const opened = Promise.withResolvers<void>()
      opens.push({ id, target, answer: opened.resolve })
      await opened.promise
      await leave(() => { left.push(id) })
    },
  }
  return { ...host, account, opens, left }
}

/** Lists this project and two others, each with its sessions. */
function publishProjects(host: ReturnType<typeof slowHost>) {
  host.publish(
    ...[["project", "chat"], ["b", "b1", "b2"], ["c", "c1"]].flatMap(([project = "", ...chats]) => [
      { kind: "project" as const, project: feedProject(project, [], { chats: { kind: "reading" } }) },
      ...chats.map(id => ({ kind: "chat" as const, project, chat: feedChat(id) })),
      { kind: "project" as const, project: feedProject(project, []) },
    ]), { kind: "ready" },
  )
}

for (const phone of [true, false]) test(`the newest choice decides while another project opens on the ${phone ? "phone" : "desktop page"}`, async () => {
  const choices = {
    "a session of this project": { choose: "chat:project/chat", left: [] },
    "a second session of the same project": { choose: "chat:b/b2", left: ["b"] },
    "a session of a third project": { choose: "chat:c/c1", left: ["c"] },
  }
  for (const [choice, { choose, left }] of Object.entries(choices)) {
    const host = slowHost()
    const mounted = fixture.mountAppReadiness({ phone, wide: !phone, account: host.account })
    try {
      mounted.layout()
      publishProjects(host)
      const row = (key: string) => mounted.elements().find(node => node.properties["data-row-key"] === key)!
      row("chat:b/b1").click()
      assert.match(mounted.text(), /Opening b\.\.\./)
      assert.equal(row("chat:b/b1").properties["aria-busy"], true)
      assert.equal(row("chat:b/b2").properties["aria-busy"], undefined)
      row("chat:b/b1").click()
      assert.equal(host.opens.length, 1, "a repeated tap joins the open that runs")
      row(choose).click()
      if (left.length === 0) assert.doesNotMatch(mounted.text(), /Opening/)
      else assert.equal(row(choose).properties["aria-busy"], true)
      // The older open answers last, so neither its answer nor its place in the queue can decide.
      for (const open of host.opens.toReversed()) { open.answer(); await Bun.sleep(1) }
      assert.deepEqual(host.left, left, choice)
      assert.doesNotMatch(mounted.text(), /Opening|Try again/)
    } finally { mounted.dispose() }
  }
})

test("closing the preview sheet withdraws the Live preview that waits, and keeps an Open session", async () => {
  const session = { kind: "session", sessionId: "b1" } as const
  for (const { presses, left } of [
    { presses: ["Live preview"], left: undefined },
    { presses: ["Open session"], left: session },
    { presses: ["Live preview", "Open session"], left: session },
  ]) {
    const host = slowHost()
    const mounted = fixture.mountAppReadiness({ wide: true, account: host.account })
    try {
      mounted.layout()
      publishProjects(host)
      const row = mounted.elements().find(node => node.properties["data-row-key"] === "chat:b/b1")!
      const preview = mounted.elements().find(node => row.contains(node) && String(node.properties.class).includes("preview-action"))?.properties.onClick
      assert.ok(typeof preview === "function")
      preview({ stopPropagation() {}, currentTarget: row })
      const press = (name: string) => mounted.elements().find(node => find(mounted, "sheet")?.contains(node) && node.tag === "button" && (mounted.textOf(node) === name || node.properties["aria-label"] === name))!.click()
      for (const name of presses) press(name)
      assert.match(mounted.text(), /Opening b\.\.\./)
      press("Close")
      assert.equal(find(mounted, "sheet"), undefined)
      if (left === undefined) assert.doesNotMatch(mounted.text(), /Opening/)
      else assert.match(mounted.text(), /Opening b\.\.\./)
      for (const open of host.opens.toReversed()) { open.answer(); await Bun.sleep(1) }
      assert.deepEqual(host.left, left ? ["b"] : [], presses.join(", "))
      if (left) assert.deepEqual(host.opens.at(-1)!.target, left)
      assert.doesNotMatch(mounted.text(), /Opening|Try again/)
    } finally { mounted.dispose() }
  }
})

test("a preview from the Sessions sheet of a narrow page withdraws the project open that waits", async () => {
  const host = slowHost()
  const mounted = fixture.mountAppReadiness({ account: host.account })
  try {
    mounted.layout(500, 500)
    publishProjects(host)
    mounted.command({ type: "openSheet", sheet: "sessions" })
    assert.ok(find(mounted, "sheet"))
    const row = (key: string) => mounted.elements().find(node => node.properties["data-row-key"] === key)!
    row("chat:b/b1").click()
    assert.match(mounted.text(), /Opening b\.\.\./)
    const preview = mounted.elements().find(node => row("chat:c/c1").contains(node) && String(node.properties.class).includes("preview-action"))?.properties.onClick
    assert.ok(typeof preview === "function")
    preview({ stopPropagation() {}, currentTarget: row("chat:c/c1") })
    assert.doesNotMatch(mounted.text(), /Opening/)
    host.opens[0]!.answer()
    await Bun.sleep(1)
    assert.deepEqual(host.left, [])
  } finally { mounted.dispose() }
})

test("a choice while the page saves its input to leave is answered, and a place in this project still keeps the page", async () => {
  const host = slowHost()
  await createRoot(async dispose => {
    const reports: string[] = []
    const commits: (() => void)[] = []
    const account = createAccountSessions(host.account)
    const client = fakeClient({
      account, report: (_, message) => { reports.push(message) },
      leaveProject: async (commit, cancelled) => {
        const saved = Promise.withResolvers<void>()
        commits.push(saved.resolve)
        await saved.promise
        if (!cancelled?.aborted) commit()
      },
    })
    try {
      host.publish({ kind: "project", project: feedProject("b", [], { label: "Beta" }) }, { kind: "ready" })
      const session = (sessionId: string) => ({ kind: "session", sessionId }) as const
      const first = openProject(client, "b", session("b1"))
      host.opens[0]!.answer()
      await Bun.sleep(1)
      assert.equal(await openProject(client, "c", session("c1")), false)
      assert.match(reports.join("\n"), /already opens Beta/)
      assert.equal(host.opens.length, 1)
      account.stay()
      const next = openProject(client, "c", session("c1"))
      assert.equal(host.opens.length, 1, "the next departure waits for the input of the one that was withdrawn")
      commits[0]!()
      assert.equal(await first, false)
      await Bun.sleep(1)
      host.opens[1]!.answer()
      await Bun.sleep(1)
      commits[1]!()
      assert.equal(await next, true)
      assert.deepEqual(host.left, ["c"])
      assert.equal(account.opening(), undefined)
    } finally { dispose() }
  })
})

test("a page that visits a project for a live preview returns when the sheet closes, also after a reload", async () => {
  const host = accountHost()
  for (const [control, returns] of [["Close", 1], ["Open session Chat", 0]] as const) {
    let handled = 0
    let back = 0
    const visit = () => {
      const mounted = fixture.mountAppReadiness({ account: { ...host.account, goBack() { back++ } }, initialAccountTarget: { kind: "session", sessionId: "chat", action: "preview" } })
      Object.assign(mounted.props.host, { onAccountTargetHandled: () => { handled++ } })
      return mounted
    }
    visit().dispose()
    const mounted = visit()
    try {
      assert.equal(handled, 0, "a reload opens the preview again")
      const sheet = find(mounted, "sheet")
      assert.ok(sheet)
      mounted.elements().find(node => sheet.contains(node) && node.properties["aria-label"] === control)!.click()
      assert.deepEqual([handled, back], [1, returns])
      assert.equal(find(mounted, "sheet"), undefined)
    } finally { mounted.dispose() }
  }
})
