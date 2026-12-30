import assert from "node:assert/strict"
import { test } from "node:test"

import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { mountModelsSheet } from "./models-sheet-loader-fixture.js"

const { mountSeatSwitch }: typeof import("./seat-switch-fixture.js") = await buildMemoryHostFixture(new URL("seat-switch-fixture.tsx", import.meta.url))

/** Compares nodes by identity, because two mounts of one row are deeply equal. */
const assertSame = (actual: readonly unknown[], expected: readonly unknown[], message?: string): void => {
  assert.deepEqual(actual.map((node, index) => node === expected[index]), expected.map(() => true), message)
}

test("the model button keeps its label over a switch, acts for no chat until the shown one's seat is known, and then acts", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    const button = page.button()
    const label = page.buttonText()
    assert.equal(label, "model-onehigh")
    page.hold("auth", "roles")
    await page.select("b")
    assert.equal(page.buttonText(), label)
    assertSame([page.button()], [button])
    assert.ok(!button.properties.disabled, "a disabled button loses the focus and its place")
    assert.deepEqual([button.properties["aria-disabled"], button.properties["aria-busy"]], [true, true])
    page.pressButton()
    assert.deepEqual(page.opened, [])
    await page.answer("auth", "roles")
    assert.equal(page.buttonText(), label)
    assert.ok(!button.properties["aria-disabled"] && !button.properties["aria-busy"])
    page.pressButton()
    assert.deepEqual(page.opened, ["model"])
  } finally { page.dispose() }
})

test("the setup label stays over a switch, and opens Authentication only for the shown chat", async () => {
  const page = mountSeatSwitch({ providers: false })
  try {
    await page.settle()
    await page.select("a")
    assert.equal(page.buttonText(), "Connect a model provider")
    page.hold("auth", "roles")
    await page.select("b")
    assert.equal(page.buttonText(), "Connect a model provider")
    page.pressButton()
    assert.deepEqual(page.opened, [])
    await page.answer("auth", "roles")
    page.pressButton()
    assert.deepEqual(page.opened, ["providers"])
  } finally { page.dispose() }
})

test("the Effort sheet keeps its nodes and its own name over a switch, writes nothing while the next chat's answers are late, and then writes that chat's seat", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    const nodes = [page.effortRow(), page.row("model-one"), page.row("model-two")]
    assert.ok(nodes.every((node) => node !== undefined))
    assert.equal(page.title(), "Effort: Chat a")
    page.hold("auth", "roles", "options", "efforts")
    await page.select("b")
    const steps = [["auth"], ["roles"], ["efforts"]] as const
    for (const step of [[], ...steps] as const) {
      await page.answer(...step)
      assertSame([page.effortRow(), page.row("model-one"), page.row("model-two")], nodes, `after ${step.join("")}`)
      assert.equal(page.title(), "Effort: Chat a")
      assert.match(page.sheet(), /Updating…/)
      await page.press("Medium")
      await page.press("model-two")
      assert.deepEqual(page.writes(), [])
    }
    await page.answer("options")
    assertSame([page.effortRow(), page.row("model-one"), page.row("model-two")], nodes)
    assert.equal(page.title(), "Effort: Chat b")
    assert.doesNotMatch(page.sheet(), /Updating…/)
    await page.press("Medium")
    assert.deepEqual(page.writes().map((write) => "scope" in write && write.scope), [{ kind: "session", sessionId: "b" }])
  } finally { page.dispose() }
})

test("a failed read of the next chat's models takes the old rows away with the reason, and Retry reads them", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    page.hold("options")
    await page.select("b")
    assert.ok(page.row("model-two"))
    await page.fail("options")
    assert.ok(!page.row("model-two"))
    assert.match(page.sheet(), /Could not read the models: offline/)
    await page.press("Retry")
    assert.ok(page.row("model-two"))
    assert.equal(page.title(), "Effort: Chat b")
  } finally { page.dispose() }
})

test("a seat that cannot be read takes the old rows away with the reason, writes nothing, and Retry reads it", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    page.hold("auth")
    await page.select("b")
    assert.ok(page.row("model-two"))
    await page.fail("auth")
    assert.ok(!page.row("model-two"))
    assert.match(page.sheet(), /Could not read the models: offline/)
    assert.deepEqual(page.writes(), [])
    await page.press("Retry")
    assert.ok(page.row("model-two"))
    assert.equal(page.title(), "Effort: Chat b")
  } finally { page.dispose() }
})

test("the Effort row keeps its node when another client changes the model, waits for that model's stops, and leaves when it has none", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    const row = page.effortRow()
    assert.ok(row)
    page.hold("efforts")
    await page.serve("a", "model-two")
    assertSame([page.effortRow()], [row])
    await page.press("Medium")
    assert.deepEqual(page.writes(), [])
    assert.match(page.buttonText(), /^model-two/)
    await page.answer("efforts")
    assertSame([page.effortRow()], [row])
    await page.press("Medium")
    assert.deepEqual(page.writes().map((write) => "model" in write && write.model), ["model-two"])
    await page.serve("a", "plain")
    assert.ok(!page.effortRow())
  } finally { page.dispose() }
})

test("a failed read of the next chat's roles takes the old rows away with the reason, and Retry works until it answers", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    page.hold("roles")
    await page.select("b")
    assert.ok(page.row("model-two"))
    await page.fail("roles")
    assert.ok(!page.row("model-two"))
    assert.equal(page.title(), "Effort: Chat b")
    assert.match(page.sheet(), /Could not read the models: offline/)
    assert.ok(!page.button().properties["aria-disabled"], "the button opens the sheet that says why")
    page.hold("roles")
    await page.press("Retry")
    assert.match(page.sheet(), /Could not read the models: offline/)
    assert.equal(page.retry()?.properties["aria-busy"], true)
    await page.fail("roles")
    assert.match(page.sheet(), /Could not read the models: offline/)
    await page.press("Retry")
    assert.ok(page.row("model-two"))
    assert.equal(page.title(), "Effort: Chat b")
    await page.press("Medium")
    assert.deepEqual(page.writes().map((write) => "scope" in write && write.scope), [{ kind: "session", sessionId: "b" }])
  } finally { page.dispose() }
})

test("a failed reread of the shown chat's roles keeps its rows and its reason, also while Retry reads, until Retry answers", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    const nodes = [page.effortRow(), page.row("model-one"), page.row("model-two")]
    const newer = () => { const { seat } = page.state(); return seat.kind === "ready" ? seat.newer?.kind : seat.kind }
    page.hold("roles")
    await page.openLane()
    await page.fail("roles")
    assert.equal(newer(), "failed")
    assert.match(page.sheet(), /Not updated/)
    page.hold("roles")
    await page.press("Retry")
    assert.equal(newer(), "reading")
    assert.match(page.sheet(), /Updating…/)
    assert.match(page.sheet(), /Not updated: offline/)
    await page.answer("roles")
    assert.equal(newer(), undefined)
    assert.doesNotMatch(page.sheet(), /Not updated|Updating/)
    assertSame([page.effortRow(), page.row("model-one"), page.row("model-two")], nodes)
  } finally { page.dispose() }
})

test("with no chat, Retry of a seat or of its efforts keeps its button and the reason until it answers, also when it fails again", async () => {
  for (const [first, reason] of [["options", /Could not read the models: offline/], ["efforts", /Could not read the efforts: offline/]] as const) {
    const page = mountSeatSwitch()
    try {
      await page.settle()
      page.hold(first)
      await page.leaveChats()
      assert.equal(page.state().sessionId, undefined)
      await page.fail(first)
      assert.match(page.sheet(), reason)
      const retry = page.retry()
      page.hold(first)
      await page.press("Retry")
      assert.match(page.sheet(), reason)
      assertSame([page.retry()], [retry])
      assert.equal(retry?.properties["aria-busy"], true)
      await page.fail(first)
      assert.match(page.sheet(), reason)
      assertSame([page.retry()], [retry])
      assert.equal(retry?.properties["aria-busy"], undefined)
      await page.press("Retry")
      assert.ok(page.effortRow())
      assert.doesNotMatch(page.sheet(), /Reading…|Could not read/)
    } finally { page.dispose() }
  }
})

test("the Effort sheet does not give the reason of the last chat's failed read for the next seat after Retry", async () => {
  for (const [read, reason] of [["options", /Could not read the models: offline/], ["efforts", /Could not read the efforts: offline/]] as const) {
    const page = mountSeatSwitch()
    try {
      await page.settle()
      await page.select("a")
      page.hold(read)
      await page.select("b")
      await page.fail(read)
      assert.match(page.sheet(), reason)
      page.hold(read)
      await page.press("Retry")
      assert.match(page.sheet(), reason)
      await page.leaveChats()
      assert.doesNotMatch(page.sheet(), /Could not read/)
      assert.match(page.sheet(), /Reading…/)
      await page.answer(read)
      assert.ok(page.effortRow())
    } finally { page.dispose() }
  }
})

test("the page of a picked model's efforts does not give the reason of the last seat's failed read for the next seat after Retry", async () => {
  const page = mountSeatSwitch()
  try {
    await page.settle()
    await page.select("a")
    await page.press("model-two")
    assert.equal(page.title(), "Effort for model-two: Chat a")
    page.hold("efforts")
    await page.select("b")
    await page.fail("efforts")
    assert.match(page.sheet(), /Could not read the efforts: offline/)
    page.hold("efforts")
    await page.press("Retry")
    assert.match(page.sheet(), /Could not read the efforts: offline/)
    await page.leaveChats()
    assert.doesNotMatch(page.sheet(), /Could not read/)
    assert.match(page.sheet(), /Reading…/)
    await page.answer("efforts")
    assert.match(page.title(), /^Effort for model-two/)
    assert.match(page.sheet(), /Medium/)
  } finally { page.dispose() }
})

test("Both writes nothing until the profile of new sessions is known, and says why when it cannot be read", async () => {
  for (const defaultAuth of [{ kind: "reading" }, { kind: "failed", cause: new Error("offline") }] as const) {
    const mounted = mountModelsSheet("models", { defaultAuth })
    try {
      await mounted.ready()
      const both = mounted.row("Both")
      mounted.click("Both")
      await mounted.ready()
      const queries = mounted.queryCount()
      if (defaultAuth.kind === "reading") {
        assert.match(mounted.text(), /Updating…/)
        mounted.click("Main agent")
        mounted.click("Reset every role")
      } else {
        assert.match(mounted.text(), /Could not read the roles: offline/)
        assert.equal(mounted.row("Reset every role"), undefined)
        assert.ok(mounted.row("Retry"))
      }
      assert.deepEqual([mounted.queryCount(), mounted.prompts, mounted.mutations()], [queries, [], []])
      await mounted.publishAuth(1, "defaults")
      assert.ok(mounted.row("Both") === both)
      mounted.click("Reset every role")
      mounted.settleConfirmation(true)
      await mounted.ready()
      assert.deepEqual(mounted.mutations().map(({ type, scope }) => [type, scope]), [["model.reset_assignments", { kind: "defaults-and-session", sessionId: "session-a" }]])
    } finally { mounted.dispose() }
  }
})
