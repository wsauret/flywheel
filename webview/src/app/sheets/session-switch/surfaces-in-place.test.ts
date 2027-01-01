import assert from "node:assert/strict"
import { jest, test } from "bun:test"

import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import type { Surface } from "./session-switch-fixture.js"

/** The one behaviour test of the web surfaces whose scope can change (PI-INTERACTION-298, ARCH-PROTOCOL-086). A new
 *  surface that reads through `createReading` or `hold` and draws with `ReadingView` takes one entry in `SURFACES` and
 *  one case in the fixture. The tests of a surface itself then cover only what is its own, such as a typed draft.
 *
 *  Not here, with their own tests:
 *  - The header, its editor and the slash menu draw the settings that Settings draws here, in chrome without a
 *    `ReadingView` (session-switch.test.ts).
 *  - Cloud agents reads with mutations whose failures are answers with their own ways on. Both clients draw one state
 *    machine (modules/cloud-agents/sheet.test.ts).
 *  - The session list searches titles that it has beside messages that it reads (session-list-budget.test.tsx).
 *  - The workflow card and an agent's view, also in the header of a narrow pane, follow live domains through their own
 *    navigation (modules/workflows/workflow-places.test.ts).
 *  - Doctor, Reclaim storage, Add project, the module views, a session's preview, tool groups and file changes each read
 *    one scope for as long as they are mounted. */

const { mountSessionSwitch }: typeof import("./session-switch-fixture.js") = await buildMemoryHostFixture(new URL("session-switch-fixture.tsx", import.meta.url))
const { mountWorkflowModels }: typeof import("../../../modules/workflows/screen/models-sheet-fixture.js") = await buildMemoryHostFixture(new URL("../../../modules/workflows/screen/models-sheet-fixture.tsx", import.meta.url))

type Page = ReturnType<typeof mountSessionSwitch>
type Node = ReturnType<Page["nodes"]>[number]
type Scope = "a" | "b" | "work"

type RegisteredSurface = SharedCase & (
  /** The fixture mounts the surfaces of the app by name. */
  | { readonly surface: Extract<Surface, string>; readonly mount?: undefined }
  | { readonly surface: string; readonly mount: () => Page }
)

interface SharedCase {
  /** The query that the content waits for. */
  readonly read: Page["queries"][number]["type"]
  /** The query that starts once `read` answered. One Retry waits for both. */
  readonly next?: Page["queries"][number]["type"]
  /** What the surface could not read, as its reason names it. */
  readonly what: string
  /** Words that only the content of this scope has. Chats `a` and `b` share a profile, and `work` has another. */
  readonly says: (scope: Scope) => string
  /** Asks for the content of another scope. Without it another chat comes to the front. */
  readonly change?: (page: Page, scope: Scope) => Promise<void>
  /** The change asks for another part of one scope, so a part that cannot be read leaves the earlier one (F4). */
  readonly keepsOnFailure?: true
  /** Reads the same scope again. Without it the connection opens a new lane. */
  readonly reread?: (page: Page) => Promise<void>
  /** Brings the surface to the content that the entry is about. */
  readonly open?: (page: Page) => Promise<void>
  /** The nodes of the content. Without it they are the rows of a sheet. */
  readonly content?: (page: Page) => readonly Node[]
  /** An action on the content. Absent when the content only shows, or when what it changes is not of the scope. */
  readonly act?: (page: Page) => Promise<void>
}

const RANGE = { a: "Month", b: "7d", work: "All" } as const
const profile = (scope: Scope) => scope === "work" ? "Work" : "Default"
const reporter = (page: Page) => page.classed("sheet-row").filter((node) => node.textContent.includes("Reporter"))
const options = (page: Page) => page.nodes().filter(({ properties }) => properties.role === "option")

const SURFACES: readonly RegisteredSurface[] = [
  { surface: "settings", read: "authStatusSnapshot", what: "the settings", says: (scope) => `Available models${profile(scope)}`, open: (page) => page.type("Search settings", "/"), act: (page) => page.toggle("Idle compaction") },
  { surface: "capabilities", read: "authStatusSnapshot", what: "the settings", says: () => "Subagents", act: (page) => page.toggle("Subagents") },
  { surface: "providers", read: "authStatusSnapshot", what: "the providers", says: (scope) => `This session${profile(scope)}`, act: (page) => page.press("Disconnect") },
  { surface: "provider-models", read: "provider_models.query", what: "the catalog", says: (scope) => `Auto-enable new models${profile(scope)}`, act: (page) => page.press("✓ Alpha") },
  { surface: "provider-models", read: "authStatusSnapshot", what: "the accounts", says: (scope) => `Profile${profile(scope)}`, act: (page) => page.press("✓ Alpha") },
  { surface: "profiles", read: "authStatusSnapshot", what: "the profiles", says: (scope) => scope === "work" ? "This sessionWork" : "This session · New sessionsDefault" },
  { surface: "profiles", mount: () => mountSessionSwitch("profiles", { focus: { kind: "pick-profile" } }), read: "authStatusSnapshot", what: "the profiles", says: (scope) => `This session currently uses ${profile(scope)}`, open: (page) => page.press("Work"), act: (page) => page.press("This session") },
  { surface: "models", read: "authStatusSnapshot", next: "modelAssignments", what: "the roles", says: (scope) => `model-of-${scope}`, act: (page) => page.press("Reset") },
  { surface: "models", read: "authStatusSnapshot", next: "modelAssignments", what: "the models", says: () => "model-two", open: (page) => page.press("Main agent"), act: (page) => page.press("model-two") },
  { surface: "models", read: "modelAssignments", what: "the roles", says: (scope) => `model-of-${scope}`, act: (page) => page.press("Reset") },
  { surface: "model", read: "authStatusSnapshot", next: "modelOptions", what: "the models", says: (scope) => `Effort: Chat ${scope}`, act: (page) => page.press("model-two") },
  { surface: "model", read: "modelOptions", what: "the models", says: (scope) => `Effort: Chat ${scope}`, act: (page) => page.press("model-two") },
  { surface: "instructions", read: "promptSections", what: "the text", says: (scope) => `text-of-${scope}`, content: (page) => page.classed("instructions-passage") },
  { surface: "status", read: "usage.stats", what: "the reporter", says: (scope) => `status-of-${scope}`, content: reporter, act: (page) => page.fire(reporter(page).at(-1), "onClick") },
  { surface: "background", read: "sessionBackgroundWork", what: "the agents and commands", says: (scope) => `command-of-${scope}`, open: (page) => page.press("Commands"), content: (page) => page.classed("command-row"), reread: (page) => page.rereadBackground(), act: (page) => page.press("Stop") },
  { surface: "review", mount: () => mountSessionSwitch({ moduleSheet: "review" }), read: "reviewFiles", what: "the changes", says: scope => `file-of-${scope}.ts`, content: page => page.classed("review-file"), reread: page => page.press("Refresh") },
  { surface: "stats", mount: () => mountSessionSwitch({ moduleSheet: "usage-stats" }), read: "usage.stats", what: "the stats", says: (scope) => `stats-of-${scope}` },
  { surface: "context", mount: () => mountSessionSwitch({ moduleSheet: "context-view" }), read: "context.request", what: "the request", says: (scope) => `context-of-${scope}`, content: (page) => page.classed("context-row"), reread: (page) => page.press("Show the latest request") },
  { surface: "usage", mount: () => mountSessionSwitch({ moduleSheet: "usage" }), read: "usage.spend", what: "usage", says: (scope) => `spend-of-${RANGE[scope]}`, keepsOnFailure: true, open: (page) => page.press("Spend"), change: (page, scope) => page.press(RANGE[scope]), content: (page) => page.nodes().filter(({ tag }) => tag === "summary") },
  { surface: "workflow-models", mount: mountWorkflowModels, read: "modelAssignments", what: "this workflow's models", says: (scope) => `model-of-${scope}`, change: (page, scope) => page.publishRun(scope), act: (page) => page.press("Reset all") },
  { surface: "mention", read: "projectFiles", what: "files", says: (scope) => `one-${scope}.ts`, keepsOnFailure: true, change: (page, scope) => page.mention(scope), content: options, act: (page) => page.fire(options(page)[0], "onClick") },
  { surface: "find", read: "transcriptSearch", what: "matches", says: (scope) => `match-of-${scope}`, change: (page, scope) => page.type("Find in transcripts", scope), content: options, act: (page) => page.fire(options(page)[0], "onClick") },
]

/** Compares nodes by identity, because two mounts of one row are deeply equal. */
const assertSame = (actual: readonly Node[], expected: readonly Node[], message: string): void => {
  assert.ok(expected.length > 0, "there must be content to compare")
  assert.ok(actual.length === expected.length && actual.every((node, index) => node === expected[index]), message)
}

for (const entry of SURFACES) {
  const { surface, read, next, what, says } = entry
  const content = (page: Page) => entry.content?.(page) ?? page.classed("sheet-row")
  /** Lets a pause in the typing pass. */
  const rest = async (page: Page) => { jest.advanceTimersByTime(200); await page.settle() }
  const change = async (page: Page, scope: Scope) => { await (entry.change ?? ((shown, id) => shown.select(id)))(page, scope); await rest(page) }
  const reread = (page: Page) => (entry.reread ?? ((shown) => shown.openLane()))(page)
  const updating = (page: Page) => /Updating…/.test(page.text())
  const shows = (page: Page, scope: Scope) => page.text().includes(says(scope))
  /** What actions reached. A picked model first reads its efforts. */
  const effects = (page: Page) => [page.writes().length, page.opened.length, page.picked.length, page.queries.filter(({ type }) => type === "effortOptions").length, page.reports.length]
  const shared = (name: string, run: (page: Page) => Promise<void>) => test(`${surface}, ${what} by ${read}: ${name}`, async () => {
    jest.useFakeTimers()
    const page = entry.mount === undefined ? mountSessionSwitch(entry.surface) : entry.mount()
    try {
      await page.settle()
      await page.select("a")
      await rest(page)
      await entry.open?.(page)
      await rest(page)
      assert.ok(shows(page, "a"), page.text())
      await run(page)
    } finally {
      page.dispose()
      jest.useRealTimers()
    }
  })

  shared("a late answer keeps the content, marks it and lets no action through, and the answer takes its place", async (page) => {
    const before = content(page)
    page.hold(read)
    await change(page, "work")
    assertSame(content(page), before, "the content stays while the next scope is read")
    assert.ok(updating(page), page.text())
    const quiet = effects(page)
    await entry.act?.(page)
    await rest(page)
    assert.deepEqual(effects(page), quiet, "an action on content of another scope reaches nothing")
    await page.answer(read)
    assert.ok(shows(page, "work") && !updating(page), page.text())
    await entry.act?.(page)
    await rest(page)
    if (entry.act) assert.notDeepEqual(effects(page), quiet, "the action works on content of the wanted scope")
  })

  shared("a second change drops the late answer of the first", async (page) => {
    const before = content(page)
    page.hold(read)
    await change(page, "work")
    await change(page, "b")
    await page.answerFirst(read)
    assertSame(content(page), before, "the answer of the scope that was passed over shows nothing")
    assert.ok(updating(page), page.text())
    await page.answer(read)
    assert.ok(shows(page, "b") && !updating(page), page.text())
  })

  shared("a first read that fails says why and offers Retry", async (page) => {
    const before = content(page)
    page.hold(read)
    await change(page, "work")
    await page.fail(read)
    assert.match(page.text(), /offline|refresh failed/)
    if (entry.keepsOnFailure) assertSame(content(page), before, "another part of one scope leaves the earlier one")
    else {
      assert.ok(page.text().includes(`Could not read ${what}: offline`), page.text())
      assert.ok(says("a") === says("work") ? !shows(page, "a") : !page.text().includes(says("a")), "the content of the other scope leaves")
    }
    // Usage keeps the choice that failed as its Retry.
    const again = () => surface === "usage" ? change(page, "work") : page.press("Retry")
    const retry = page.button("Retry")
    page.hold(read)
    await again()
    if (retry) {
      assert.ok(page.button("Retry") === retry, "the pressed button keeps its focus while the read runs")
      if (!entry.keepsOnFailure) assert.match(page.text(), /offline/, "the reason stays until the read answers")
    }
    await page.answer(read)
    assert.ok(shows(page, "work"), page.text())
    assert.doesNotMatch(page.text(), /offline|refresh failed/)
  })

  if (next) shared("a Retry whose second read is late, and then fails, keeps the reason and the pressed button", async (page) => {
    page.hold(read)
    await change(page, "work")
    await page.fail(read)
    const retry = page.button("Retry")
    page.hold(read, next)
    await page.press("Retry")
    for (const step of [() => page.answer(read), () => page.fail(next)]) {
      await step()
      assert.ok(retry && page.button("Retry") === retry, "the pressed button keeps its focus")
      assert.ok(page.text().includes(`Could not read ${what}: offline`), page.text())
    }
    await page.press("Retry")
    assert.ok(shows(page, "work"), page.text())
  })

  if (!entry.keepsOnFailure) shared("the reason of a failed read is not given for the next scope", async (page) => {
    page.hold(read)
    await change(page, "work")
    await page.fail(read)
    page.hold(read)
    await page.press("Retry")
    await change(page, "b")
    assert.doesNotMatch(page.text(), /offline/)
    await page.answer(read)
    assert.ok(shows(page, "b"), page.text())
  })

  shared("a reread that fails keeps the content and says why, and an equal answer keeps every node", async (page) => {
    const [before, words] = [content(page), page.text()]
    page.hold(read)
    await reread(page)
    assertSame(content(page), before, "the content stays while it is read again")
    await page.fail(read)
    assertSame(content(page), before, "the content stays when its reread fails")
    // Where `next` gives the content, only its own reread can leave that behind, and its entry covers it.
    if (!next) assert.match(page.text(), /Not updated: offline|Could not list files: offline|update delayed|refresh failed/)
    await reread(page)
    assertSame(content(page), before, "an equal answer keeps the nodes")
    assert.equal(page.text(), words)
  })
}
