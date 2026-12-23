import { strict as assert } from "node:assert"
import { test } from "node:test"

import { mountComposerSubmission } from "./composer-submission-loader-fixture.js"

test("the model button says fast while the seat runs fast, and stays the same button when that changes", () => {
  const mounted = mountComposerSubmission({ activeModel: { model: "session-model", effort: "low", runsFast: true } })
  try {
    assert.equal(mounted.model(), "Model: session-model, low effort, fast")
    const button = mounted.modelButton()
    assert.match(mounted.modelText(), /session-modellowfast/)
    mounted.setActiveModel({ model: "session-model", effort: "low" })
    assert.equal(mounted.model(), "Model: session-model, low effort")
    assert.doesNotMatch(mounted.modelText(), /fast/)
    assert.equal(mounted.modelButton(), button)
  } finally { mounted.dispose() }
})

test("the workflow model follows the selected agent and clears for an unread assignment", () => {
  const mounted = mountComposerSubmission({ activeModel: { model: "session-model", effort: "low" } })
  try {
    mounted.openWorkflow(true)
    mounted.openAgent("json")
    assert.equal(mounted.model(), "Model: gpt-6-luna, high effort")
    mounted.openAgent("unread")
    assert.equal(mounted.model(), undefined)
  } finally { mounted.dispose() }
})
