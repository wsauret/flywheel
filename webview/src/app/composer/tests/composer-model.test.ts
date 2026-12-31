import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import { strict as assert } from "node:assert"
import { test } from "node:test"

import { authView, provider } from "../../../test-support/session-connection-fixture.js"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

test("the model button names the effort that the model takes, says fast while the seat runs fast, and stays the same button when either changes", () => {
  const mounted = mountComposerSubmission({ activeModel: { model: "session-model", effort: "low", runsFast: true } })
  try {
    assert.equal(mounted.model(), "Model: session-model, low effort, fast")
    const button = mounted.modelButton()
    assert.match(mounted.modelText(), /session-modellowfast/)
    mounted.setActiveModel({ model: "session-model", effort: "low" })
    assert.equal(mounted.model(), "Model: session-model, low effort")
    assert.doesNotMatch(mounted.modelText(), /fast/)
    mounted.setActiveModel({ model: "plain-model" })
    assert.equal(mounted.model(), "Model: plain-model")
    assert.equal(mounted.modelText(), "plain-model")
    assert.equal(button?.properties.title, "plain-model. Change the model.")
    assert.equal(mounted.modelButton(), button)
  } finally { mounted.dispose() }
})

test("the same prompt button opens Authentication when no provider can serve, then returns to the model", () => {
  const mounted = mountComposerSubmission()
  try {
    const button = mounted.modelButton()
    assert.ok(button)
    assert.equal(button.properties.disabled, true)
    mounted.publish({ stage: "needs_provider", authStatus: currentHeld({ snapshotPosition: 1, auth: authView([]) }) })
    assert.equal(mounted.modelText(), "Connect a model provider")
    const click = button.properties.onClick
    assert.ok(typeof click === "function")
    click()
    mounted.publish({ authStatus: currentHeld({ snapshotPosition: 2, auth: authView([provider({ source: "oauth", expired: true })]) }) })
    assert.equal(mounted.model(), "Reconnect Anthropic")
    mounted.publish({ authStatus: currentHeld({ snapshotPosition: 3, auth: authView([provider({ catalog: { kind: "unavailable", reason: "authentication-invalid" } })]) }) })
    assert.equal(mounted.model(), "Reconnect Anthropic")
    mounted.publish({ stage: "ready", authStatus: currentHeld({ snapshotPosition: 4, auth: authView([provider()]) }) })
    mounted.setActiveModel({ model: "new-model" })
    assert.equal(mounted.modelButton(), button)
    assert.equal(mounted.modelText(), "new-model")
    click()
    assert.deepEqual(mounted.opened, ["providers", "model"])
  } finally { mounted.dispose() }
})

test("the workflow model follows the selected agent, and keeps its label and waits for an assignment that is not read", () => {
  const mounted = mountComposerSubmission({ activeModel: { model: "session-model", effort: "low" } })
  try {
    mounted.openWorkflow(true)
    mounted.openAgent("json")
    assert.equal(mounted.model(), "Model: gpt-6-luna, high effort")
    mounted.openAgent("unread")
    assert.equal(mounted.model(), "Model: gpt-6-luna, high effort")
    assert.equal(mounted.modelButton()?.properties["aria-disabled"], true)
  } finally { mounted.dispose() }
})
