import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"
import type { LoadedWorkflowView } from "../../../../../src/protocol/session/workflow-view-protocol-types.js"
import { controlActionKey } from "../../../client/action-key.js"
import { navigationConnection } from "../../../client/session/navigation/session-navigation-fixture.js"
import { settle } from "../../../test-support/session-connection-fixture.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { workflowViewCursor } from "../../../../../src/protocol/modules/workflows.js"
import type { FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("agent-header-fixture.tsx", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "workflow-agent-memory-host", setup(builder) {
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((candidate) => candidate.kind === "entry-point")
if (!output) throw new Error("Agent fixture build produced no JavaScript")
const fixture: typeof import("./agent-header-fixture.js") = await importBuiltModule(output)

const VIEW: LoadedWorkflowView = {
  attemptsStatus: "loaded", state: "running",
  attempts: ["json", "yaml"].map((id) => ({ id, definitionId: id, briefId: id, name: id, status: "running", startedAt: 1_000, sessionId: `member-${id}` })),
  tree: { nodes: [
    { id: "formats", kind: "phase", form: "parallel", phaseId: "formats", label: "Formats", parentId: null, disposition: "running" },
    ...["json", "yaml"].map((id) => ({ id, kind: "agent" as const, definitionId: id, label: id, parentId: "formats", disposition: "running" as const, attempts: 1, currentAttemptId: id })),
  ], currentAgentNodeId: "yaml" },
}

function mountWithClock(view: LoadedWorkflowView) {
  const real = { now: Date.now, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval }
  let now = 10_000
  const ticks = new Map<number, () => void>()
  let next = 0
  Date.now = () => now
  Object.assign(globalThis, { setInterval: (run: () => void) => { ticks.set(++next, run); return next }, clearInterval: (id: number) => ticks.delete(id) })
  const restore = () => {
    Object.assign(globalThis, { setInterval: real.setInterval, clearInterval: real.clearInterval })
    Date.now = real.now
  }
  try {
    const mounted = fixture.mountAgentView(view, "json")
    return {
      ...mounted,
      ticks,
      advance(ms: number) { now += ms; for (const tick of ticks.values()) tick() },
      dispose() { try { mounted.dispose() } finally { restore() } },
    }
  } catch (error) {
    restore()
    throw error
  }
}

test("the real agent view scopes controls and busy state to the open agent and freezes its parked clock", async () => {
  const mounted = mountWithClock(VIEW)
  try {
    assert.deepEqual(mounted.labels(), ["Interrupt"])
    mounted.setBusyKey(controlActionKey("interrupt", "member-yaml"))
    assert.deepEqual(mounted.busy(), [undefined])
    mounted.setBusyKey(controlActionKey("interrupt", "member-json"))
    assert.deepEqual(mounted.busy(), [true])
    await mounted.click("Interrupt")
    assert.deepEqual(mounted.sent, [{ type: "chat.interrupt", sessionId: "member-json" }])
    // The agent's session worked 4s before the interrupt; the wait adds none.
    mounted.setLive([{ attemptId: "json", sessionId: "member-json", operations: 0, interruptedAt: 5_000, duration: 4_000, revision: 0 }])
    assert.deepEqual(mounted.labels(), ["Resume"])
    assert.equal(mounted.input()?.hidden, false)
    assert.match(mounted.text(), /json\s*Interrupted.*4s/)
    assert.equal(mounted.ticks.size, 0)
    await mounted.click("Resume")
    assert.deepEqual(mounted.sent[1], { type: "chat.resume", sessionId: "member-json" })
    mounted.setLeaf("yaml")
    assert.deepEqual(mounted.labels(), ["Interrupt"])
    assert.equal(mounted.ticks.size, 1)
    mounted.setRow((row) => ({ ...row, lifecycleState: "inactive", active: false, working: false }))
    mounted.setInterruptible(false)
    assert.deepEqual(mounted.labels(), ["Resume"])
    mounted.setRow(row => ({ ...row, admittedActions: [] }))
    assert.equal(mounted.input()?.hidden, true)
    mounted.setView({ ...VIEW, tree: { ...VIEW.tree, nodes: VIEW.tree.nodes.map((node) => node.id === "yaml" ? { ...node, disposition: "completed" } : node) } })
    assert.deepEqual(mounted.labels(), [])
  } finally {
    mounted.dispose()
  }
})

test("an agent has finished for its composer once its session's newest attempt completed, and never while it failed or runs again in that session", () => {
  const mounted = fixture.mountAgentView(VIEW, "json")
  const [json, yaml] = VIEW.attempts
  assert.ok(json && yaml)
  /** What the composer reads after the attempts of json's one session took these states, oldest first. */
  const finishedAfter = (...states: readonly (typeof json.status)[]) => {
    mounted.setView({ ...VIEW, attempts: [...states.map((status, index) => ({ ...json, id: index === states.length - 1 ? json.id : `json-${index}`, status })), yaml] })
    return mounted.finished("member-json")
  }
  try {
    assert.equal(finishedAfter("running"), false)
    assert.equal(finishedAfter("failed"), false)
    assert.equal(finishedAfter("failed", "running"), false)
    assert.equal(finishedAfter("failed", "completed"), true)
    assert.equal(finishedAfter("completed"), true)
    assert.equal(mounted.finished("member-yaml"), false)
  } finally { mounted.dispose() }
})

test("the agent view's band names the way back and the whole workflow's progress, one agent line names the phase and the agent, Next agent shows the agent's place, and the prompt shows as one closed row", async () => {
  const prompt = { kind: "userMessage" as const, id: "prompt", content: "Format the json files.\nKeep the keys sorted.", timestamp: 0, pending: false, injected: false }
  const mounted = fixture.mountAgentView(VIEW, "json", [prompt, { kind: "text", id: "answer", content: "Formatted.", timestamp: 1 }])
  try {
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    // The band is the whole workflow's; the agent line is the agent's. The
    // way back from the full-size card names the card, and the workflow's
    // name stands apart from it. The count keeps its full words at every
    // width: a narrow band gives up the chits instead, and
    // each separator leads its own part, so a wrapped row never starts
    // with one.
    assert.equal(mounted.band(), "‹ All agents\u2699\uFE0E Workflow0/2 done·2 running")
    assert.deepEqual(mounted.names(), { phase: "formats", agent: "json" })
    assert.match(mounted.line() ?? "", /^formats›json.*Running/)
    assert.doesNotMatch(mounted.text(), /chip|phase formats/)
    assert.equal(mounted.navigation("[")?.properties["aria-label"], "Previous agent")
    assert.equal(mounted.navigation("]")?.properties["aria-label"], "Next agent 1/2")
    const previous = mounted.navigation("[")
    assert.ok(previous, "missing Previous agent")
    for (const button of [mounted.navigation("]"), previous]) {
      const click = button?.properties.onClick
      assert.ok(typeof click === "function")
      click()
    }
    assert.deepEqual(mounted.moves, [1, -1])
    mounted.setView(structuredClone(VIEW))
    assert.ok(mounted.elements().includes(previous))
    assert.equal(mounted.brief(), "▸Brief")
    assert.doesNotMatch(mounted.text(), /Keep the keys sorted/)
  } finally {
    mounted.dispose()
  }
})

test("a chat-launched agent names its chat and run and omits operations at any width", () => {
  const mounted = fixture.mountAgentView({ ...VIEW, name: "Run follow workflow" }, "json", [], {
    origin: "chat", runTitle: "Run Workflow with Supplied Inputs", chat: { shortTitle: "Run Workflow", title: "Launch Workflow with One Input" },
  })
  try {
    mounted.setLive([{ attemptId: "json", sessionId: "member-json", operations: 3, duration: 0, revision: 0 }])
    assert.match(mounted.line() ?? "", /^formats›jsonRunning(·\S+)?$/)
    const state = mounted.elements().find(node => String(node.properties.class).includes("part-state"))
    const name = mounted.elements().find(node => String(node.properties.class).includes("workflow-agent-name"))
    assert.ok(state && name)
    mounted.setLineWidth(8 * 25)
    mounted.setLive([{ attemptId: "json", sessionId: "member-json", operations: 4, duration: 0, revision: 1 }])
    assert.match(mounted.line() ?? "", /^formats›jsonRunning(·\S+)?$/)
    assert.doesNotMatch(mounted.line() ?? "", /ops/)
    assert.ok(mounted.elements().includes(state))
    assert.ok(mounted.elements().includes(name))
    assert.match(mounted.band() ?? "", /^‹ Launch Workflow with One Input\u2699\uFE0E Run follow workflow0/)
  } finally {
    mounted.dispose()
  }
})

test("history and semantic header facts stay resident across live view publications", () => {
  const view = { ...VIEW, attempts: [{ ...VIEW.attempts[0]!, id: "old", agentNodeId: "json", sessionId: "earlier", conversationId: "conversation" }, ...VIEW.attempts] }
  const mounted = mountWithClock(view)
  try {
    mounted.setLive([{ attemptId: "json", sessionId: "member-json", operations: 0, duration: 0, activeStartedAt: 1_000, revision: 0 }])
    const state = mounted.elements().find(node => String(node.properties.class).includes("part-state"))
    const time = mounted.elements().find(node => String(node.properties.class).includes("part-time"))
    assert.ok(state && time)
    assert.match(mounted.line() ?? "", /9s/)
    const past = mounted.elements().filter(node => node.tag === "button" && node.properties.class === "workflow-agent-next").at(-1)
    assert.ok(past)
    past.focus()
    mounted.setView(structuredClone(view))
    assert.ok(mounted.elements().includes(past))
    assert.equal(past.ownerDocument.activeElement, past)
    assert.ok(mounted.elements().includes(state))
    mounted.setLive([{ attemptId: "json", sessionId: "member-json", operations: 9, duration: 0, activeStartedAt: 1_000, revision: 1 }])
    assert.ok(mounted.elements().includes(state))
    assert.doesNotMatch(mounted.line() ?? "", /ops/)
    mounted.advance(5_000)
    assert.ok(mounted.elements().includes(time))
    assert.match(mounted.line() ?? "", /14s/)
    const click = past.properties.onClick
    assert.equal(typeof click, "function")
    if (typeof click === "function") click()
    assert.deepEqual(mounted.histories, ["earlier"])
  } finally {
    mounted.dispose()
  }
})

const activity: typeof import("../activity-fixture.js") = await buildMemoryHostFixture(new URL("../activity-fixture.tsx", import.meta.url))

type Attempt = LoadedWorkflowView["attempts"][number]
/** A run whose one item goes through a draft phase, then a review phase once `later` holds. */
function streamView(later: boolean, draft: Partial<Attempt> = {}): LoadedWorkflowView {
  const item = { nodeId: "item", key: "a", label: "A", ordinal: 1, text: "a" }
  const reviewing = later ? "running" as const : "pending" as const
  const list = { id: "items", expanded: true }
  return {
    attemptsStatus: "loaded", state: "running", name: "Focused build",
    attempts: [
      { id: "draft-0", agentNodeId: "draft-node", definitionId: "draft", briefId: "draft", name: "Draft", status: "failed", sessionId: "first-try", conversationId: "conversation" },
      { id: "draft-1", agentNodeId: "draft-node", definitionId: "draft", briefId: "draft", name: "Draft", status: later ? "completed" : "running", sessionId: "drafter", persona: { id: "implementer", roles: [] }, ...draft },
      ...(later ? [{ id: "review-1", definitionId: "review", briefId: "review", name: "Review", status: "running" as const, sessionId: "reviewer" }] : []),
    ],
    tree: { nodes: [
      { id: "draft-phase", kind: "phase", form: "list", phaseId: "draft", label: "Draft", parentId: null, disposition: later ? "completed" : "running", list },
      { id: "draft-node", kind: "agent", definitionId: "draft", label: "Draft", parentId: "draft-phase", disposition: later ? "completed" : draft.status ?? "running", attempts: 2, currentAttemptId: "draft-1", item, ...(draft.status === "failed" ? { reason: "The provider rejected the request." } : {}) },
      { id: "review-phase", kind: "phase", form: "list", phaseId: "review", label: "Review", parentId: null, disposition: reviewing, list },
      { id: "review-node", kind: "agent", definitionId: "review", label: "Review", parentId: "review-phase", disposition: reviewing, attempts: later ? 1 : 0, ...(later ? { currentAttemptId: "review-1" } : {}), item },
    ] },
  }
}

/** The real workflows client and session under the page's narrow session header. */
async function mountNarrow(initial: LoadedWorkflowView) {
  const { connection } = navigationConnection({ rows: ["chat", "drafter", "reviewer", "first-try"] })
  const listeners = new Set<(event: FrontendEvent) => void>()
  const page = activity.mountWorkflowPlaces({
    ...connection,
    subscribe(listener) { listeners.add(listener); const release = connection.subscribe(listener); return () => { listeners.delete(listener); release() } },
    query: runtimeQuery({
      workflowDetail: () => { throw new Error("The run's detail is unavailable") },
      workflowViewSnapshot: () => ({ snapshotPosition: 0, view: initial }),
      workflowLiveSnapshot: () => ({ snapshotPosition: 0, view: { agents: [] } }),
    }, connection.query),
  })
  const header = page.drawNarrowHeader()
  await settle()
  await page.session.select("chat")
  let position = 0
  const words = (elements: ReturnType<typeof header.rows>) => elements.map(node => node.textContent.replaceAll("\u00a0", " "))
  return {
    ...page, header,
    words: () => ({ title: header.title()?.textContent, back: header.backs().map(node => node.properties["aria-label"]), rows: words(header.rows()), facts: words(header.facts()) }),
    async open(link: string) { page.client.openUri(`flywheel://workflow/run${link}`); await settle() },
    async press(node: { click(): void } | undefined) { assert.ok(node, "missing control"); node.click(); await settle() },
    async publish(view: LoadedWorkflowView) {
      position += 1
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: workflowViewCursor("run"), position, prevPosition: position - 1, payload: { kind: "workflow_view.updated", workflowView: view } } })
      await settle()
    },
  }
}

test("a narrow agent view has the workflow and the agent in the session header's More menu, and Back names and reaches where the agent opened from", async () => {
  const page = await mountNarrow(streamView(true))
  try {
    await page.open("#agent=review-node")
    assert.deepEqual([page.words().title, page.words().back], ["reviewer", ["Back to Chat"]])
    await page.press(page.header.more())
    assert.deepEqual(page.words().rows, ["\u2699\uFE0E Focused build1/2 done · 1 running", "Previous agent", "Next agent1/1", "Edit header"])
    assert.deepEqual(page.words().facts, ["Phase", "review", "Agent", "A", "State", "Running", "Project", "project"])

    // The workflow's row opens the card over the agent, and Back returns to it.
    await page.press(page.header.row("Focused build"))
    assert.deepEqual(page.place(), { sessionId: "chat", parentSessionId: undefined, card: true })
    assert.deepEqual([page.words().back, page.words().rows], [[], []], "the card has its own Back")
    // From the card, Back names the card, and the workflow's row returns to it.
    await page.open("#agent=draft-node")
    assert.deepEqual([page.words().title, page.words().back], ["reviewer", ["Back to All agents"]], "a link follows the item")
    await page.press(page.header.more())
    await page.press(page.header.row("Focused build"))
    assert.equal(page.place().card, true)
    page.client.back()
    await settle()
    assert.deepEqual([page.place().sessionId, page.words().back], ["reviewer", ["Back to Chat"]], "no second card stands in the history")
    await page.press(page.header.backs()[0])
    assert.deepEqual([page.place(), page.words().title], [{ sessionId: "chat", parentSessionId: undefined, card: false }, "Chat"])
  } finally { page.dispose() }
})

test("a narrow agent view moves between agents with its menu open, and opens and leaves an earlier run", async () => {
  const page = await mountNarrow(streamView(true))
  try {
    await page.open("#agent=review-node")
    await page.press(page.header.more())
    const previous = page.header.row("Previous agent")
    await page.press(previous)
    assert.equal(page.words().title, "drafter")
    assert.equal(page.header.row("Previous agent"), previous)
    assert.deepEqual(page.words().facts.slice(0, 8), ["Phase", "draft", "Agent", "A", "Persona", "implementer", "State", "Completed"])
    await page.press(page.header.row("Next agent"))
    assert.equal(page.words().title, "reviewer")
    await page.press(page.header.row("Previous agent"))
    await page.press(page.header.row("Earlier run 1"))
    assert.deepEqual([page.words().title, page.words().rows], ["first-try", []])
    await page.press(page.header.more())
    await page.press(page.header.row("Latest run"))
    assert.equal(page.words().title, "drafter")
    await page.press(page.header.more())
    assert.equal(page.header.row("Latest run"), undefined)
  } finally { page.dispose() }
})

test("the narrow header and its open menu keep their nodes while the workflow progresses and the view follows its item", async () => {
  const page = await mountNarrow(streamView(false))
  try {
    await page.open("#agent=draft-node")
    await page.press(page.header.more())
    const { header } = page
    const resident = () => [header.title(), header.mark(), ...header.backs(), header.row("Focused build"), header.row("Previous agent"), header.row("Next agent"), ...header.facts().slice(0, 4)]
    const before = resident()
    assert.ok(before.every(node => node !== undefined))
    assert.equal(page.words().title, "drafter")
    assert.match(page.words().rows[0] ?? "", /0\/2 done · 1 running$/)
    await page.publish({ ...streamView(false), name: "Renamed Focused build" })
    assert.match(page.words().rows[0] ?? "", /Renamed Focused build/)
    assert.deepEqual(resident(), before)
    await page.publish(streamView(true))
    assert.equal(page.place().sessionId, "reviewer")
    assert.equal(page.words().title, "reviewer")
    assert.match(page.words().rows[0] ?? "", /1\/2 done · 1 running$/)
    assert.deepEqual(page.words().facts.slice(0, 2), ["Phase", "review"])
    assert.deepEqual(resident(), before)
  } finally { page.dispose() }
})

test("the narrow header names an agent that failed before it had a session, with its mark and its way back", async () => {
  const page = await mountNarrow(streamView(false, { status: "failed", sessionId: undefined }))
  try {
    await page.open("#agent=draft-node")
    assert.equal(page.place().sessionId, "chat")
    assert.deepEqual([page.words().title, page.words().back], ["draft › A", ["Back to Chat"]])
    assert.equal(page.header.mark()?.properties["aria-label"], "Error")
    await page.press(page.header.more())
    assert.ok(page.header.row("Next agent"))
    assert.ok(page.words().facts.includes("Failed"))
    await page.press(page.header.backs()[0])
    assert.equal(page.words().title, "Chat")
    assert.equal(page.header.mark()?.properties["aria-label"], undefined)
  } finally { page.dispose() }
})
