import assert from "node:assert/strict"
import { test } from "node:test"

import { mountModelsSheet } from "../models-sheet-loader-fixture.js"

test("both model sheets state every price of a model: on its effort page, or in the row of a model that opens none", async () => {
  const cost = { input: 2, output: 10, cacheRead: 0.5 }
  for (const kind of ["models", "model"] as const) {
    const mounted = mountModelsSheet(kind)
    try {
      await mounted.ready()
      if (kind === "models") mounted.click("Main agent")
      mounted.resolveOptions("plain-model", true, [], { cost, efforts: [] })
      await mounted.ready()
      assert.equal(mounted.detail("plain-model").text, "$0.50 cached · $10 out")
      await mounted.publishAuth(2)
      mounted.resolveOptions("plain-model", true, [], { cost })
      await mounted.ready()
      assert.equal(mounted.detail("plain-model").text, "")
      mounted.click("plain-model")
      mounted.resolveEfforts(2)
      await mounted.ready()
      assert.match(mounted.text(), /PricePer million tokens\$2 in · \$0\.50 cached · \$10 out/)
      assert.equal(mounted.fastSwitch(), undefined)
      mounted.click("Back")
      await mounted.ready()
      mounted.dropOptions()
      await mounted.publishAuth(3)
      mounted.resolveOptions("Main agent default", true, [], { model: null, inherit: true, inheritModel: "plain-model", cost })
      await mounted.ready()
      assert.equal(mounted.detail("Main agent default").text, "inherits plain-model · $0.50 cached · $10 out")
    } finally { mounted.dispose() }
  }
})

test("both model sheets filter the models by name, and Back from the efforts finds the filter and the place in the list", async () => {
  for (const kind of ["models", "model"] as const) {
    const mounted = mountModelsSheet(kind)
    try {
      await mounted.ready()
      if (kind === "models") mounted.click("Main agent")
      mounted.resolveModels("gpt-5", "claude-opus", "claude-sonnet")
      await mounted.ready()
      const input = mounted.filter()
      const kept = mounted.row("claude-sonnet")
      assert.ok(input && kept)
      mounted.typeFilter("nothing")
      assert.match(mounted.text(), /No matching models\./)
      mounted.typeFilter(" Claude ")
      assert.doesNotMatch(mounted.text(), /No matching models|gpt-5/)
      assert.match(mounted.text(), /Mid.*claude-opus.*claude-sonnet/)
      assert.equal(mounted.filter(), input, "typing keeps the field")

      const body = mounted.body()
      const scrolled = body?.properties.onScroll
      if (!body || typeof scrolled !== "function") throw new TypeError("Missing sheet body")
      body.scrollTop = 180
      scrolled({})
      mounted.click("claude-sonnet")
      mounted.resolveEfforts(2)
      await mounted.ready()
      assert.ok(mounted.row("High"))
      assert.equal(body.scrollTop, 0)
      mounted.click("Back")
      await mounted.ready()
      assert.equal(mounted.filter()?.properties.value, " Claude ")
      assert.ok(mounted.row("claude-sonnet"))
      assert.equal(mounted.row("gpt-5"), undefined)
      assert.equal(body.scrollTop, 180)
    } finally { mounted.dispose() }
  }
})
