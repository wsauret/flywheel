import { strict as assert } from "node:assert"
import { test } from "node:test"

import { mountComposerSubmission } from "./composer-submission-loader-fixture.js"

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
