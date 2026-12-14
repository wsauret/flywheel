import assert from "node:assert/strict"
import { test } from "node:test"

import { loadBudgetRenderFixture } from "../../../test-support/budget-render-test-loader.js"

test("Status Session and Spend follow the reactive selected budget", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget()
  try {
    await mounted.settle()
    const stable = mounted.stableControl()
    const context = mounted.row("Context")
    assert.ok(context)
    assert.equal(mounted.sessionDetail()?.properties["aria-busy"], true)
    assert.match(mounted.sessionDetailText(), /totals loading/)
    assert.equal(mounted.spendValue()?.properties["aria-busy"], true)
    assert.equal(mounted.spendValueText(), "totals loading")
    mounted.setReady()
    assert.equal(mounted.row("Context"), context)
    assert.match(mounted.text(), /4,000 prompt tokens/)
    assert.match(mounted.text(), /25% of (the )?context window/)
    assert.equal(mounted.sessionDetail()?.properties["aria-busy"], undefined)
    assert.match(mounted.sessionDetailText(), /12,345 tokens/)
    assert.equal(mounted.spendValue()?.properties["aria-busy"], undefined)
    assert.match(mounted.spendValueText(), /12,345 tokens/)
    assert.equal(mounted.stableControl(), stable)
    const restart = mounted.row("Restart")
    mounted.selectChild()
    await mounted.settle()
    assert.match(mounted.sessionDetailText(), /subagent/)
    assert.equal(mounted.row("Context"), undefined)
    assert.equal(mounted.row("Restart"), restart)
  } finally {
    mounted.dispose()
  }
})

test("a nullable retained detail budget suppresses only scoped budget copy", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget(true)
  try {
    await mounted.settle()
    assert.match(mounted.sessionDetailText(), /loaded from history · chat/)
    assert.doesNotMatch(mounted.sessionDetailText(), /totals loading|tokens|usage unavailable/)
  } finally {
    mounted.dispose()
  }
})

test("Status calls a live chat open between turns and working while a turn runs", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget(false, "live")
  try {
    await mounted.settle()
    assert.match(mounted.sessionDetailText(), /^open · chat/)
    mounted.setBusy(true)
    assert.match(mounted.sessionDetailText(), /^working · chat/)
  } finally {
    mounted.dispose()
  }
})

test("Status Spend preserves ready unavailable and zero-usage copy", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget()
  try {
    await mounted.settle()
    mounted.setBudget({
      totalsLoading: false,
      totalTokens: 10,
      contextPromptTokens: 5,
      cost: 1,
      billedCost: 0,
      priceUnavailable: true,
      contextPercent: 5,
      compactionThreshold: 100_000,
    })
    assert.match(mounted.spendValueText(), /10 tokens · \$1\.00.*price unavailable/)

    mounted.setBudget({
      totalsLoading: false,
      totalTokens: 0,
      contextPromptTokens: 0,
      cost: 0,
      billedCost: 0,
      priceUnavailable: false,
      contextPercent: 0,
      compactionThreshold: 100_000,
    })
    assert.match(mounted.spendValueText(), /0 tokens · no usage/)
  } finally {
    mounted.dispose()
  }
})
