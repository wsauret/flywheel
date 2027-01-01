import assert from "node:assert/strict"
import { test } from "node:test"

import { mountModelsSheet } from "./models-sheet-loader-fixture.js"

test("equivalent frames keep the model table but changing session or scope invalidates a pending reset", async () => {
  const mounted = mountModelsSheet()
  try {
    await mounted.ready()
    assert.match(mounted.text(), /Main agentset by you/)
    assert.doesNotMatch(mounted.text(), /Personal|↳/)
    assert.match(mounted.text(), /gpt-5/)
    const initialQueries = mounted.queryCount()

    await mounted.publishEquivalentFrame()

    assert.equal(mounted.queryCount(), initialQueries)
    assert.match(mounted.text(), /Main agent/)
    assert.doesNotMatch(mounted.text(), /Reading/)

    mounted.click("Reset every role")
    await mounted.selectSession("session-b")
    assert.equal(mounted.queryCount(), initialQueries + 2)
    mounted.settleConfirmation(true)
    await mounted.ready()
    assert.equal(mounted.mutations().length, 0)
    mounted.click("Both")
    await mounted.ready()
    mounted.click("Reset every role")
    mounted.click("This session")
    mounted.settleConfirmation(true)
    await mounted.ready()
    assert.equal(mounted.mutations().length, 0)
  } finally {
    mounted.dispose()
  }
})

test("changing the scope keeps every row in place and holds actions until its values arrive", async () => {
  const mounted = mountModelsSheet()
  try {
    await mounted.ready()
    const labels = ["This session", "New sessions", "Both", "Main agent", "Reset every role"]
    const kept = labels.map((label) => mounted.row(label))
    assert.ok(kept.every(Boolean))
    const unchanged = () => labels.every((label, index) => mounted.row(label) === kept[index])
    for (const [label, model] of [["New sessions", "default-model"], ["Both", "session-model"], ["This session", "own-model"]] as const) {
      const shown = mounted.text().match(/[a-z]+-(?:model|5)/)?.[0]
      mounted.configure({ kind: "value", value: { model, effort: "medium" } })
      mounted.click(label)
      assert.ok(unchanged(), `${label} must not replace a row while its values load`)
      assert.ok(shown && mounted.text().includes(shown))
      assert.doesNotMatch(mounted.text(), /Reading/)
      assert.match(mounted.text(), /Updating…/)
      const queries = mounted.queryCount()
      mounted.click("Main agent")
      mounted.click("Reset every role")
      assert.equal(mounted.queryCount(), queries)
      assert.equal(mounted.prompts.length, 0)
      await mounted.ready()
      assert.ok(unchanged(), `${label} must update the rows in place`)
      assert.ok(mounted.text().includes(model))
      assert.doesNotMatch(mounted.text(), /Updating…/)
    }
  } finally { mounted.dispose() }
})

test("Models opens availability for the displayed profile and explains conflicting targets", async () => {
  const mounted = mountModelsSheet("models", { differentProfiles: true })
  try {
    await mounted.ready()
    assert.equal(mounted.row("This session")?.properties["aria-checked"], true)
    const available = mounted.row("Available models")
    assert.ok(available)
    assert.match(mounted.text(), /ModelsPersonal.*Available models.*Role description/)
    assert.equal(mounted.text().match(/Personal/g)?.length, 1)
    assert.equal(mounted.row("Both"), undefined)
    assert.match(mounted.text(), /different profiles/)
    mounted.click("Available models")
    mounted.click("New sessions")
    await mounted.ready()
    assert.equal(mounted.row("Available models"), available)
    assert.match(mounted.text(), /ModelsWork.*Available models/)
    const reads = mounted.queryCount()
    await mounted.publishAuth(2)
    assert.equal(mounted.queryCount(), reads)
    await mounted.publishAuth(2, "defaults", 2, true)
    assert.equal(mounted.queryCount(), reads + 2)
    assert.equal(mounted.row("Available models"), available)
    mounted.click("Available models")
    assert.deepEqual(mounted.opened, [
      { sheet: "provider-models", focus: { kind: "provider-models", profileId: "session-profile", scope: { kind: "session", sessionId: "session-a" } } },
      { sheet: "provider-models", focus: { kind: "provider-models", profileId: "default-profile", scope: { kind: "defaults" } } },
    ])
    await mounted.selectSession(undefined)
    assert.equal(mounted.row("This session"), undefined)
    assert.equal(mounted.row("Both"), undefined)
    assert.match(mounted.text(), /ModelsWork.*New sessions/)
    mounted.click("Main agent")
    mounted.resolveOptions("new-model")
    await mounted.ready()
    assert.match(mounted.text(), /Applies to new sessions in the Work profile/)
    assert.equal(mounted.text().match(/Work/g)?.length, 1)
    mounted.click("new-model")
    mounted.resolveEfforts(1)
    await mounted.ready()
    assert.deepEqual(mounted.mutations()[0]?.scope, { kind: "defaults" })
  } finally { mounted.dispose() }
})

for (const [label, scope] of [
  ["This session", { kind: "session", sessionId: "session-a" }],
  ["New sessions", { kind: "defaults" }],
  ["Both", { kind: "defaults-and-session", sessionId: "session-a" }],
] as const) {
  test(`Models saves and resets ${label} with the displayed profile entry`, async () => {
    const mounted = mountModelsSheet("models", { roleId: "reviewer" })
    try {
      await mounted.ready()
      mounted.click(label)
      await mounted.ready()
      mounted.click("reviewer")
      mounted.resolveOptions("new-model")
      await mounted.ready()
      const note = `Applies to ${label === "Both" ? "this session and new sessions" : label.toLowerCase()}`
      assert.ok(mounted.text().includes(note))
      mounted.click("new-model")
      mounted.resolveEfforts(2, true)
      await mounted.ready()
      assert.ok(mounted.text().includes(note))
      assert.equal(Boolean(mounted.row("Inherit effort")), label === "New sessions")
      mounted.click("High")
      await mounted.ready()
      assert.deepEqual(mounted.queries.findLast(query => query.type === "modelAssignments")?.scope,
        label === "New sessions" ? scope : { kind: "session", sessionId: "session-a" })
      mounted.click("Reset every role")
      assert.ok(mounted.prompts[0]?.includes(label))
      mounted.settleConfirmation(true)
      await mounted.ready()
      assert.deepEqual(mounted.mutations().map(mutation => [mutation.type, mutation.scope]), [["model.save_effort", scope], ["model.reset_assignments", scope]])
      assert.deepEqual(mounted.mutations()[1]?.expected, { reviewer: { kind: "value", value: { model: "gpt-5", effort: "medium" } } })
    } finally { mounted.dispose() }
  })
}

test("both model sheets save a model that takes no effort at once, with the role's own effort for a later model", async () => {
  for (const kind of ["models", "model"] as const) {
    const mounted = mountModelsSheet(kind)
    try {
      await mounted.ready()
      if (kind === "models") mounted.click("Main agent")
      mounted.resolveOptions("plain-model", true, [], { current: false, efforts: [], effort: "high" })
      await mounted.ready()
      mounted.click("plain-model")
      mounted.resolveEfforts(0)
      await mounted.ready()
      assert.deepEqual(mounted.mutations().map(({ type, model, effort }) => [type, model, effort]), [["model.save_effort", "plain-model", "high"]])
    } finally { mounted.dispose() }
  }
})

test("a blocked role choice gives its reason and the reviewer default clears the model without an effort prompt", async () => {
  const mounted = mountModelsSheet("models", { roleId: "reviewer-design", family: "Reviewers" })
  try {
    await mounted.ready()
    assert.match(mounted.text(), /Reviewersreviewer-design/)
    mounted.click("reviewer-design")
    mounted.resolveOptions("blocked", false)
    await mounted.ready()
    assert.equal(mounted.row("blocked")?.properties["aria-disabled"], true)
    assert.match(mounted.text(), /Account cannot use this model/)
    mounted.click("blocked")
    assert.equal(mounted.queries.some(query => query.type === "effortOptions"), false)
    await mounted.publishAuth(2)
    mounted.resolveOptions("Reviewer default", true, [], { model: null, tier: "default", inherit: true, inheritModel: "gpt-5" })
    await mounted.ready()
    assert.match(mounted.text(), /Reviewer default.*gpt-5/)
    mounted.click("Reviewer default")
    await mounted.ready()
    assert.deepEqual(mounted.mutations().map(({ model, effort }) => [model, effort]), [[null, null]])
  } finally { mounted.dispose() }
})

test("a workflow agent's Models offers no Both, and Both edits the profile's Workflow Agent", async () => {
  const agent = mountModelsSheet("models", { sessionKind: "workflow-agent" })
  try {
    await agent.ready()
    assert.equal(agent.row("Both"), undefined)
    assert.ok(agent.row("New sessions"))
  } finally { agent.dispose() }
  const profile = mountModelsSheet("models", { roleId: "workflow-agent" })
  try {
    await profile.ready()
    profile.click("Both")
    await profile.ready()
    profile.click("workflow-agent")
    profile.resolveOptions("new-model")
    await profile.ready()
    assert.match(profile.text(), /Applies to this profile/)
    profile.click("new-model")
    profile.resolveEfforts(2)
    await profile.ready()
    profile.click("High")
    await profile.ready()
    assert.deepEqual(profile.mutations().map(({ slot, model, effort, scope }) => ({ slot, model, effort, scope })), [
      { slot: { kind: "role", roleId: "workflow-agent" }, model: "new-model", effort: "high", scope: { kind: "defaults-and-session", sessionId: "session-a" } },
    ])
    assert.match(profile.reports().join(" "), /This profile · workflow-agent/)
  } finally { profile.dispose() }
})

test("model navigation discards stale responses and returns to the same role list position after saving", async () => {
  const mounted = mountModelsSheet()
  try {
    await mounted.ready()
    mounted.click("Main agent")
    mounted.click("New sessions")
    await mounted.ready()
    mounted.click("Main agent")
    mounted.resolveOptions("old-chat-model")
    mounted.resolveOptions("default-model")
    await mounted.ready()
    assert.match(mounted.text(), /default-model/)
    assert.doesNotMatch(mounted.text(), /old-chat-model/)
    mounted.click("Back")
    mounted.click("This session")
    await mounted.ready()
    mounted.click("Main agent")
    await mounted.selectSession("session-b")
    await mounted.selectSession("session-a")
    mounted.resolveOptions("stale-model")
    await mounted.ready()

    assert.doesNotMatch(mounted.text(), /stale-model/)
    assert.equal(mounted.row("This session")?.properties["aria-checked"], true)

    mounted.click("Main agent")
    mounted.resolveOptions("stale-effort-model")
    await mounted.ready()
    mounted.click("stale-effort-model")
    await mounted.selectSession("session-b")
    await mounted.selectSession("session-a")
    mounted.resolveEfforts(2)
    await mounted.ready()
    assert.equal(mounted.mutations().length, 0)
    assert.match(mounted.text(), /Model for Main agent/, "the page stays, and the late efforts open no other")
    mounted.dropOptions()
    mounted.click("Back")
    assert.equal(mounted.row("This session")?.properties["aria-checked"], true)

    const body = mounted.body()
    assert.ok(body)
    const scrolled = (top: number) => {
      body.scrollTop = top
      const onScroll = body.properties.onScroll
      if (typeof onScroll === "function") onScroll({})
    }
    scrolled(240)
    mounted.click("Main agent")
    mounted.resolveOptions("fresh-model")
    await mounted.ready()
    assert.equal(body.scrollTop, 0)
    scrolled(60)
    mounted.click("fresh-model")
    mounted.resolveEfforts(1)
    await mounted.ready()
    assert.deepEqual(mounted.mutations().at(-1)?.scope, { kind: "session", sessionId: "session-a" })
    assert.equal(mounted.row("This session")?.properties["aria-checked"], true)
    assert.equal(body.scrollTop, 240)
  } finally {
    mounted.dispose()
  }
})

test("both model sheets name providers up to the one that serves now and patch the detail in place on refresh", async () => {
  const chain = (serving: string | undefined) => [["ChatGPT Subscription", "ChatGPT"], ["OpenAI API Key", "OpenAI"], ["OpenRouter", "OpenRouter"]]
    .map(([name, shortName]) => ({ name: name!, shortName: shortName!, serving: name === serving }))
  for (const kind of ["models", "model"] as const) {
    const mounted = mountModelsSheet(kind)
    try {
      await mounted.ready()
      if (kind === "models") mounted.click("Main agent")
      mounted.resolveOptions("gpt-5", true, chain("ChatGPT Subscription"), { roleDefault: true, cost: { input: 2, output: 10 } })
      await mounted.ready()
      const first = mounted.detail("gpt-5")
      assert.equal(first.text, "ChatGPT +2 · default")
      assert.match(mounted.text(), /Input price per million tokensMid✓ gpt-5.*\$2/)
      assert.doesNotMatch(mounted.text(), /\/M in|currently|role default/)
      assert.deepEqual(first.serving, ["ChatGPT"])

      await mounted.publishAuth(2)
      mounted.resolveOptions("gpt-5", true, chain("ChatGPT Subscription"), { roleDefault: true, cost: { input: 2, output: 10 } })
      await mounted.ready()
      const equal = mounted.detail("gpt-5")
      assert.equal(equal.text, first.text)
      assert.equal(equal.elements.length, first.elements.length)
      assert.ok(equal.elements.every((element, index) => element === first.elements[index]), "an equal refresh keeps every detail element")

      const row = mounted.row("gpt-5")
      await mounted.publishAuth(3)
      mounted.resolveOptions("gpt-5", true, chain("OpenAI API Key"), { tier: "powerful" })
      await mounted.ready()
      assert.match(mounted.text(), /Powerful✓ gpt-5/)
      assert.ok(mounted.row("gpt-5") === row, "a new tier keeps the model row")
      const moved = mounted.detail("gpt-5")
      assert.equal(moved.text, "ChatGPT → OpenAI +1")
      assert.deepEqual(moved.serving, ["OpenAI"])
      assert.ok(first.elements.every((element, index) => element === moved.elements[index]), "a moved serving provider keeps the elements already shown")

      await mounted.publishAuth(4)
      mounted.resolveOptions("gpt-5", true, chain(undefined))
      await mounted.ready()
      assert.equal(mounted.detail("gpt-5").text, "ChatGPT → OpenAI → OpenRouter")
      assert.deepEqual(mounted.detail("gpt-5").serving, [])
    } finally {
      mounted.dispose()
    }
  }
})

test("an open Models sheet reads its roles again when the configuration or the modules change elsewhere", async () => {
  const mounted = mountModelsSheet()
  try {
    await mounted.ready()
    const reads = () => mounted.queries.filter(({ type }) => type === "modelRoles").length
    const before = reads()
    const row = mounted.row("Main agent")
    await mounted.changeSettings("2")
    assert.equal(reads(), before + 1)
    assert.equal(mounted.row("Main agent"), row)
  } finally {
    mounted.dispose()
  }
})

test("model options follow scoped eligibility without losing row identity or pending effort", async () => {
  const mounted = mountModelsSheet()
  try {
    await mounted.ready()
    mounted.click("Main agent")
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    const row = mounted.row("kept-model")
    assert.ok(row)
    row.focus()
    const body = mounted.body()
    assert.ok(body)
    body.scrollTop = 123
    const reads = () => mounted.queries.filter(({ type }) => type === "modelOptions").length
    const queries = reads()
    await mounted.publishAuth(2, "defaults")
    assert.equal(reads(), queries)
    await mounted.publishAuth(2)
    assert.equal(reads(), queries + 1)
    assert.equal(mounted.row("kept-model"), row)
    assert.doesNotMatch(mounted.text(), /Reading/)
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    assert.equal(mounted.row("kept-model"), row)
    assert.equal(row.properties.focused, true)
    assert.equal(mounted.body(), body)
    assert.equal(body.scrollTop, 123)
    await mounted.publishAuth(2, "session", 3)
    assert.equal(reads(), queries + 1)
    await mounted.publishAuth(3, "session", 4)
    mounted.click("kept-model")
    mounted.resolveEfforts(2)
    await mounted.ready()
    mounted.resolveOptions("late-model")
    await mounted.ready()
    assert.match(mounted.text(), /Effort for Main agent on kept-model/)
    assert.match(mounted.text(), /High/)
    assert.deepEqual(mounted.refreshes(), [{ type: "auth.catalog.refresh", scope: { kind: "session", sessionId: "session-a" } }])
  } finally {
    mounted.dispose()
  }
})

test("chat model refresh keeps focused rows, scroll and effort through discovery and failed reads", async () => {
  const mounted = mountModelsSheet("model")
  try {
    await mounted.ready()
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    const row = mounted.row("kept-model")
    const body = mounted.body()
    assert.ok(row)
    assert.ok(body)
    row.focus()
    body.scrollTop = 92
    await mounted.publishAuth(2)
    assert.equal(mounted.row("kept-model"), row)
    assert.doesNotMatch(mounted.text(), /Reading/)
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    assert.equal(mounted.row("kept-model"), row)
    assert.equal(row.properties.focused, true)
    assert.equal(mounted.body(), body)
    assert.equal(body.scrollTop, 92)
    await mounted.publishAuth(3)
    mounted.rejectOptions()
    await mounted.ready()
    assert.equal(mounted.row("kept-model"), row)
    mounted.click("kept-model")
    mounted.resolveEfforts(2)
    await mounted.ready()
    const effort = mounted.row("High")
    assert.ok(effort)
    await mounted.publishAuth(4)
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    assert.equal(mounted.row("High"), effort)
    assert.deepEqual(mounted.refreshes(), [{ type: "auth.catalog.refresh", scope: { kind: "session", sessionId: "session-a" } }])
  } finally {
    mounted.dispose()
  }
})

test("model surfaces wait for resident auth before saved reads and observe revisions during the first read", async () => {
  for (const kind of ["models", "model"] as const) {
    const mounted = mountModelsSheet(kind, { auth: true })
    try {
      await mounted.ready()
      assert.equal(mounted.queryCount(), 0)
      assert.equal(mounted.refreshes().length, 0)
      await mounted.publishAuth(2)
      assert.equal(mounted.queryCount(), 2)
      assert.deepEqual(mounted.refreshes(), [{ type: "auth.catalog.refresh", scope: { kind: "session", sessionId: "session-a" } }])
      if (kind === "model") {
        await mounted.publishAuth(3)
        assert.equal(mounted.queryCount(), 4)
        mounted.resolveOptions("stale-model")
        mounted.resolveOptions("fresh-model")
        await mounted.ready()
        assert.match(mounted.text(), /fresh-model/)
        assert.doesNotMatch(mounted.text(), /stale-model/)
      } else {
        mounted.click("Main agent")
        const row = mounted.row("Main agent")
        await mounted.publishAuth(3)
        mounted.resolveOptions("stale-model")
        await mounted.ready()
        assert.equal(mounted.queryCount(), 6)
        assert.equal(mounted.row("Main agent"), row)
        assert.doesNotMatch(mounted.text(), /stale-model|Reading/)
        await mounted.publishAuth(3, "session", 4)
        assert.equal(mounted.queryCount(), 6)
        mounted.resolveOptions("fresh-model")
        await mounted.ready()
        assert.match(mounted.text(), /fresh-model/)
        assert.doesNotMatch(mounted.text(), /stale-model/)
        assert.equal(mounted.queryCount(), 6)
      }
    } finally {
      mounted.dispose()
    }
  }
})

for (const kind of ["models", "model"] as const) {
  test(`${kind} uses one resident profile for discovery and options through a delayed profile switch`, async () => {
    const mounted = mountModelsSheet(kind)
    try {
      await mounted.ready()
      assert.equal(mounted.queries.some((query) => query.type === "authStatusSnapshot"), false)
      if (kind === "models") mounted.click("Main agent")
      await mounted.publishAuth(1, "session", 2, true)
      mounted.resolveOptions("obsolete-option")
      await mounted.ready()
      assert.doesNotMatch(mounted.text(), /obsolete-option|Personal/)
      if (kind === "models") {
        mounted.click("Available models")
        assert.deepEqual(mounted.opened, [
          { sheet: "provider-models", focus: { kind: "provider-models", profileId: "default-profile", scope: { kind: "session", sessionId: "session-a" } } },
        ])
        mounted.click("Main agent")
      }
      mounted.resolveOptions("work-option")
      await mounted.ready()
      assert.match(mounted.text(), /work-option/)
      assert.doesNotMatch(mounted.text(), /Work/)
      assert.equal(mounted.refreshes().length, 2)
    } finally { mounted.dispose() }
  })

  test(`${kind} goes back one page at a time before returning to Settings`, async () => {
    const mounted = mountModelsSheet(kind, { fromSettings: true })
    try {
      await mounted.ready()
      assert.ok(mounted.row("Back to Settings"))
      if (kind === "models") mounted.click("Main agent")
      mounted.resolveOptions("chosen-model")
      await mounted.ready()
      mounted.click("chosen-model")
      mounted.resolveEfforts(2)
      await mounted.ready()
      assert.ok(mounted.row("High"))
      assert.doesNotMatch(mounted.text(), /Back to Settings/)
      mounted.click("Back")
      if (kind === "models") {
        mounted.resolveOptions("chosen-model")
        await mounted.ready()
        assert.ok(mounted.row("chosen-model"))
        assert.doesNotMatch(mounted.text(), /Back to Settings/)
        mounted.click("Back")
      }
      mounted.click("Back to Settings")
      assert.deepEqual(mounted.opened, ["settings"])
    } finally { mounted.dispose() }
  })
}

test("Back during a held chat model save keeps the sheet open", async () => {
  const mounted = mountModelsSheet("model", { save: true })
  try {
    await mounted.ready()
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    mounted.click("kept-model")
    mounted.resolveEfforts(2)
    await mounted.ready()
    mounted.click("High")
    mounted.click("Back")
    mounted.releaseSave()
    await mounted.ready()
    assert.equal(mounted.mutations().length, 1)
    assert.equal(mounted.closed(), 0)
    assert.match(mounted.text(), /Effort: Session A/)
    assert.doesNotMatch(mounted.text(), /Personal|currently/)
  } finally {
    mounted.dispose()
  }
})

test("Effort names the agent in view and saves its seat under that name", async () => {
  const mounted = mountModelsSheet("model", { sessionKind: "subagent" })
  try {
    await mounted.ready()
    assert.match(mounted.text(), /Effort: Session A/)
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    mounted.click("kept-model")
    mounted.resolveEfforts(1)
    await mounted.ready()
    assert.deepEqual(mounted.reports(), ["Session A: saved"])
  } finally {
    mounted.dispose()
  }
})

test("Effort offers the effort of the model in force and writes a picked effort once", async () => {
  const mounted = mountModelsSheet("model", { efforts: true })
  try {
    await mounted.ready()
    mounted.resolveOptions("kept-model")
    await mounted.ready()
    assert.match(mounted.text(), /Effort/)
    mounted.click("Max")
    assert.deepEqual(mounted.settingWrites, [{ kind: "set-effort", effort: "max" }])
  } finally {
    mounted.dispose()
  }
})

for (const kind of ["model", "models"] as const) {
  test(`${kind} shows a skipped saved setting outside choices and saves a reachable replacement`, async () => {
    const mounted = mountModelsSheet(kind, { savedModel: "lost-model" })
    try {
      await mounted.ready()
      if (kind === "models") mounted.click("Main agent")
      mounted.resolveOptions("replacement-model")
      await mounted.ready()
      assert.match(mounted.text(), /Saved: lost-model/)
      assert.equal(mounted.row("lost-model"), undefined)
      mounted.click("replacement-model")
      mounted.resolveEfforts(1)
      await mounted.ready()
      assert.deepEqual(mounted.mutations().at(-1)?.scope, { kind: "session", sessionId: "session-a" })
      assert.equal(mounted.reports().some((message) => message.includes("not available")), false)
    } finally { mounted.dispose() }
  })

  for (const roleId of ["workflow-agent", "brief.plan.at.worker"]) {
    test(`${kind} names the saving scope for ${roleId}`, async () => {
      const mounted = mountModelsSheet(kind, { roleId })
      try {
        await mounted.ready()
        if (kind === "models") mounted.click(roleId)
        mounted.resolveOptions("replacement-model")
        await mounted.ready()
        if (kind === "models" || roleId === "workflow-agent") assert.match(mounted.text(), roleId === "workflow-agent" ? /Applies to this profile/ : /Applies to this session/)
        mounted.click("replacement-model")
        mounted.resolveEfforts(1)
        await mounted.ready()
        assert.deepEqual(mounted.mutations().at(-1)?.scope, { kind: "session", sessionId: "session-a" })
        assert.deepEqual(mounted.mutations().at(-1)?.slot, { kind: "role", roleId })
        // The save expects the profile entry of the row the sheet read, so the runtime can refuse it as stale.
        assert.deepEqual(mounted.mutations().at(-1)?.expected, { kind: "value", value: { model: "gpt-5", effort: "medium" } })
      } finally { mounted.dispose() }
    })
  }
}

for (const kind of ["model", "models"] as const) {
  test(`${kind === "model" ? "the chat model sheet" : "the Models sheet"} saves a second effort for the seat after the first, so the last tap lands last`, async () => {
    const mounted = mountModelsSheet(kind, { save: true })
    try {
      await mounted.ready()
      if (kind === "models") {
        mounted.click("Main agent")
        await mounted.ready()
      }
      mounted.resolveOptions("kept-model")
      await mounted.ready()
      mounted.click("kept-model")
      mounted.resolveEfforts(2)
      await mounted.ready()
      mounted.click("High")
      mounted.click("Medium")
      await mounted.ready()
      const efforts = () => mounted.mutations().map((mutation) => "effort" in mutation ? mutation.effort : mutation.type)
      assert.deepEqual(efforts(), ["high"])
      mounted.releaseSave()
      await mounted.ready()
      assert.deepEqual(efforts(), ["high", "medium"])
      mounted.releaseSave()
      await mounted.ready()
    } finally {
      mounted.dispose()
    }
  })
}
