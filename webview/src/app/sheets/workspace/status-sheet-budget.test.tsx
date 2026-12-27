import assert from "node:assert/strict"
import { test } from "node:test"

import { loadBudgetRenderFixture } from "../../../test-support/budget-render-test-loader.js"
import { textContent } from "../../../test-support/render-ownership-host-fixture.js"

test("Status ID and Spend follow the reactive selected budget", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget()
  try {
    await mounted.settle()
    const stable = mounted.stableControl()
    const context = mounted.row("Context")
    assert.ok(context)
    assert.match(mounted.text(), /This sessionID/)
    assert.equal(mounted.sessionDetail()?.properties["aria-busy"], true)
    assert.match(mounted.sessionDetailText(), /totals loading/)
    assert.equal(mounted.spendValue()?.properties["aria-busy"], true)
    assert.equal(mounted.spendValueText(), "totals loading")
    const empty = {
      totalsLoading: false as const,
      totalTokens: 0,
      contextPromptTokens: 0,
      cost: 0,
      billedCost: 0,
      priceUnavailable: false,
      contextPercent: 0,
      compactionThreshold: 100_000,
    }
    mounted.setBudget(empty)
    assert.equal(mounted.sessionDetail()?.properties["aria-busy"], undefined)
    assert.equal(mounted.spendValue()?.properties["aria-busy"], undefined)
    assert.match(mounted.spendValueText(), /0 tokens · no usage/)
    mounted.setBudget({ ...empty, totalTokens: 10, contextPromptTokens: 5, cost: 1, priceUnavailable: true, contextPercent: 5 })
    assert.match(mounted.spendValueText(), /10 tokens · Subscription value ~\$1\.00.*price unavailable/)
    mounted.setBudget({ ...empty, totalTokens: 10, cost: 0.004, billedCost: 0.004 })
    assert.equal(mounted.spendValueText(), "10 tokens")
    assert.doesNotMatch(mounted.text(), /\$0\.00/)

    mounted.setReady()
    assert.equal(mounted.row("Context"), context)
    assert.match(mounted.text(), /4,000 tokens/)
    assert.match(mounted.text(), /4% used/)
    assert.equal(mounted.sessionDetail()?.properties["aria-busy"], undefined)
    assert.match(mounted.sessionDetailText(), /12,345 tokens/)
    assert.equal(mounted.spendValue()?.properties["aria-busy"], undefined)
    assert.match(mounted.spendValueText(), /12,345 tokens/)
    assert.equal(mounted.stableControl(), stable)
    const spend = mounted.spendValue()
    const known = { ...empty, totalTokens: 10, contextPromptTokens: 5, cost: 1, contextPercent: 5 }
    mounted.setBudget({ ...known, compactionThreshold: undefined, compactionTriggerTokens: 10 })
    assert.equal(textContent(context), "Contexttotals loading")
    assert.equal(mounted.spendValueText(), "10 tokens · Subscription value ~$1.00")
    mounted.setBudget({ ...known, totalsUpdating: true })
    for (const [label, mark] of [["ID", "totals updating"], ["Context", "updating"], ["Spend", "updating"]] as const) {
      const marked = mounted.row(label)
      assert.ok(marked)
      assert.ok(textContent(marked).startsWith(`${label}${mark}`))
    }
    mounted.copy("Spend")
    assert.deepEqual(mounted.copies, ["10 tokens · Subscription value ~$1.00 · updating"])
    assert.match(mounted.sessionDetailText(), /10 tokens$/)
    assert.equal(mounted.spendValueText(), "10 tokens · Subscription value ~$1.00")
    mounted.setBudget(known)
    assert.doesNotMatch(mounted.text(), /updating/)
    assert.equal(mounted.spendValue(), spend)
    assert.equal(mounted.row("Context"), context)
    const restart = mounted.row("Restart")
    mounted.selectChild()
    await mounted.settle()
    assert.match(mounted.text(), /This subagentID/)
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
    assert.match(mounted.sessionDetailText(), /^loaded from history · inactive/)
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
    assert.match(mounted.sessionDetailText(), /^open · inactive/)
    mounted.setBusy(true)
    assert.match(mounted.sessionDetailText(), /^working · inactive/)
  } finally {
    mounted.dispose()
  }
})
