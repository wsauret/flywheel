import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionTitlePatch } from "../../../../src/protocol/runtime/app-service-types.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { accountHost } from "../sessions/rows/account-host-fixture.js"

const fixture: typeof import("../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })

test("a rename that fails keeps its dialog, the typed names and the reason, and the next try works", async () => {
  const renames: unknown[] = []
  let answer = Promise.withResolvers<{ ok: true } | { ok: false; error: string }>()
  const mounted = fixture.mountAppReadiness({ phone: true, account: accountHost().account })
  Object.assign(mounted.props.session.workspace, { rename: async (id: string, patch: SessionTitlePatch) => {
    renames.push([id, patch])
    const result = await answer.promise
    if (!result.ok) throw new Error(result.error)
  } })
  const dialog = () => mounted.elements().find(node => node.properties.role === "dialog")
  const input = (id: string) => mounted.elements().find(node => node.properties.id === id)!
  const type = (id: string, value: string) => {
    const event = input(id).properties.onInput
    assert.ok(typeof event === "function")
    event({ currentTarget: Object.assign(input(id), { value }) })
  }
  const button = (label: string) => mounted.elements().find(node => dialog()?.contains(node) && node.tag === "button" && mounted.textOf(node) === label)!
  const rename = () => {
    const click = mounted.elements().find(node => node.properties["aria-label"] === "Rename Chat")?.properties.onClick
    assert.ok(typeof click === "function")
    click({ stopPropagation() {} })
  }
  try {
    rename()
    const opened = dialog()
    assert.ok(opened)
    type("dialog-input", "My typed name")
    type("dialog-secondary-input", "Typed tab")
    button("Rename").click()
    button("Rename").click()
    assert.equal(button("Rename").properties["aria-busy"], true)
    assert.equal(input("dialog-input").properties.readOnly, true)
    answer.resolve({ ok: false, error: "The machine is busy." })
    await Bun.sleep(1)
    assert.ok(dialog() === opened)
    assert.match(mounted.textOf(opened), /The machine is busy\./)
    assert.equal(input("dialog-input").properties.value, "My typed name")
    assert.equal(button("Rename").properties["aria-busy"], undefined)
    answer = Promise.withResolvers()
    answer.resolve({ ok: true })
    button("Rename").click()
    await Bun.sleep(1)
    assert.equal(dialog(), undefined)
    const patch = ["chat", { title: "My typed name", shortTitle: "Typed tab" }]
    assert.deepEqual(renames, [patch, patch])
    // Cancel works during the wait, and a later failure has no dialog to say it in.
    answer = Promise.withResolvers()
    rename()
    type("dialog-input", "Another name")
    button("Rename").click()
    button("Cancel").click()
    assert.equal(dialog(), undefined)
    answer.resolve({ ok: false, error: "Too slow" })
    await Bun.sleep(1)
    assert.doesNotMatch(mounted.text(), /Too slow/)
  } finally { mounted.dispose() }
})
