import assert from "node:assert/strict"
import { test } from "node:test"

import { mountModelsSheet } from "./models-sheet-loader-fixture.js"

const FAST = {
  providers: [{ name: "Subscription", shortName: "Sub", serving: true }, { name: "API", shortName: "API", serving: false }],
  fastProviders: [{ name: "API", shortName: "API", serving: true }],
  fast: { description: "2x speed, increased usage", cost: { input: 4, output: 20 } },
  cost: { input: 2, output: 10 },
}

/** Taps the Fast switch on screen. */
function flipFast(mounted: ReturnType<typeof mountModelsSheet>): void {
  const flip = mounted.fastSwitch()?.properties.onClick
  if (typeof flip !== "function") throw new TypeError("No Fast switch")
  flip()
}

test("Effort switches Fast for the model in force, prices the models with it, and keeps the row when the model stops offering it", async () => {
  const mounted = mountModelsSheet("model")
  try {
    await mounted.publishSeat({ seatModel: "gpt-5" })
    await mounted.ready()
    mounted.resolveOptions("gpt-5", true, [], FAST)
    await mounted.ready()
    assert.match(mounted.text(), /Fast2x speed, increased usage/)
    assert.match(mounted.text(), /\$2/)
    const control = mounted.fastSwitch()
    const model = mounted.row("gpt-5")
    const detail = mounted.detail("gpt-5")
    assert.deepEqual(detail.serving, ["Sub"])
    assert.equal(control?.properties["aria-checked"], false)
    assert.equal(control?.properties["aria-label"], "Fast")
    flipFast(mounted)
    assert.deepEqual(mounted.detail("gpt-5").serving, ["API"])
    assert.equal(mounted.detail("gpt-5").elements[0], detail.elements[0])
    assert.deepEqual(mounted.settingWrites, [{ kind: "set-fast", on: true }])
    await mounted.ready()
    mounted.resolveOptions("gpt-5", true, [], FAST)
    await mounted.publishSeat({ seatSpeed: "fast" })
    assert.equal(mounted.fastSwitch(), control)
    assert.equal(control?.properties["aria-checked"], true)
    assert.match(mounted.text(), /\$4/)
    assert.doesNotMatch(mounted.text(), /\$2/)
    assert.equal(mounted.row("gpt-5"), model)
    flipFast(mounted)
    assert.deepEqual(mounted.detail("gpt-5").serving, ["Sub"])
    assert.deepEqual(mounted.settingWrites.at(-1), { kind: "set-fast", on: false })
    await mounted.ready()
    mounted.resolveOptions("gpt-5", true, [], FAST)
    await mounted.ready()

    // The next route of the model offers no Fast: the switch goes, its row stays, and the model list keeps its nodes.
    const row = mounted.fastRow()
    assert.ok(row)
    await mounted.publishAuth(2)
    mounted.resolveOptions("gpt-5", true, [], { cost: FAST.cost })
    await mounted.ready()
    assert.equal(mounted.fastSwitch(), undefined)
    assert.equal(mounted.fastRow(), row)
    assert.match(mounted.text(), /Not available for this model/)
    assert.match(mounted.text(), /\$2/)
    assert.equal(mounted.row("gpt-5"), model)
    await mounted.publishSeat({ seatSpeed: undefined })
    assert.equal(mounted.fastRow(), undefined)
    assert.equal(mounted.row("gpt-5"), model)
    await mounted.publishSeat({ seatSpeed: "fast" })
    mounted.click("gpt-5")
    mounted.resolveEfforts(2)
    await mounted.ready()
    assert.match(mounted.text(), /Not available for this model/)
    assert.equal(mounted.fastSwitch(), undefined)
  } finally { mounted.dispose() }
})

test("a model picked after a Fast or an effort change expects the entry that the change left", async () => {
  for (const change of ["fast", "effort"] as const) {
    const mounted = mountModelsSheet("model", { efforts: true })
    try {
      await mounted.publishSeat({ seatModel: "gpt-5" })
      await mounted.ready()
      mounted.resolveOptions("gpt-5", true, [], FAST)
      await mounted.ready()
      const left = { kind: "value", value: { model: "gpt-5", effort: "max" } } as const
      mounted.configure(left)
      if (change === "fast") flipFast(mounted)
      else mounted.click("Max")
      await mounted.ready()
      mounted.resolveOptions("gpt-5", true, [], FAST)
      await mounted.ready()
      mounted.click("gpt-5")
      mounted.resolveEfforts(2)
      await mounted.ready()
      mounted.click("High")
      await mounted.ready()
      assert.deepEqual(mounted.mutations().at(-1)?.expected, left)
    } finally { mounted.dispose() }
  }
})

for (const kind of ["model", "models"] as const) {
  test(`${kind} asks for an effort where a model offers Fast, and saves the speed only when the person changed it`, async () => {
    for (const { speed, flips, saved } of [
      { speed: undefined, flips: 0, saved: undefined },
      { speed: undefined, flips: 2, saved: "standard" },
      { speed: undefined, flips: 1, saved: "fast" },
      { speed: "fast", flips: 0, saved: undefined },
      { speed: "fast", flips: 1, saved: "standard" },
    ] as const) {
      const mounted = mountModelsSheet(kind)
      try {
        await mounted.publishSeat({ seatModel: "other", ...(speed === undefined ? {} : { seatSpeed: speed }) })
        await mounted.ready()
        if (kind === "models") mounted.click("Main agent")
        mounted.resolveOptions("new-model", true, [], { ...FAST, ...(speed === undefined ? {} : { speed }) })
        await mounted.ready()
        assert.ok(mounted.text().includes(speed === "fast" ? "$4" : "$2"))
        if (kind === "model") assert.match(mounted.text(), /Not available for this model/)
        mounted.click("new-model")
        // One effort alone would save at once, with no place to choose Fast.
        mounted.resolveEfforts(1)
        await mounted.ready()
        assert.match(mounted.text(), /2x speed, increased usage/)
        assert.match(mounted.text(), speed === undefined ? /\$2 in · \$10 out/ : /\$4 in · \$20 out/)
        assert.equal(mounted.fastSwitch()?.properties["aria-checked"], speed === "fast")
        const effort = mounted.row("Medium")
        assert.match(mounted.text(), speed === "fast" ? /API/ : /Sub \+1/)
        for (let flip = 0; flip < flips; flip++) {
          flipFast(mounted)
          assert.match(mounted.text(), (speed === "fast") === (flip % 2 === 0) ? /Sub \+1/ : /API/)
        }
        assert.equal(mounted.mutations().length, 0, "the switch waits for the effort")
        assert.match(mounted.text(), (speed === "fast") === (flips % 2 === 0) ? /\$4 in · \$20 out/ : /\$2 in · \$10 out/)
        assert.equal(mounted.row("Medium"), effort)
        mounted.click("Medium")
        await mounted.ready()
        assert.equal(mounted.mutations().length, 1)
        assert.equal(mounted.mutations()[0]?.speed, saved)
      } finally { mounted.dispose() }
    }
  })
}

test("the role list says fast after the effort of a role that runs fast now", async () => {
  const mounted = mountModelsSheet("models", { seat: { speed: "fast", runsFast: true } })
  try {
    await mounted.ready()
    assert.match(mounted.text(), /gpt-5 · medium fast/)
  } finally { mounted.dispose() }
})
