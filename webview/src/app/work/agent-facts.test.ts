import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer/composer-submission-loader-fixture.js"

test("an opened subagent says its persona, state, time, and the model and effort that serve it over its conversation, on one line that stays", () => {
  const mounted = mountComposerSubmission()
  try {
    assert.equal(mounted.facts(), undefined, "a chat states no agent")
    mounted.openingSubagent()
    const reserved = mounted.facts()
    assert.ok(reserved)
    mounted.showSubagent({})
    const running = mounted.facts()
    assert.equal(running?.line, reserved.line)
    assert.match(running?.text ?? "", /^Subagent · Explorer · Running · child-model medium$/)
    mounted.showSubagent({ runOutcome: "completed", totalsLoading: false, durationMs: 451_000 })
    assert.match(mounted.facts()?.text ?? "", /^Subagent · Explorer · Completed · 7m 31s · child-model medium$/)
    assert.equal(mounted.facts()?.line, running?.line)
    mounted.openChat("chat")
    assert.equal(mounted.facts(), undefined)
  } finally { mounted.dispose() }
})
