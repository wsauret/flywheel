import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"

import type { BackgroundWorkRow } from "../../../../src/protocol/session/background-index-protocol-types.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: typeof import("./toolbar-fixture.js") = await buildMemoryHostFixture(new URL("toolbar-fixture.tsx", import.meta.url))

test("every header layout keeps the title in place through live mark and branch updates", async () => {
  for (const layout of ["wide", "folded", "phone", "narrow"] as const) {
    const mounted = fixture.mountToolbarBudget(layout)
    const switched = { branch: "switched", worktreeRoot: "/linked" }
    const assertBranchMarkedInPlace = (places: number) => {
      const before = mounted.branches()
      assert.equal(before.length, places, layout)
      mounted.setLocation("/linked/package", { directories: { "/linked/package": { ...switched, updating: true } } })
      const marked = mounted.branches()
      assert.equal(marked.length, places, layout)
      for (const [index, { node, text, title, muted }] of marked.entries()) {
        assert.equal(node, before[index]?.node, `${layout}: the branch keeps its node`)
        assert.match(text, /switched, updating$/, layout)
        assert.deepEqual([title, muted], ["switched, updating", true], layout)
      }
      mounted.setLocation("/linked/package", { directories: { "/linked/package": switched } })
      const read = mounted.branches()
      assert.ok(read.every(({ node }, index) => node === before[index]?.node), layout)
      assert.deepEqual(read, before, `${layout}: the mark leaves with the next view`)
    }
    try {
      if (layout === "wide" || layout === "folded") {
        const label = mounted.stableControl()?.properties.title
        assert.match(String(label), layout === "folded" ? /^Show the session list \((⌘B|Ctrl\+B)\)$/ : /^Hide the session list \((⌘B|Ctrl\+B)\)$/)
      }
      const title = mounted.titleText()
      const mark = mounted.mark()
      assert.ok(mark && title)
      assert.equal(mark.properties["aria-hidden"], true)
      const session = { ...fixture.stoppedSession(0), lifecycleState: "active" as const, active: true, working: true }
      mounted.setFrame({ sessions: [session] })
      assert.equal(mark.properties["aria-label"], "Working")
      mounted.setFrame({ sessions: [{ ...session, awaitingAnswer: true }] })
      assert.equal(mounted.mark(), mark)
      assert.equal(mark.textContent, "?")
      assert.equal(mounted.titleText(), title)
      const directories = { "/scratch/project": { branch: "main" }, "/linked/package": { branch: "feature", worktreeRoot: "/linked" } }
      mounted.setLocation("/linked/package", { directories })
      if (layout === "phone" || layout === "narrow") {
        mounted.setHeader([])
        mounted.setRoom(320)
        const project = mounted.project()
        assert.equal(project?.textContent, layout === "phone" ? "Phone project" : "project")
        assert.deepEqual(mounted.texts(), [])
        assert.equal(mounted.isOut(mounted.more()), false)
        mounted.click(mounted.more())
        const details = mounted.popover("More header readings")
        assert.ok(details)
        assert.deepEqual(mounted.lines(details), ["Project", project.textContent, "Linked directory", "linked", "Branch", "feature", "Edit header"])
        mounted.setLocation("/linked/package", { directories: { "/linked/package": switched } })
        assert.equal(mounted.project(), project)
        assert.equal(mounted.popover("More header readings"), details)
        assert.deepEqual(mounted.lines(details), ["Project", project.textContent, "Linked directory", "linked", "Branch", "switched", "Edit header"])
        assertBranchMarkedInPlace(2)
        assert.equal(mounted.popover("More header readings"), details)
        continue
      }
      assert.equal(mounted.location()?.properties.title, "/linked/package")
      assert.match(mounted.locationText() ?? "", /^project · linked ·\s*branch\s+feature$/)
      mounted.setLocation("/linked/package", { directories: { ...directories, "/linked/package": switched } })
      assert.match(mounted.text(), /linked ·\s*branch\s+switched/)
      assertBranchMarkedInPlace(1)
    } finally { mounted.dispose() }
  }
})

test("a nested view with its own named back replaces only the toolbar back", () => {
  const mounted = fixture.mountToolbarBudget("phone")
  try {
    const back = () => mounted.controls().find(node => node.properties["aria-label"] === "Back to sessions")
    assert.ok(back())
    const title = "A long session name that the phone must shorten"
    mounted.setFrame({ destinationName: title })
    const heading = mounted.titleText()
    assert.equal(heading?.properties.title, title)
    const context = mounted.contextButton()
    mounted.setNested(true)
    assert.equal(mounted.titleText(), heading)
    assert.equal(mounted.contextButton(), context)
    assert.ok(!back())
    mounted.setNested(false)
    assert.ok(back())
  } finally { mounted.dispose() }
})

test("a module's place gives the narrow header its name, Back, and first menu rows, also with room for every reading, and a wide header none of them", () => {
  for (const layout of ["phone", "narrow", "wide"] as const) {
    const mounted = fixture.mountToolbarBudget(layout, ["token-speed"])
    try {
      mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
      mounted.setLocation(undefined, { directories: {} })
      mounted.setFrame({ projectRoot: undefined, destinationName: "Session A" })
      mounted.setRoom(1000)
      const runs: string[] = []
      const place = {
        id: "run", title: "Agent", back: { label: "Back to All agents", run: () => { runs.push("back") } },
        actions: [{ id: "next", label: "Next agent", staysOpen: true, run: () => { runs.push("next") } }, { id: "card", label: "Run", value: "1/2", run: () => { runs.push("card") } }],
        facts: [{ id: "state", label: "State", text: "Running" }],
      }
      mounted.setNested(true)
      mounted.setPlace(place)
      const back = () => mounted.controls().find((node) => node.properties["aria-label"] === place.back.label)
      if (layout === "wide") {
        assert.deepEqual([mounted.titleText()?.textContent, back(), mounted.isOut(mounted.more())], ["Session A", undefined, true])
        const title = mounted.titleText()
        mounted.setPlace({ ...place, title: "Session A", updating: true })
        mounted.setFrame({ sessionId: "session-b", destinationName: undefined })
        assert.equal(title?.textContent, "Session A, updating")
        mounted.setFrame({ destinationName: "Session B" })
        mounted.setPlace({ ...place, title: "Session B" })
        assert.equal(title?.textContent, "Session B")
        continue
      }
      assert.deepEqual([mounted.titleText()?.textContent, mounted.hidden(), mounted.isOut(mounted.more())], ["Agent", [], false])
      mounted.click(back())
      mounted.click(mounted.more())
      const menu = mounted.popover("More")
      assert.ok(menu)
      const [next] = mounted.moreRows()
      mounted.click(next)
      mounted.setSession("session-b", ready)
      mounted.setPlace({ ...place, title: "Other", facts: [{ id: "state", label: "State", text: "Failed" }] })
      assert.equal(mounted.popover("More"), menu, "the menu stays with the place through a move to another session")
      assert.equal(mounted.moreRows()[0], next)
      assert.ok(mounted.lines(menu).includes("Failed"))
      // While the next session is read, the readings stay with the name that they are of, and actions on the old readings wait.
      mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
      const [texts, list] = [mounted.texts(), mounted.readings()]
      assert.ok(texts.length > 0)
      mounted.setPlace({ ...place, title: "Other", updating: true })
      mounted.setSession("session-c")
      assert.equal(mounted.titleText()?.textContent, "Other, updating")
      assert.deepEqual(mounted.texts(), texts)
      assert.ok(mounted.readings().every((node, index) => node === list[index]))
      mounted.click(mounted.moreRows()[1])
      assert.deepEqual(runs, ["back", "next"])
      mounted.setPlace(place)
      assert.notDeepEqual(mounted.texts(), texts, "the readings of the next session take their place")
      mounted.click(mounted.moreRows()[1])
      assert.deepEqual(mounted.moreRows(), [])
      assert.deepEqual(runs, ["back", "next", "card"])
      mounted.setPlace({ ...place, sessionless: { mark: "failed" } })
      assert.equal(mounted.mark()?.properties["aria-label"], "Error")
      assert.deepEqual(mounted.texts(), [], "the readings are of the session under the place")
      mounted.click(mounted.more())
      mounted.setPlace(undefined)
      assert.deepEqual(mounted.moreRows(), [], "the menu goes with its place")
    } finally { mounted.dispose() }
  }
})

const ready = {
  totalsLoading: false as const, totalTokens: 12345, contextPromptTokens: 4000,
  cost: 1.25, billedCost: 0.5, priceUnavailable: false, contextPercent: 25, compactionThreshold: 100_000,
}

const stopped = fixture.stoppedSession(65_000)

test("the header shows the chosen readings in order, and each keeps its control through live totals", async () => {
  const mounted = fixture.mountToolbarBudget()
  try {
    const stable = mounted.stableControl()
    assert.deepEqual(mounted.texts(), ["…", "totals loading"])
    mounted.setBudget({ ...ready, totalTokens: 0, contextPromptTokens: 0, cost: 0, billedCost: 0, contextPercent: 0 })
    assert.deepEqual(mounted.texts(), [], "a new chat has nothing to read")
    mounted.setBudget({ ...ready, billedCost: 0, priceUnavailable: true })
    assert.deepEqual(mounted.texts(), ["4%", "~$1.25 · price unavailable"])
    mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18.24 })
    mounted.setFrame({ activeTime: { accumulatedActiveMs: 189_000, streamingStartedAt: null } })
    assert.deepEqual(mounted.texts(), ["4%", "$0.50", "~$0.75", "3m 09s", "18 tok/s"])
    const before = [...mounted.readings()]
    mounted.setBudget({ ...ready, billedCost: 0.75, averageGenerationTokensPerSecond: 24.56 })
    assert.deepEqual(mounted.texts(), ["4%", "$0.75", "~$0.50", "3m 09s", "25 tok/s"])
    assert.deepEqual(mounted.readings(), before)
    assert.equal(mounted.stableControl(), stable)
    mounted.setBudget({ ...ready, billedCost: 0.75, averageGenerationTokensPerSecond: 24.56, totalsUpdating: true })
    assert.deepEqual(mounted.texts(), ["4% · totals updating", "$0.75", "~$0.50", "3m 09s", "25 tok/s"])
    assert.equal(mounted.contextButton()?.properties["aria-label"], "Context usage 4%, totals updating. 4,000 tokens used. This session compacts by itself at 100,000 tokens.")
    assert.deepEqual(mounted.readings(), before)
    mounted.setBudget({ ...ready, billedCost: 0.75, averageGenerationTokensPerSecond: 24.56 })
    assert.deepEqual(mounted.texts(), ["4%", "$0.75", "~$0.50", "3m 09s", "25 tok/s"])
    assert.deepEqual(mounted.readings(), before)
    const time = mounted.reading("Time")
    assert.equal(time?.properties["aria-disabled"], true)
    assert.equal(time?.properties.tabindex, -1)
    mounted.click(time)
    assert.deepEqual([mounted.opened, mounted.invoked], [[], []])
    for (const label of ["Money spent", "Subscription value", "Token speed"]) mounted.click(mounted.reading(label))
    assert.deepEqual(mounted.invoked, ["stats", "stats", "stats"])
    mounted.setHeader(["time", "context"])
    assert.deepEqual(mounted.texts(), ["3m 09s", "4%"])
    mounted.setBudget({ ...ready, billedCost: 0.75, totalsUpdating: true })
    assert.deepEqual(mounted.texts(), ["3m 09s", "4% · totals updating"], "a time from the live clock has no mark")
    mounted.setFrame({ sessions: [{ ...stopped, totalsUpdating: true }] })
    assert.deepEqual(mounted.texts(), ["1m 05s · totals updating", "4%"], "a recorded time has it")
    mounted.setFrame({ sessions: [stopped] })
    mounted.setBudget({ ...ready, billedCost: 0.75 })
    assert.deepEqual(mounted.texts(), ["1m 05s", "4%"])
    assert.equal(mounted.reading("Time"), time, "a new order moves the control and keeps it")
    mounted.setHeader([])
    assert.deepEqual(mounted.texts(), [])
  } finally {
    mounted.dispose()
  }
})

test("the header draws a module's published view for the branch in front, and opens its page", () => {
  const mounted = fixture.mountToolbarBudget("wide", ["pull-request", "ci", "from-a-newer-build"])
  try {
    const page = "https://github.com/acme/repo/pull/5401"
    const view = (state: "failed" | "running") => ({ github_status: { directories: { "/tmp/project": { branch: "feature", reading: {
      kind: "commit" as const, pullRequest: { number: 5401, state: "draft" as const, review: "changes-requested" as const, url: page }, checks: { state, count: 1, total: 3 },
    } } } } })
    mounted.setFrame({ git: { directories: { "/tmp/project": { branch: "feature" } } } })
    assert.deepEqual(mounted.texts(), [])
    mounted.setFrame({ modules: view("running") })
    assert.deepEqual(mounted.texts(), ["#5401 ✗ draft", "ci ●"])
    const checks = mounted.reading("CI")
    mounted.setFrame({ modules: view("failed") })
    assert.deepEqual(mounted.texts(), ["#5401 ✗ draft", "ci ✗"])
    assert.equal(mounted.reading("CI"), checks)
    assert.equal(checks?.properties["aria-label"], "CI: 1 of 3 checks failed")
    mounted.click(mounted.reading("Pull request"))
    assert.deepEqual(mounted.links, [page])
    mounted.setFrame({ git: { directories: { "/tmp/project": { branch: "next" } } } })
    assert.deepEqual(mounted.texts(), [])
  } finally { mounted.dispose() }
})

test("a running clock ticks in place and starts no request", async () => {
  jest.useFakeTimers()
  const mounted = fixture.mountToolbarBudget()
  try {
    mounted.setFrame({ budget: ready, activeTime: { accumulatedActiveMs: 0, streamingStartedAt: Date.now() } })
    const rowReads = mounted.countRowReads()
    mounted.requests.take()
    const nodes = [...mounted.readings()]
    jest.advanceTimersByTime(9_000)
    assert.equal(mounted.texts()[3], "09s")
    const time = mounted.reading("Time")
    jest.advanceTimersByTime(1_000)
    assert.equal(mounted.texts()[3], "10s")
    assert.equal(mounted.reading("Time"), time)
    assert.ok(nodes.every((node) => mounted.readings().includes(node)))
    assert.deepEqual(mounted.requests.take(), [])
    mounted.setBudget({ ...ready, billedCost: 0.75 })
    assert.equal(mounted.texts()[1], "$0.75")
    assert.equal(rowReads(), 0, "neither a tick nor a frame with the same chats searches them")
  } finally {
    mounted.dispose()
    jest.useRealTimers()
  }
})

test("readings that do not fit go behind one control from the first that does not, and return in place", async () => {
  const mounted = fixture.mountToolbarBudget("phone")
  try {
    mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
    const controls = [...mounted.readings()]
    // The project takes 104 and More takes 8, even when all readings fit.
    // Context takes 16, each cost 40, and speed 64.
    mounted.setRoom(167)
    assert.deepEqual(mounted.texts(), ["4%"])
    mounted.setRoom(168)
    assert.deepEqual(mounted.texts(), ["4%", "$0.50"])
    assert.equal(mounted.isOut(mounted.more()), false)
    assert.deepEqual(mounted.hidden(), ["subscription-value", "token-speed"])
    mounted.click(mounted.more())
    assert.deepEqual(mounted.moreRows().map((row) => row.children.map((child) => child.children.map((text) => text.text).join("") || child.text).join(" ")), ["Subscription value ~$0.75", "Token speed 18 tok/s", "Edit header"])
    mounted.click(mounted.moreRows()[1])
    assert.deepEqual(mounted.invoked, ["stats"])
    assert.deepEqual(mounted.moreRows(), [])
    mounted.click(mounted.more())
    mounted.click(mounted.moreRows().at(-1))
    assert.deepEqual(mounted.opened, ["header"])
    mounted.setRoom(0)
    mounted.click(mounted.more())
    mounted.click(mounted.moreRows()[0])
    assert.ok(mounted.popover("Context"), "a hidden context reading still explains itself")
    mounted.press(mounted.popoverOwner(), "Escape")
    assert.equal(mounted.popover("Context"), undefined)
    assert.equal(mounted.more()?.properties.focused, true)
    mounted.setRoom(304)
    mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18, totalsUpdating: true })
    mounted.setRoom(305)
    assert.deepEqual(mounted.texts(), ["4% · totals updating", "$0.50"], "the mark stays with the numbers on screen")
    mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
    mounted.setRoom(1000)
    assert.equal(mounted.texts().length, 4)
    assert.equal(mounted.isOut(mounted.more()), false)
    assert.deepEqual(mounted.readings(), controls)
    assert.deepEqual(mounted.hidden(), [])
  } finally { mounted.dispose() }
})

test("the changes to review keep their room before the readings, and a module's place has none", () => {
  const mounted = fixture.mountToolbarBudget("phone")
  const totals = () => mounted.controls().find((node) => node.properties.class === "review-totals")
  try {
    mounted.setModules(["review"])
    mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
    mounted.setRoom(168)
    assert.deepEqual(mounted.texts(), ["4%", "$0.50"])
    // Six characters take 48.
    mounted.setFrame({ modules: { review_totals: { totals: { files: 3, additions: 412, deletions: 7 } } } })
    mounted.setRoom(215)
    assert.equal(totals()?.textContent, "+412−7")
    assert.deepEqual(mounted.texts(), ["4%"])
    mounted.setRoom(216)
    assert.deepEqual(mounted.texts(), ["4%", "$0.50"])
    mounted.setPlace({ id: "run", title: "Agent", back: { label: "Back", run() {} }, actions: [], facts: [] })
    assert.equal(totals(), undefined)
    mounted.setPlace(undefined)
    assert.ok(totals())
  } finally { mounted.dispose() }
})

test("a mouse drag moves a reading, a press acts, and a finger only presses", async () => {
  const mounted = fixture.mountToolbarBudget("wide", ["money-spent", "subscription-value", "token-speed"])
  try {
    mounted.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
    const speed = mounted.reading("Token speed")
    assert.ok(speed)
    const touch = mounted.pointer(speed, "touch")
    touch.down(250); touch.move(10); touch.up(10)
    assert.deepEqual([mounted.changes, mounted.invoked], [[], ["stats"]])
    const mouse = mounted.pointer(speed, "mouse")
    mouse.down(250); mouse.move(253); mouse.up(253)
    assert.deepEqual([mounted.changes, mounted.invoked], [[], ["stats", "stats"]], "a small movement stays a press")
    mouse.down(250); mouse.move(10)
    assert.deepEqual(mounted.readings().map(mounted.order), [1, 2, 0], "the header previews the drop")
    mouse.up(10)
    assert.deepEqual(mounted.changes, [{ kind: "move", id: "token-speed", before: "money-spent" }])
    assert.deepEqual(mounted.invoked, ["stats", "stats"], "the end of a drag is not a press")
    assert.deepEqual(mounted.texts(), ["18 tok/s", "$0.50", "~$0.75"], "the drop holds while it saves")
    await mounted.answerSetting(false)
    assert.deepEqual(mounted.texts(), ["$0.50", "~$0.75", "18 tok/s"], "a refused move returns")
    const again = mounted.pointer(speed, "mouse")
    again.down(250); again.move(10); again.up(10)
    await mounted.answerSetting(true)
    assert.deepEqual(mounted.texts(), ["18 tok/s", "$0.50", "~$0.75"], "the drop holds until the saved order paints")
    mounted.setHeader(["token-speed", "money-spent", "subscription-value"])
    mounted.setHeader(["money-spent", "token-speed", "subscription-value"])
    assert.deepEqual(mounted.texts(), ["$0.50", "18 tok/s", "~$0.75"], "a later order from elsewhere wins")
    assert.equal(mounted.reading("Token speed"), speed)
    const still = mounted.pointer(speed, "mouse")
    still.down(150); still.move(140); still.up(140)
    assert.equal(mounted.changes.length, 2, "a drop in place saves nothing")
    again.down(250); again.move(10); again.up(10)
    const stats = mounted.invoked.length
    touch.down(250); touch.up(250)
    assert.equal(mounted.invoked.length, stats + 1, "a tap after a mouse drag is a press")
    again.down(250); again.move(10)
    const { changes, invoked } = mounted
    const before = [changes.length, invoked.length]
    mounted.setFrame({ panelSettings: { kind: "failed", cause: new Error("offline"), scope: "session" } })
    assert.deepEqual(mounted.readings().map(mounted.order), [undefined, undefined, undefined], "a drag ends when the settings are not there")
    again.up(10)
    assert.deepEqual([changes.length, invoked.length], before, "and its release neither moves nor presses")
  } finally { mounted.dispose() }
  const narrow = fixture.mountToolbarBudget("wide", ["money-spent", "subscription-value", "token-speed"])
  try {
    narrow.setBudget({ ...ready, averageGenerationTokensPerSecond: 18 })
    narrow.setRoom(100)
    assert.deepEqual(narrow.hidden(), ["token-speed"])
    const spent = narrow.reading("Money spent")
    assert.ok(spent)
    const mouse = narrow.pointer(spent, "mouse")
    mouse.down(50); mouse.move(500); mouse.up(500)
    assert.deepEqual(narrow.changes, [{ kind: "move", id: "money-spent", before: "token-speed" }], "a drop at the end stays in front of what does not show")
  } finally { narrow.dispose() }
})

test("the context reading shows loading and usage, and compacts only through its explanation", async () => {
  const mounted = fixture.mountToolbarBudget("phone")
  try {
    assert.equal(mounted.contextButton()?.properties["aria-label"], "Context totals loading")
    mounted.setBudget(ready)
    assert.equal(mounted.contextText(), "4%")
    assert.equal(mounted.contextButton()?.properties["aria-label"], "Context usage 4%. 4,000 tokens used. This session compacts by itself at 100,000 tokens.")
    const button = mounted.contextButton()
    mounted.setBudget({ ...ready, compactionTriggerTokens: 0 })
    assert.equal(mounted.contextButton()?.properties["aria-label"], "Context usage 25%. 4,000 tokens used, 25% of the model's window. This session compacts by itself when the window is full.")
    mounted.setBudget({ ...ready, compactionThreshold: 0, compactionTriggerTokens: 8_000 })
    assert.equal(mounted.contextButton(), button)
    assert.equal(mounted.contextText(), "25%")
    assert.equal(mounted.contextButton()?.properties["aria-label"], "Context usage 25%. 4,000 tokens used, 25% of the model's window. Automatic compaction is off.")
    mounted.click(mounted.contextButton())
    assert.ok(mounted.popover("Context"))
    assert.equal(mounted.contextButton()?.properties.title, undefined, "the hover tooltip must not cover the explanation")
    assert.equal(mounted.compactions(), 0)
    mounted.compactContext()
    assert.equal(mounted.popover("Context"), undefined)
    assert.equal(mounted.contextButton()?.properties.title, mounted.contextButton()?.properties["aria-label"])
    assert.equal(mounted.compactions(), 1)
    assert.equal(mounted.contextButton()?.properties["aria-busy"], true)
    await mounted.answerCompaction()
    assert.equal(mounted.contextButton()?.properties["aria-busy"], undefined)
  } finally { mounted.dispose() }
})

test("the context explanation offers the view of what is sent only while its module is on", () => {
  const mounted = fixture.mountToolbarBudget("phone")
  const offer = () => mounted.popoverButton("Show what is sent")
  try {
    mounted.setModules([])
    mounted.setBudget(ready)
    mounted.click(mounted.contextButton())
    assert.ok(mounted.popoverButton("Compact now"))
    assert.equal(offer(), undefined)
    mounted.setModules(["context-view"])
    const popover = mounted.popover("Context")
    mounted.click(offer())
    assert.deepEqual([mounted.invoked, mounted.compactions()], [["context"], 0])
    assert.ok(popover)
    assert.equal(mounted.popover("Context"), undefined, "the view takes the place of the explanation")
    assert.equal(mounted.contextButton()?.properties.focused, true, "closing the view returns to the ring")
    mounted.setRoom(0)
    mounted.click(mounted.more())
    mounted.click(mounted.moreRows()[0])
    mounted.click(offer())
    assert.equal(mounted.invoked.length, 2, "a ring without room offers it too")
    assert.equal(mounted.more()?.properties.focused, true)
  } finally { mounted.dispose() }
})

test("the total value reading opens its two amounts, which follow the usage in place", () => {
  const mounted = fixture.mountToolbarBudget("wide", ["context", "total-value"])
  try {
    mounted.setBudget(ready)
    assert.deepEqual(mounted.texts(), ["4%", "~$1.25"])
    const total = mounted.reading("Total value")
    mounted.click(total)
    const popover = mounted.popover("Total value")
    assert.ok(popover)
    const amounts = [...popover.children[0]?.children ?? []]
    const meaning = "Subscription value is what that usage would cost at API prices."
    assert.deepEqual(mounted.lines(popover), ["Money spent", "$0.50", "Subscription value", "~$0.75", meaning])
    assert.equal(total?.properties["aria-expanded"], "true")
    assert.equal(total?.properties.title, undefined, "the hover tooltip must not cover the amounts")
    mounted.setBudget({ ...ready, billedCost: 1.25, priceUnavailable: true })
    assert.deepEqual(mounted.lines(popover), ["Money spent", "$1.25", "Subscription value", "~$0.00", meaning, "Some usage has no known price, so the real total can be higher."])
    assert.equal(mounted.popover("Total value"), popover)
    assert.deepEqual(popover.children[0]?.children, amounts, "a new amount keeps its node")
    mounted.press(mounted.popoverOwner(), "Escape")
    assert.equal(mounted.popover("Total value"), undefined)
    assert.equal(total?.properties.focused, true)
    assert.equal(total?.properties["aria-expanded"], undefined)
    assert.deepEqual([mounted.invoked, mounted.compactions()], [[], 0])
  } finally { mounted.dispose() }
})

test("one explanation shows at a time, and it closes with an outside press, its chat, or its amounts", () => {
  const mounted = fixture.mountToolbarBudget("phone", ["context", "total-value"])
  const shown = () => ["Context", "Total value"].filter((label) => mounted.popover(label) !== undefined)
  try {
    mounted.setBudget(ready)
    mounted.click(mounted.contextButton())
    assert.deepEqual(shown(), ["Context"])
    mounted.click(mounted.reading("Total value"))
    assert.deepEqual(shown(), ["Total value"])
    mounted.click(mounted.contextButton())
    assert.deepEqual(shown(), ["Context"])
    mounted.setSession("session-b", ready)
    assert.deepEqual(shown(), [], "the explanation goes with the chat that it explains")
    mounted.click(mounted.reading("Total value"))
    mounted.pressOn(mounted.popover("Total value"))
    assert.deepEqual(shown(), ["Total value"], "a press on the amounts keeps them")
    mounted.pressOn()
    assert.deepEqual(shown(), [])
    mounted.click(mounted.reading("Total value"))
    mounted.setBudget({ totalsLoading: true, compactionThreshold: 100_000 })
    assert.deepEqual(shown(), [])
    mounted.setBudget(ready)
    mounted.setRoom(0)
    mounted.click(mounted.more())
    mounted.click(mounted.moreRows()[1])
    assert.deepEqual(shown(), ["Total value"], "a hidden reading still explains itself")
    assert.deepEqual(mounted.moreRows(), [])
    mounted.press(mounted.popoverOwner(), "Escape")
    assert.deepEqual(shown(), [])
    assert.equal(mounted.more()?.properties.focused, true)
  } finally { mounted.dispose() }
})

test("the header counts other sessions with questions only when the list is not beside it", async () => {
  for (const layout of ["narrow", "phone", "folded"] as const) {
    const mounted = fixture.mountToolbarBudget(layout)
    try {
      assert.equal(mounted.needs(), undefined)
      mounted.setNeedsYou("session-b", "session-c")
      mounted.setUpdate({ kind: "installed", version: "1.4.0" })
      const needs = mounted.needs()
      assert.equal(needs?.properties["aria-label"], "2 sessions need you", layout)
      assert.match(mounted.text(), /2 \?$/)
      assert.equal(mounted.controls().at(-1), needs)
      assert.equal(mounted.controls().at(-2)?.properties["aria-label"], "Dismiss update", "the update chip sits beside the pill")
      mounted.setNeedsYou("session-a", "session-b")
      assert.equal(mounted.needs(), needs, "a new count keeps the pill")
      assert.equal(needs?.properties["aria-label"], "1 session needs you")
      assert.match(mounted.text(), /1 \?$/)
      mounted.click(needs)
      assert.deepEqual(mounted.opened, ["sessions"])
      mounted.setNeedsYou("session-a")
      assert.equal(mounted.needs(), undefined)
    } finally { mounted.dispose() }
  }
  const beside = fixture.mountToolbarBudget("wide")
  try {
    beside.setNeedsYou("session-b", "session-c")
    assert.equal(beside.needs(), undefined)
  } finally { beside.dispose() }
})

test("the header counts the working agents of its session on every layout, and opens the list on Agents", () => {
  const row = (id: string, status: "running" | "waiting_on_parent" | "completed", kind: "subagent" | "command" = "subagent") =>
    ({ id, kind, title: id, startedAtMs: 0, cardToolUseId: id, status })
  const index = (...rows: BackgroundWorkRow[]) => ({ backgroundIndex: { status: "ready" as const, rows } })
  for (const layout of ["wide", "folded", "phone", "narrow"] as const) {
    const mounted = fixture.mountToolbarBudget(layout)
    try {
      mounted.setFrame(index(row("server", "running", "command")))
      assert.equal(mounted.agents(), undefined, "commands alone show no count")
      mounted.setFrame(index(row("server", "running", "command"), row("a", "running"), { ...row("b", "waiting_on_parent"), parentRowId: "a" }, row("c", "completed")))
      const control = mounted.agents()
      const word = control?.children.find((node) => node.properties.class === "toolbar-agents-word")
      assert.equal(control?.textContent, "2working")
      assert.equal(word?.textContent, "working", "a narrow pane leaves out the word alone")
      const drawn = () => control?.children[0]?.children[0]?.children[0]?.properties.d
      const ring = drawn()
      assert.equal(typeof ring, "string")
      assert.equal(mounted.controls().at(-1), control)
      mounted.click(control)
      assert.deepEqual([mounted.opened, mounted.agentsTab()], [["background"], "agents"])
      mounted.setSession("session-b")
      mounted.setFrame({ backgroundIndex: { status: "loading" } })
      assert.equal(mounted.agents(), control)
      assert.equal(control?.textContent, "2working", "the count stays until the next session's is read")
      mounted.setFrame(index(row("c", "completed")))
      assert.equal(mounted.agents(), control)
      assert.equal(control?.textContent, "Agents")
      assert.equal(control?.properties["aria-label"], "Agents, open the agents list")
      assert.notEqual(drawn(), ring, "without a number the control draws a list, not the ring of a working agent")
      mounted.setFrame(index())
      assert.equal(mounted.agents(), undefined)
      mounted.setFrame({ backgroundIndex: { status: "ready", rows: [], pullRequests: [{ label: "acme/mobile#482", url: "https://github.com/acme/mobile/pull/482" }] } })
      assert.equal(mounted.agents()?.textContent, "Agents")
      let reads = 0
      const triggers = Array.from({ length: 20 }, (_, i) => ({
        id: `watch-${i}`, ownerId: "parent", get targetId() { reads++; return i === 19 ? "session-b" : "other" },
        title: "Recheck", status: "Paused", paused: true, rule: "Once", instructions: "Report", lastEvent: null, nextAt: null,
      }))
      mounted.setModules(["triggers"])
      mounted.setFrame({ ...index(), modules: { triggers } })
      assert.equal(mounted.agents()?.textContent, "Agents", "a paused watch alone opens the overview")
      reads = 0
      for (let i = 0; i < 5; i++) mounted.setFrame({ streamingToolText: { call: { content: String(i) } } })
      assert.equal(reads, 0, "a streamed frame must not scan the project's watches")
      mounted.setModules([])
      assert.equal(mounted.agents(), undefined)
      mounted.setFrame({ ...index(), pendingQuestion: { kind: "question", toolUseId: "ask", timestamp: 1, questions: [{ question: "Which layout?", multiSelect: false, choices: [{ kind: "freeform", label: "Other" }] }] } })
      assert.equal(mounted.agents()?.textContent, "Agents", "a question alone opens the overview")
    } finally { mounted.dispose() }
  }
})
