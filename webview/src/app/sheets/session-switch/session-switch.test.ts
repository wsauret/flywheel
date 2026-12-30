import assert from "node:assert/strict"
import { test } from "node:test"

import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"

const { mountSessionSwitch, SUBSCRIPTION }: typeof import("./session-switch-fixture.js") = await buildMemoryHostFixture(new URL("session-switch-fixture.tsx", import.meta.url))

type Mounted = ReturnType<typeof mountSessionSwitch>
type Node = ReturnType<Mounted["nodes"]>[number]

/** Compares nodes by identity, because two mounts of one row are deeply equal. */
const assertSame = (actual: readonly (Node | undefined)[], expected: readonly (Node | undefined)[], message?: string): void => {
  assert.ok(expected.length > 0 && expected.every(Boolean), "there must be nodes to compare")
  assert.deepEqual(actual.map((node, index) => node === expected[index]), expected.map(() => true), message)
}

async function mounted(run: (page: Mounted) => Promise<void>, ...args: Parameters<typeof mountSessionSwitch>): Promise<void> {
  const page = mountSessionSwitch(...args)
  try {
    await page.settle()
    await page.select("a")
    await run(page)
  } finally { page.dispose() }
}

test("Settings keeps its rows and a typed draft while the next chat's profile is read, writes nothing meanwhile, and then saves", () => mounted(async (page) => {
  const index = page.classed("sheet-row")
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame(page.classed("sheet-row"), index)
  assert.match(page.text(), /Updating…/)
  await page.answer("authStatusSnapshot")
  assertSame(page.classed("sheet-row"), index)
  assert.doesNotMatch(page.text(), /Updating…/)

  await page.type("Search settings", "/")
  await page.select("a")
  const rows = page.classed("sheet-row")
  await page.edit("Auto compact at")
  await page.type("Auto compact at", "123,000")
  const field = page.labelled("Auto compact at")
  page.hold("authStatusSnapshot")
  await page.select("work")
  assertSame(page.classed("sheet-row"), rows)
  await page.key("Auto compact at", "Enter")
  await page.toggle("Idle compaction")
  await page.toggle("Git AI attribution")
  await page.press("Reset to defaults")
  assert.deepEqual([page.writes(), page.reports], [[], []])
  assertSame([page.labelled("Auto compact at")], [field])
  assert.equal(field?.properties.value, "123,000")

  await page.answer("authStatusSnapshot")
  assertSame([page.labelled("Auto compact at")], [field], "the draft belongs to no profile, so it stays")
  await page.key("Auto compact at", "Enter")
  assert.deepEqual(page.writes().map((write) => write.type === "config.mutate" && write.setting.id), ["proactiveCompactionThreshold"])
}, "settings"))

test("a field that the person left while its setting waited saves when the next chat's settings arrive", () => mounted(async (page) => {
  await page.type("Search settings", "/")
  await page.edit("Auto compact at")
  await page.type("Auto compact at", "123,000")
  page.hold("authStatusSnapshot")
  await page.select("b")
  await page.blur("Auto compact at")
  assert.deepEqual([page.writes(), page.reports], [[], []])
  await page.answer("authStatusSnapshot")
  assert.equal(page.writes().length, 1)
  assert.equal(page.labelled("Auto compact at"), undefined)
}, "settings"))

for (const [surface, what, row] of [
  ["settings", "the settings", "Accounts & models"], ["capabilities", "the settings", ""], ["providers", "the providers", "Anthropic"],
  ["provider-models", "the accounts", "Profile"], ["profiles", "the profiles", "New profile"], ["models", "the roles", "Main agent"],
] as const) {
  test(`${surface} takes the last chat's rows away with the reason when the next chat's profile cannot be read, and Retry keeps its button until it answers`, () => mounted(async (page) => {
    const listed = () => page.text().includes(row) && page.classed("sheet-row").length > 0
    assert.ok(listed())
    page.hold("authStatusSnapshot")
    await page.select("b")
    assert.ok(listed())
    await page.fail("authStatusSnapshot")
    assert.ok(page.text().includes(`Could not read ${what}: offline`), page.text())
    if (surface !== "models") assert.equal(page.classed("sheet-row").length, 0)
    const retry = page.button("Retry")
    page.hold("authStatusSnapshot")
    await page.press("Retry")
    assertSame([page.button("Retry")], [retry])
    assert.equal(retry?.properties["aria-busy"], true)
    assert.ok(page.text().includes(`Could not read ${what}: offline`))
    await page.answer("authStatusSnapshot")
    assert.ok(listed())
    assert.doesNotMatch(page.text(), /Could not read/)
  }, surface))
}

for (const [surface, reread] of [
  ["settings", "authStatusSnapshot"], ["capabilities", "authStatusSnapshot"], ["providers", "authStatusSnapshot"], ["profiles", "authStatusSnapshot"],
  ["provider-models", "authStatusSnapshot"], ["provider-models", "provider_models.query"], ["models", "modelAssignments"],
] as const) {
  test(`${surface} keeps its rows when a reread of ${reread} fails or gives an equal answer, and shows only the last of two quick changes`, () => mounted(async (page) => {
    const before = page.classed("sheet-row")
    const text = page.text()
    page.hold(reread)
    await page.openLane()
    await page.fail(reread)
    assertSame(page.classed("sheet-row"), before)
    assert.match(page.text(), /Not updated: offline/)
    await page.press("Retry")
    assertSame(page.classed("sheet-row"), before)
    assert.equal(page.text(), text)

    page.hold(reread)
    await page.select("work")
    await page.select("b")
    assertSame(page.classed("sheet-row"), before)
    await page.answer(reread)
    assertSame(page.classed("sheet-row"), before)
    assert.equal(page.text(), surface === "models" ? text.replace("model-of-a", "model-of-b") : text)
  }, surface))
}

test("Capabilities keeps its switches while the next chat's profile is read, and none of them writes", () => mounted(async (page) => {
  const controls = () => page.nodes().filter((node) => node.properties.role === "switch" || node.properties.role === "radio")
  const before = controls()
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame(controls(), before)
  await page.toggle("Subagents")
  await page.press("Off")
  assert.deepEqual([page.writes(), page.reports], [[], []])
  await page.answer("authStatusSnapshot")
  assertSame(controls(), before)
  await page.toggle("Subagents")
  assert.deepEqual(page.writes().map(({ type }) => type), ["settings.set_module"])
}, "capabilities"))

test("the slash menu keeps its Settings rows and the highlight while the next chat's settings are read, and none of them writes", () => mounted(async (page) => {
  const rows = () => page.classed("panel-row")
  const before = rows()
  const row = (label: string) => rows().find((node) => page.text().includes(label) && node.textContent.includes(label))
  const attribution = row("Git AI attribution")
  assert.ok(attribution)
  const hover = attribution.properties.onMouseEnter
  if (typeof hover === "function") hover()
  assert.equal(attribution.properties["aria-selected"], true)
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame(rows(), before)
  assert.equal(attribution.properties["aria-selected"], true)
  assert.equal(attribution.properties["aria-disabled"], true)
  const click = attribution.properties.onClick
  if (typeof click === "function") click()
  await page.settle()
  assert.deepEqual([page.writes(), page.reports], [[], []])
  await page.answer("authStatusSnapshot")
  assertSame(rows(), before)
  assert.equal(attribution.properties["aria-disabled"], undefined)
}, "commands"))

test("Authentication keeps its cards while the next chat's accounts are read, and no account control acts", () => mounted(async (page) => {
  await page.press("Account one")
  const cards = page.classed("account-card-head")
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame(page.classed("account-card-head"), cards)
  assert.equal(cards[0]?.properties["aria-expanded"], true)
  for (const label of ["Refresh", "Sign in again", "Disconnect", "Available models"]) await page.press(label)
  await page.answer("authStatusSnapshot")
  assertSame(page.classed("account-card-head"), cards)
  assert.equal(cards[0]?.properties["aria-expanded"], true)
  assert.deepEqual([page.writes(), page.opened], [[], []])
  await page.press("Disconnect")
  assert.deepEqual(page.writes().map(({ type }) => type), ["auth.account.disconnect"])
}, "providers", { providers: [SUBSCRIPTION] }))

test("a half-typed API key stays while the next chat's accounts are read, goes nowhere meanwhile, and never reaches another profile", () => mounted(async (page) => {
  const login = async () => {
    await page.press("Anthropic")
    await page.press("Replace key")
    await page.type("API key", "secret")
  }
  const keyed = () => page.writes().filter((write) => write.type === "auth.login" && write.apiKey !== undefined)
  await login()
  const field = page.labelled("API key")
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame([page.labelled("API key")], [field])
  await page.submit()
  assert.equal(keyed().length, 0)
  await page.answer("authStatusSnapshot")
  assertSame([page.labelled("API key")], [field])
  assert.equal(field?.properties.value, "secret")
  await page.submit()
  assert.deepEqual(keyed().map((write) => "profileId" in write && write.profileId), ["default"])

  await page.type("API key", "secret")
  page.hold("authStatusSnapshot")
  await page.select("work")
  await page.submit()
  await page.answer("authStatusSnapshot")
  assert.equal(page.labelled("API key"), undefined, "the step belongs to the profile that it names")
  assert.equal(keyed().length, 1)
  assert.match(page.reports.join(" "), /The profile or account changed/)
}, "providers"))

test("the Add server form keeps its address while the next chat's accounts are read", () => mounted(async (page) => {
  await page.press("Add server")
  await page.type("Server address", "https://llm.corp.example")
  const field = page.labelled("Server address")
  page.hold("authStatusSnapshot")
  await page.select("b")
  await page.answer("authStatusSnapshot")
  assertSame([page.labelled("Server address")], [field])
  assert.equal(field?.properties.value, "https://llm.corp.example")
}, "providers"))

test("Available models keeps its rows and filter over a switch, writes nothing meanwhile, and names the profile of the rows it shows", () => mounted(async (page) => {
  await page.type("Filter models", "alp")
  const row = page.button("✓ Alpha")
  const filter = page.labelled("Filter models")
  page.hold("authStatusSnapshot", "provider_models.query")
  await page.select("b")
  const act = async () => {
    await page.press("✓ Alpha")
    await page.press("Deselect all")
    await page.toggle("Auto-enable new models")
    assert.deepEqual(page.writes(), [])
  }
  assertSame([page.button("✓ Alpha"), page.labelled("Filter models")], [row, filter])
  assert.equal(page.button("✓ Beta"), undefined)
  await act()
  await page.answer("authStatusSnapshot", "provider_models.query")
  assertSame([page.button("✓ Alpha"), page.labelled("Filter models")], [row, filter])

  page.hold("authStatusSnapshot", "provider_models.query")
  await page.select("work")
  await page.answer("authStatusSnapshot")
  assertSame([page.button("✓ Alpha")], [row])
  assert.match(page.text(), /ProfileDefault/)
  await act()
  await page.answer("provider_models.query")
  assertSame([page.button("✓ Alpha")], [row])
  assert.match(page.text(), /ProfileWork.*Gamma/)
}, "provider-models"))

test("Available models drops the first of two late answers, and a list that another profile cannot read leaves with the reason", () => mounted(async (page) => {
  page.hold("provider_models.query")
  await page.select("work")
  await page.select("a")
  await page.answer("provider_models.query")
  assert.match(page.text(), /ProfileDefault/)
  assert.doesNotMatch(page.text(), /Gamma/)
  page.hold("provider_models.query")
  await page.select("work")
  assert.ok(page.button("✓ Alpha"))
  await page.fail("provider_models.query")
  assert.equal(page.button("✓ Alpha"), undefined)
  assert.match(page.text(), /ProfileWork.*Could not read the catalog: offline/)
}, "provider-models"))

for (const [surface, scope] of [["providers", "session"], ["provider-models", "session"], ["provider-models", "defaults"]] as const) {
  test(`${surface} that another sheet opened for ${scope} follows the scope when its profile changes`, () => mounted(async (page) => {
    assert.ok(page.classed("sheet-row").length > 0)
    await page.select("work")
    assert.doesNotMatch(page.text(), /Reopen|no longer available/)
    assert.match(page.text(), scope === "defaults" ? /ProfileDefault/ : /Work/)
    assert.ok(page.button(surface === "providers" ? "Anthropic" : "✓ Alpha"))
  }, surface, { focus: { kind: "provider-models", profileId: "default", scope: scope === "defaults" ? { kind: "defaults" } : { kind: "session", sessionId: "a" } } }))
}

test("Manage profiles keeps a half-typed name while the next chat's profile is read and saves it only when the person does", () => mounted(async (page) => {
  await page.edit("Profile name")
  await page.type("Profile name", "Defau")
  const field = page.labelled("Profile name")
  page.hold("authStatusSnapshot")
  await page.select("work")
  assertSame([page.labelled("Profile name")], [field])
  await page.answer("authStatusSnapshot")
  assertSame([page.labelled("Profile name")], [field])
  assert.deepEqual(page.writes(), [])
  await page.key("Profile name", "Enter")
  assert.deepEqual(page.writes(), [{ type: "auth.profile.rename", scope: { kind: "defaults" }, id: "default", displayName: "Defau" }])
}, "profiles"))

test("a chosen profile stays chosen over a switch, waits for the next chat, and then applies to that chat", () => mounted(async (page) => {
  await page.press("Work")
  const use = page.button("This session")
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame([page.button("This session")], [use])
  await page.press("This session")
  assert.deepEqual(page.writes(), [])
  await page.answer("authStatusSnapshot")
  assertSame([page.button("This session")], [use])
  await page.press("This session")
  assert.deepEqual(page.writes(), [{ type: "auth.profile.select", scope: { kind: "session", sessionId: "b" }, id: "work" }])
}, "profiles", { focus: { kind: "pick-profile" } }))

test("a role's models and efforts stay open over a switch, act for no chat meanwhile, and then save the shown chat's seat", () => mounted(async (page) => {
  await page.press("Main agent")
  const model = page.button("model-two")
  page.hold("authStatusSnapshot", "modelAssignments", "modelOptions")
  await page.select("b")
  for (const step of [undefined, "authStatusSnapshot", "modelAssignments"] as const) {
    if (step) await page.answer(step)
    assertSame([page.button("model-two")], [model], `after ${step}`)
    await page.press("model-two")
    assert.equal(page.queries.some((query) => query.type === "effortOptions" && query.model === "model-two"), false)
  }
  await page.answer("modelOptions")
  assertSame([page.button("model-two")], [model])
  await page.press("model-two")
  const effort = page.button("Medium model-two")
  page.hold("effortOptions")
  await page.select("work")
  assertSame([page.button("Medium model-two")], [effort])
  await page.press("Medium model-two")
  assert.deepEqual(page.writes(), [])
  await page.answer("effortOptions")
  assertSame([page.button("Medium model-two")], [effort])
  await page.press("Medium model-two")
  assert.deepEqual(page.writes().map((write) => write.type === "model.save_effort" && [write.scope, write.expected]), [
    [{ kind: "session", sessionId: "work" }, { kind: "value", value: { model: "saved-work", effort: null } }],
  ])
}, "models"))

test("Apply to keeps its choices and the chosen one while the next chat's profile is read", () => mounted(async (page) => {
  await page.press("Both")
  const both = page.button("Both")
  page.hold("authStatusSnapshot")
  await page.select("b")
  assertSame([page.button("Both")], [both])
  assert.equal(both?.properties["aria-checked"], true)
  assert.doesNotMatch(page.text(), /Reading/)
  await page.press("Reset every role")
  assert.deepEqual(page.writes(), [])
  await page.answer("authStatusSnapshot")
  assertSame([page.button("Both")], [both])
  await page.select("work")
  assert.equal(page.button("Both"), undefined)
  assert.match(page.text(), /different profiles/)
}, "models"))

test("the role list drops the first of two late answers, names the scope of the rows it shows, and leaves with the reason when a new scope fails", () => mounted(async (page) => {
  const row = page.button("Main agent")
  page.hold("modelAssignments")
  await page.press("New sessions")
  assert.match(page.text(), /model-of-a/)
  assert.match(page.button("Reset every role")?.textContent ?? "", /This session/)
  await page.press("This session")
  await page.answer("modelAssignments")
  assert.match(page.text(), /model-of-a/)
  assert.doesNotMatch(page.text(), /model-of-defaults/)
  assertSame([page.button("Main agent")], [row])
  page.hold("modelAssignments")
  await page.press("New sessions")
  await page.fail("modelAssignments")
  assert.equal(page.button("Main agent"), undefined)
  assert.match(page.text(), /Could not read the roles: offline/)
  const retry = page.button("Retry")
  page.hold("modelAssignments")
  await page.press("Retry")
  assertSame([page.button("Retry")], [retry])
  await page.answer("modelAssignments")
  assert.match(page.text(), /model-of-defaults/)
}, "models"))

for (const [surface, label, draft, prepare] of [
  ["profiles", "Profile name", "Defau", async () => {}],
  ["settings", "Copilot limit", "55", (page: Mounted) => page.type("Search settings", "/")],
  ["providers", "Name", "hal", (page: Mounted) => page.press("Account one")],
] as const) {
  for (const [end, next] of [["fail", "b"], ["fail", "work"], ["answer", "work"]] as const) {
    test(`${surface} saves no half-typed ${label} when the read of ${next} ends with ${end}`, () => mounted(async (page) => {
      await prepare(page)
      await page.edit(label)
      await page.type(label, draft)
      page.hold("authStatusSnapshot")
      await page.select(next)
      assert.ok(page.labelled(label))
      await page[end]("authStatusSnapshot")
      if (end === "fail") assert.equal(page.labelled(label), undefined)
      assert.deepEqual([page.writes(), page.reports], [[], []])
    }, surface, { providers: [SUBSCRIPTION] }))
  }
  test(`${surface} saves no half-typed ${label} when a chat whose read already failed comes to the front`, () => mounted(async (page) => {
    page.hold("authStatusSnapshot")
    await page.select("b")
    await page.fail("authStatusSnapshot")
    await page.select("a")
    await prepare(page)
    await page.edit(label)
    await page.type(label, draft)
    page.hold("authStatusSnapshot")
    await page.select("b")
    assert.equal(page.labelled(label), undefined)
    assert.deepEqual([page.writes(), page.reports], [[], []])
  }, surface, { providers: [SUBSCRIPTION] }))
}

test("a name that the person left while another chat's accounts were read is saved for its own profile when they arrive", () => mounted(async (page) => {
  await page.press("Account one")
  await page.edit("Name")
  await page.type("Name", "Home")
  page.hold("authStatusSnapshot")
  await page.select("work")
  await page.blur("Name")
  assert.deepEqual(page.writes(), [])
  await page.answer("authStatusSnapshot")
  assert.deepEqual(page.writes(), [{ type: "auth.account.rename", providerId: "chatgpt", instanceId: "one", profileId: "default", label: "Home" }])
}, "providers", { providers: [SUBSCRIPTION] }))

for (const [surface, row] of [["settings", "Accounts & models"], ["capabilities", "Subagents"], ["header", "Tabs always shown"]] as const) {
  test(`${surface} says why the workspace's settings cannot be read, keeps Retry until they arrive, and keeps its rows when a reread fails`, () => mounted(async (page) => {
    assert.match(page.text(), /Reading…/)
    await page.fail("configSnapshot")
    assert.match(page.text(), /Could not read the settings: offline/)
    const retry = page.button("Retry")
    page.hold("configSnapshot")
    await page.press("Retry")
    assertSame([page.button("Retry")], [retry])
    assert.equal(retry?.properties["aria-busy"], true)
    await page.answer("configSnapshot")
    assert.doesNotMatch(page.text(), /Could not read/)
    assert.ok(page.text().includes(row))

    const rows = page.classed("sheet-row")
    page.hold("configSnapshot")
    await page.openLane()
    await page.fail("configSnapshot")
    assertSame(page.classed("sheet-row"), rows)
    assert.match(page.text(), /Not updated: offline/)
    await page.press("Retry")
    assert.doesNotMatch(page.text(), /Not updated/)
  }, surface, { hold: ["configSnapshot"] }))
}

test("the header editor says that it updates while the next chat's settings are read, and nothing in it moves or writes until they arrive", () => mounted(async (page) => {
  const handles = () => page.nodes().filter((node) => String(node.properties["aria-label"]).startsWith("Move ")).map((node) => String(node.properties["aria-label"]))
  const handle = (label: string) => page.nodes().find((node) => String(node.properties["aria-label"]).startsWith(`Move ${label}`))
  const order = handles()
  page.hold("authStatusSnapshot")
  await page.select("b")
  assert.match(page.text(), /Updating…/)
  assert.equal(handle("Time")?.properties["aria-disabled"], true)
  const press = handle("Time")?.properties.onKeyDown
  if (typeof press === "function") press({ key: "ArrowUp", preventDefault() {} })
  assert.deepEqual(handles(), order, "the row does not move and jump back")
  assert.deepEqual([handles(), page.writes(), page.reports], [order, [], []])
  await page.answer("authStatusSnapshot")
  assert.doesNotMatch(page.text(), /Updating…/)
  assert.equal(handle("Time")?.properties["aria-disabled"], undefined)
  await page.fire(handle("Time"), "onKeyDown", { key: "ArrowUp" })
  assert.deepEqual(page.writes().map(({ type }) => type), ["config.mutate"])
}, "header"))

test("the header editor says why the shown chat's settings cannot be read, and nothing in it moves or writes until Retry succeeds", () => mounted(async (page) => {
  const handles = () => page.nodes().filter((node) => String(node.properties["aria-label"]).startsWith("Move "))
  const labels = () => handles().map((node) => String(node.properties["aria-label"]))
  const time = () => handles().find((node) => String(node.properties["aria-label"]).startsWith("Move Time"))
  const rows = page.classed("sheet-row")
  const order = labels()
  page.hold("authStatusSnapshot")
  await page.select("b")
  await page.fail("authStatusSnapshot")
  assertSame(page.classed("sheet-row"), rows, "the header belongs to the project, so its rows stay")
  const press = time()?.properties.onKeyDown
  if (typeof press === "function") press({ key: "ArrowUp", preventDefault() {} })
  assert.deepEqual(labels(), order, "the row does not move and jump back")
  await page.toggle("Time")
  await page.press("Reset to default")
  assert.deepEqual([labels(), page.writes(), page.reports], [order, [], []])
  assert.ok(handles().every((node) => node.properties["aria-disabled"] === true))
  assert.match(page.text(), /Not updated: offline/)
  assert.deepEqual(page.classed("sheet").map((sheet) => sheet.properties.classList), [{ "sheet-wide": false, "sheet-fill": true }], "the frame has its full height, so the strip moves no row")
  page.hold("authStatusSnapshot")
  await page.press("Retry")
  assert.match(page.text(), /Not updated: offline/)
  assert.equal(time()?.properties["aria-disabled"], true)
  await page.answer("authStatusSnapshot")
  assert.doesNotMatch(page.text(), /Not updated|Updating/)
  assertSame(page.classed("sheet-row"), rows)
  assert.equal(time()?.properties["aria-disabled"], undefined)
  await page.fire(time(), "onKeyDown", { key: "ArrowUp" })
  assert.deepEqual([page.writes().map(({ type }) => type), page.reports], [["config.mutate"], []])
}, "header"))

for (const place of ["editor", "header"] as const) {
  test(`a drag of a reading in the ${place} neither starts nor goes on while the shown chat's settings are not there`, () => mounted(async (page) => {
    const running = page.drag(place, "Time")
    await running.down()
    await running.move()
    assert.ok(running.runs())
    page.hold("authStatusSnapshot")
    await page.select("b")
    assert.equal(running.runs(), false, "the drag ends when the wait begins")
    await running.move()
    assert.equal(running.runs(), false)
    const blocked = async (when: string) => {
      const drag = page.drag(place, "Time")
      await drag.down()
      await drag.move()
      assert.equal(drag.runs(), false, when)
      await drag.up()
    }
    await blocked("while they are read")
    await page.fail("authStatusSnapshot")
    await blocked("after the read failed")
    assert.deepEqual([page.writes(), page.reports], [[], []])
    page.hold("authStatusSnapshot")
    await page.press("Retry")
    await page.answer("authStatusSnapshot")
    await running.up()
    assert.deepEqual(page.writes(), [], "the drag that ended does not come back")
    const drag = page.drag(place, "Time")
    await drag.down()
    await drag.move()
    await drag.up()
    assert.deepEqual([page.writes().map(({ type }) => type), page.reports], [["config.mutate"], []])
  }, "header"))
}

test("Settings that opens while the next chat's profile is read marks its rows with the scope of the values it shows", () => mounted(async (page) => {
  page.hold("authStatusSnapshot")
  await page.select("work")
  page.open()
  await page.press("Accounts & models")
  assert.match(page.text(), /Active profileThis session/)
  await page.answer("authStatusSnapshot")
  assert.match(page.text(), /Active profileThis session/)
}, "settings", { closed: true }))

for (const surface of ["settings", "capabilities", "providers", "provider-models", "profiles", "models"] as const) {
  test(`${surface} does not give the reason of the last chat's failed read for the next chat after Retry`, () => mounted(async (page) => {
    page.hold("authStatusSnapshot")
    await page.select("b")
    await page.fail("authStatusSnapshot")
    page.hold("authStatusSnapshot")
    await page.press("Retry")
    assert.match(page.text(), /Could not read/)
    await page.select("work")
    assert.doesNotMatch(page.text(), /Could not read/)
    assert.match(page.text(), /Reading…/)
    await page.fail("authStatusSnapshot")
    assert.match(page.text(), /Could not read/)
  }, surface))
}

test("Models does not give the reason of the last scope's failed read for the scope that is chosen after Retry", () => mounted(async (page) => {
  page.hold("modelAssignments")
  await page.press("New sessions")
  await page.fail("modelAssignments")
  page.hold("modelAssignments")
  await page.press("Retry")
  assert.match(page.text(), /Could not read the roles/)
  await page.press("This session")
  assert.doesNotMatch(page.text(), /Could not read/)
  await page.answer("modelAssignments")
  assert.match(page.text(), /model-of-a/)
}, "models"))
