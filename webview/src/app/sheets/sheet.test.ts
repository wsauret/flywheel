import assert from "node:assert/strict"
import { test } from "node:test"

import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { settle } from "../../test-support/session-connection-fixture.js"

const { mountAppReadiness }: typeof import("../app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })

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
