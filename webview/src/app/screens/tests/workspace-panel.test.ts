import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"

const fixture: typeof import("../../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

const sessionRow = (mounted: Mounted) => mounted.elements().find(node => node.properties["aria-label"] === "Copy ID")

test("a docked panel keeps its nodes, its scroll and the person's focus when another session is selected", async () => {
  for (const sheet of ["status", "background"] as const) {
    const mounted = fixture.mountAppReadiness({ chat: true })
    try {
      await settle()
      mounted.layout()
      mounted.command({ type: "openSheet", sheet })
      await settle()
      const panel = find(mounted, "workspace-panel")
      const body = panel && mounted.elements().find(node => panel.contains(node) && String(node.properties.class).split(" ").includes("sheet-body"))
      const composer = mounted.elements().find(node => node.tag === "textarea")
      assert.ok(panel && body && composer)
      assert.equal(panel.ownerDocument.activeElement?.properties["aria-label"], "Close panel")
      body.scrollTop = 77
      composer.focus()
      mounted.select("chat-1")
      await settle()
      if (sheet === "status") assert.ok(sessionRow(mounted)?.parent?.textContent.includes("chat-1"))
      assert.ok(panel.isConnected && body.isConnected, sheet)
      assert.equal(body.scrollTop, 77)
      assert.equal(composer.ownerDocument.activeElement, composer)
    } finally { mounted.dispose() }
  }
})

test("a workspace destination keeps its nodes, its scroll and its focus when it changes between panel and sheet", async () => {
  for (const sheet of ["status", "background"] as const) {
    let reads = 0
    const connection = fakeRuntimeConnection({ onQuery: () => { reads++ }, queries: { restartReadiness: () => ({ kind: "ready", serviceStart: "one" }) } })
    const mounted = fixture.mountAppReadiness({ chat: true, connection })
    try {
      await settle()
      mounted.layout()
      const composer = mounted.elements().find(node => node.tag === "textarea")
      assert.ok(composer)
      composer.focus()
      mounted.command({ type: "openSheet", sheet })
      await settle()
      const body = mounted.elements().find(node => String(node.properties.class).split(" ").includes("sheet-body"))
      const frame = body?.parent
      const close = mounted.elements().find(node => node.properties["aria-label"] === "Close panel")
      assert.ok(body && frame && close)
      const content = find(mounted, "client-content")
      body.scrollTop = 77
      const before = reads
      for (const docked of [false, true, false]) {
        mounted.layout(docked ? 1000 : 500)
        await settle()
        assert.ok(body.isConnected && close.isConnected, `${sheet} is rebuilt`)
        assert.equal(find(mounted, "workspace-panel") !== undefined, docked)
        assert.equal(find(mounted, "sheet-scrim") !== undefined, !docked)
        assert.equal(frame.properties.role, docked ? "complementary" : "dialog")
        assert.equal(content?.inert === true, !docked, "only a sheet isolates the page")
        assert.equal(body.scrollTop, 77)
        assert.equal(close.ownerDocument.activeElement, close)
      }
      assert.equal(reads, before)
      close.click()
      await settle()
      assert.ok(!body.isConnected)
      assert.equal(composer.ownerDocument.activeElement, composer)
      assert.equal(content?.inert === true, false)
    } finally { mounted.dispose() }
  }
})

test("a page sheet over a docked panel takes the focus, and its close gives the page and the focus back", async () => {
  for (const dock of ["status", "background"] as const) for (const sheet of ["models", "settings", "commands"] as const) {
    const mounted = fixture.mountAppReadiness({ chat: true })
    try {
      await settle()
      mounted.layout()
      const composer = mounted.elements().find(node => node.tag === "textarea")
      assert.ok(composer)
      composer.focus()
      mounted.command({ type: "openSheet", sheet: dock })
      await settle()
      const panel = find(mounted, "workspace-panel")
      const opener = mounted.elements().find(node => node.properties["aria-label"] === "Close panel")
      const page = composer.ownerDocument
      assert.ok(panel && opener && page.activeElement === opener)
      mounted.command({ type: "openSheet", sheet })
      await settle()
      const scrim = find(mounted, "sheet-scrim")
      assert.ok(scrim && page.activeElement && scrim.contains(page.activeElement), `${sheet} over ${dock} has no focus`)
      assert.equal(panel.inert, true)
      mounted.elements().find(node => scrim.contains(node) && node.properties["aria-label"] === "Close")?.click()
      await settle()
      assert.ok(!scrim.isConnected && panel.isConnected)
      assert.equal(opener.closest("[inert]"), null, `${sheet} leaves ${dock} inert`)
      assert.equal(composer.closest("[inert]"), null, `${sheet} leaves the page inert`)
      assert.equal(page.activeElement, opener)
      opener.click()
      await settle()
      assert.ok(!panel.isConnected)
      assert.equal(page.activeElement, composer, `${dock} forgets its own opener`)
    } finally { mounted.dispose() }
  }
})

test("a panel opened from Settings gives the focus back to the control that opened Settings", async () => {
  const mounted = fixture.mountAppReadiness({ chat: true })
  try {
    await settle()
    mounted.layout()
    const composer = mounted.elements().find(node => node.tag === "textarea")
    assert.ok(composer)
    composer.focus()
    mounted.command({ type: "openSheet", sheet: "settings" })
    await settle()
    mounted.command({ type: "openSheet", sheet: "status" })
    await settle()
    const close = mounted.elements().find(node => node.properties["aria-label"] === "Close panel")
    assert.ok(close)
    mounted.layout(500)
    await settle()
    assert.equal(close.ownerDocument.activeElement, close)
    const chosen = mounted.elements().find(node => node.tag === "button" && node !== close && close.closest(".sheet")?.contains(node))
    assert.ok(chosen)
    chosen.focus()
    mounted.layout()
    await settle()
    assert.equal(chosen.ownerDocument.activeElement, chosen, "Settings leaves the focus in the panel alone")
    close.click()
    await settle()
    assert.ok(!close.isConnected)
    assert.equal(composer.ownerDocument.activeElement, composer)
    assert.equal(composer.closest("[inert]"), null)
  } finally { mounted.dispose() }
})

test("a panel that becomes a sheet under an open question leaves the question in front", async () => {
  const connection = fakeRuntimeConnection({ queries: { restartReadiness: () => ({ kind: "ready", serviceStart: "one" }) } })
  const mounted = fixture.mountAppReadiness({ chat: true, connection })
  try {
    await settle()
    mounted.layout()
    mounted.command({ type: "openSheet", sheet: "status" })
    await settle()
    const restart = mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith("Restart"))
    assert.ok(restart)
    restart.focus()
    restart.click()
    await settle()
    const question = mounted.elements().find(node => node.properties.role === "alertdialog")
    const scrim = question?.closest(".scrim")
    assert.ok(question && scrim)
    mounted.layout(500)
    await settle()
    assert.ok(question.isConnected)
    assert.notEqual(scrim.inert, true)
    assert.equal(find(mounted, "sheet-scrim")?.inert, true)
    assert.ok(question.contains(question.ownerDocument.activeElement))
    mounted.elements().find(node => node.tag === "button" && mounted.textOf(node) === "Cancel")?.click()
    await settle()
    assert.equal(restart.ownerDocument.activeElement, restart)
    assert.notEqual(find(mounted, "sheet-scrim")?.inert, true)
  } finally { mounted.dispose() }
})
