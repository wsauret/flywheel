import assert from "node:assert/strict"
import { test } from "node:test"

import { mountModelsSheet } from "./models-sheet-loader-fixture.js"

/** Compares nodes by identity, because two mounts of one row are deeply equal. */
const assertSame = (actual: readonly unknown[], expected: readonly unknown[], message?: string): void => {
  assert.deepEqual(actual.map((node, index) => node === expected[index]), expected.map(() => true), message)
}

/** Whether each control says that it waits while it stays focusable. */
const waits = (controls: readonly (ReturnType<ReturnType<typeof mountModelsSheet>["row"]>)[]): readonly boolean[] => controls.map((node) => {
  assert.ok(node && !node.properties.disabled, "a disabled control loses the focus")
  return node.properties["aria-disabled"] === true
})

const OWNERS = [
  ["the session", (mounted: ReturnType<typeof mountModelsSheet>) => mounted.selectSession("session-b")],
  ["the profile", (mounted: ReturnType<typeof mountModelsSheet>) => mounted.publishAuth(2, "session", 2, true)],
  ["the seat in use", (mounted: ReturnType<typeof mountModelsSheet>) => mounted.publishSeat({ seatSlot: { kind: "role", roleId: "explorer" } })],
] as const

for (const [name, change] of OWNERS) {
  test(`Effort keeps its rows when ${name} changes, holds a choice until its own rows arrive, and gives the reason when they cannot`, async () => {
    const mounted = mountModelsSheet("model", { efforts: true })
    const fast = { fast: { cost: { input: 8, output: 40 } } }
    try {
      await mounted.ready()
      mounted.resolveOptions("gpt-5", true, [], fast)
      await mounted.ready()
      const controls = () => [mounted.row("gpt-5"), mounted.row("Max"), mounted.fastSwitch()]
      const before = controls()
      assert.deepEqual(waits(before), [false, false, false])
      await change(mounted)
      assertSame(controls(), before)
      assert.deepEqual(waits(before), [true, true, true])
      assert.match(mounted.text(), /Updating…/)
      const reads = mounted.queries.filter(({ type }) => type === "effortOptions").length
      mounted.click("gpt-5")
      mounted.click("Max")
      mounted.flipFast()
      await mounted.ready()
      assert.equal(mounted.queries.filter(({ type }) => type === "effortOptions").length, reads)
      assert.deepEqual([mounted.mutations(), mounted.settingWrites], [[], []])
      mounted.rejectOptions()
      await mounted.ready()
      assert.ok(!mounted.row("gpt-5"))
      assert.match(mounted.text(), /Could not read the models: offline/)
      mounted.click("Retry")
      await mounted.ready()
      mounted.resolveOptions("gpt-5", true, [], fast)
      await mounted.ready()
      assert.deepEqual(waits(controls()), [false, false, false])
      mounted.click("gpt-5")
      await mounted.ready()
      assert.equal(mounted.queries.filter(({ type }) => type === "effortOptions").length, reads + 1)
    } finally { mounted.dispose() }
  })

  test(`the efforts of a picked model stay when ${name} changes, wait, and then save to the new target without the switch moved for the old one`, async () => {
    const mounted = mountModelsSheet("model")
    const fast = { fast: { cost: { input: 8, output: 40 } } }
    try {
      await mounted.ready()
      mounted.resolveOptions("new-model", true, [], fast)
      await mounted.ready()
      mounted.click("new-model")
      await mounted.ready()
      mounted.resolveEfforts(2)
      await mounted.ready()
      const row = mounted.row("High")
      const toggle = mounted.fastSwitch()
      assert.ok(row && toggle)
      mounted.flipFast()
      assert.equal(toggle.properties["aria-checked"], true)
      assert.equal(mounted.title(), "Effort for new-model: Session A")
      await change(mounted)
      assertSame([mounted.row("High"), mounted.fastSwitch()], [row, toggle])
      assert.deepEqual([mounted.title(), toggle.properties["aria-checked"]], ["Effort for new-model: Session A", true], "the page is still the old target's")
      assert.deepEqual(waits([row, toggle]), [true, true])
      mounted.click("High")
      await mounted.ready()
      assert.deepEqual(mounted.mutations(), [])
      mounted.resolveOptions("new-model", true, [], fast)
      await mounted.ready()
      assert.deepEqual([mounted.title(), toggle.properties["aria-checked"]], [`Effort for new-model: ${name === "the session" ? "Session B" : "Session A"}`, false])
      assert.deepEqual(waits([row, toggle]), [true, true])
      mounted.click("High")
      mounted.flipFast()
      await mounted.ready()
      assert.deepEqual([mounted.mutations(), toggle.properties["aria-checked"]], [[], false], "the efforts of the old target are not the new one's")
      mounted.resolveEfforts(2)
      await mounted.ready()
      assertSame([mounted.row("High"), mounted.fastSwitch()], [row, toggle])
      assert.deepEqual(waits([row, toggle]), [false, false])
      mounted.click("High")
      await mounted.ready()
      assert.deepEqual(mounted.mutations().map(({ type, scope, slot, model, effort, speed }) => ({ type, scope, slot, model, effort, speed })), [{
        type: "model.save_effort", scope: { kind: "session", sessionId: name === "the session" ? "session-b" : "session-a" },
        slot: { kind: "role", roleId: name === "the seat in use" ? "explorer" : "chat" }, model: "new-model", effort: "high", speed: undefined,
      }])
    } finally { mounted.dispose() }
  })
}

test("a moved Fast switch stays moved while its own seat is read again", async () => {
  const mounted = mountModelsSheet("model")
  const fast = { fast: { cost: { input: 8, output: 40 } } }
  try {
    await mounted.ready()
    mounted.resolveOptions("new-model", true, [], fast)
    await mounted.ready()
    mounted.click("new-model")
    await mounted.ready()
    mounted.resolveEfforts(2)
    await mounted.ready()
    mounted.flipFast()
    await mounted.publishAuth(2)
    assert.match(mounted.text(), /Updating…/)
    assert.deepEqual(waits([mounted.row("High"), mounted.fastSwitch()]), [false, false])
    mounted.resolveOptions("new-model", true, [], fast)
    await mounted.ready()
    mounted.click("High")
    await mounted.ready()
    assert.deepEqual(mounted.mutations().map(({ speed }) => speed), ["fast"])
  } finally { mounted.dispose() }
})

test("the efforts of a picked model give way to the models when the new target does not offer it", async () => {
  const mounted = mountModelsSheet("model")
  try {
    await mounted.ready()
    mounted.resolveOptions("new-model")
    await mounted.ready()
    mounted.click("new-model")
    await mounted.ready()
    mounted.resolveEfforts(2)
    await mounted.ready()
    await mounted.selectSession("session-b")
    assert.ok(mounted.row("High"))
    mounted.resolveOptions("other-model")
    await mounted.ready()
    assert.ok(!mounted.row("High"))
    assert.ok(mounted.row("other-model"))
  } finally { mounted.dispose() }
})