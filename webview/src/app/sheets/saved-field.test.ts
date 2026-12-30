import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"

const fixture: typeof import("../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

test("a saved field closes on the value that it saved", async () => {
  const mounted = fixture.mountAppReadiness({
    written: { headerTabs: 4 },
    connection: fakeRuntimeConnection({ mutations: { "config.mutate": () => ({ kind: "committed", revision: 1 }) } }),
  })
  try {
    await settle()
    mounted.capture()("header")
    await settle()
    const value = mounted.elements().find(node => node.properties["aria-label"] === "Tabs always shown: 1. Tap to change.")
    assert.ok(value)
    value.click()
    const input = mounted.elements().find(node => node.tag === "input" && node.properties["aria-label"] === "Tabs always shown")
    const { onInput, onKeyDown } = input?.properties ?? {}
    assert.ok(typeof onInput === "function" && typeof onKeyDown === "function")
    onInput({ currentTarget: { value: "4" } })
    onKeyDown({ key: "Enter", preventDefault() {}, stopPropagation() {} })
    for (let turn = 0; value.properties.hidden && turn < 60; turn++) await Promise.resolve()
    assert.equal(value.properties.hidden, false)
    assert.equal(value.textContent, "4")
    assert.ok(mounted.elements().includes(value))
  } finally { mounted.dispose() }
})
