import assert from "node:assert/strict"
import { test } from "node:test"

import { commandCatalogs } from "../../../../tests/helpers/command-catalog.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { settle } from "../../test-support/session-connection-fixture.js"

const { mountAppReadiness }: typeof import("../app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })

for (const sheet of ["sessions", "commands", "theme"] as const) {
  test(`${sheet} opens with search outside the scrolling results`, async () => {
    // The phone has a separate Sessions screen, not a sheet.
    const phone = sheet !== "sessions"
    const mounted = mountAppReadiness({ phone, chat: true, sessionCount: 30, ...commandCatalogs()[0] })
    try {
      await settle()
      mounted.command(sheet === "theme" ? { type: "openSurface", surface: sheet } : { type: "openSheet", sheet })
      const search = mounted.elements().find(node => node.properties.class === "sheet-search")
      assert.ok(search)
      const dialog = search.closest(".sheet")
      const focus = search.ownerDocument.activeElement
      assert.ok(dialog && focus && dialog.contains(focus))
      if (phone) assert.notEqual(focus.tag, "input")
      assert.ok(!search.closest(".sheet-body"), "revealing a list or selected row must not scroll search away")
      const input = search.properties.onInput
      assert.ok(typeof input === "function")
      const before = mounted.textOf(dialog)
      search.focus()
      input({ currentTarget: { value: "no matching entry" } })
      assert.notEqual(mounted.textOf(dialog), before)
      assert.ok(search.isConnected && search.ownerDocument.activeElement === search)
    } finally { mounted.dispose() }
  })
}

test("a width change leaves the input with the sheet over Settings, and Back returns to the row that opened it", async () => {
  const mounted = mountAppReadiness({ chat: true })
  try {
    await settle()
    mounted.command({ type: "openSheet", sheet: "settings" })
    const click = (label: string) => {
      const button = mounted.elements().find(node => node.tag === "button" && mounted.textOf(node).startsWith(label))
      assert.ok(button && typeof button.properties.onClick === "function", label)
      button.focus()
      button.properties.onClick()
      return button
    }
    click("Agents & workflows")
    const opener = click("Built-in instructions")
    const inert = () => mounted.elements().filter(node => String(node.properties.class).split(" ").includes("sheet-scrim")).map(node => node.inert)
    assert.deepEqual(inert(), [true, false])
    mounted.layout()
    assert.deepEqual(inert(), [true, false])
    click("Back to Settings")
    assert.deepEqual(inert(), [false])
    assert.ok(opener.ownerDocument.activeElement === opener)
  } finally { mounted.dispose() }
})
