import { expect, test } from "bun:test"
import type { FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import type { LoadedWorkflowView } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { navigationConnection } from "../../client/session/navigation/session-navigation-fixture.js"
import { runtimeQuery } from "../../../../tests/helpers/runtime-dispatch.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { fakeLanes, LANE_BREAK } from "../../../../tests/helpers/fake-lanes.js"
import { plainAgentTree } from "../../../../tests/helpers/workflow-view.js"
import { hold, IDLE } from "../../../../src/protocol/runtime/reading.js"
import { currentHeld } from "../../../../tests/helpers/current-held.js"
import { createWorkflowInspections, type WorkflowReading } from "./inspection.js"
import { workflowCardControls } from "../../../../src/protocol/client/work/session-controls.js"
import { workflowCard as foldWorkflowCard } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowLiveCursor, workflowViewCursor, type WorkflowDetail } from "../../../../src/protocol/modules/workflows.js"
import assert from "node:assert/strict"
import { rendered } from "../../app/transcript/blocks/blocks-render-loader-fixture.js"
import { loadSemanticRowsFixture } from "../../test-support/rows/semantic-rows-loader-fixture.js"
import { ACTIVE_REVIEWS, fanoutView, REVIEW_KEYS } from "../../../../tests/unit/protocol/client/work/workflow/_workflow-card-fixtures.js"
import { loadActivityFixture } from "./activity-fixture-loader.js"

const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })

test("a workflow card draws its phases with their chits, the agents of a running phase as a tree, and the plan bar, and names no model and no operations", async () => {
  const { renderBlock, tool } = rendered
  const workflowCard = {
    done: 6, total: 21, failed: 1, finishedFailed: 0, running: 11, parked: 0, before: 0, after: 0,
    phases: [
      { key: "scout", phaseId: "scout", name: "Scout", form: "single" as const, state: "done" as const, done: 1, total: 1, failed: 0, startedAt: 0, completedAt: 5_000,
        detail: { text: "Gate scout present; changed no files", tone: "muted" as const }, agents: [{ agentNodeId: "scout:agent", attemptId: "scout:1", label: "scout", state: "done" as const }] },
      {
        key: "reviews", phaseId: "reviews", name: "Review", form: "list" as const, state: "running" as const, done: 2, total: 14, failed: 1, agentCount: 14,
        units: { done: 2, failed: 1, running: 11, parked: 0 }, startedAt: 500_000,
        agentNames: REVIEW_KEYS,
        agents: [
          { agentNodeId: "reviews:db", attemptId: "db:1", label: "db.ts", state: "failed" as const, detail: "Type check failed: db.ts:42 expects a Pool" },
          { agentNodeId: "reviews:config", attemptId: "config:1", label: "config.ts", state: "running" as const, startedAt: 507_000 },
        ],
        agentsMore: { count: 12, done: 2, running: 10, parked: 0, failed: 0, waiting: 0, skipped: 0 },
      },
      { key: "gates", phaseId: "gates", section: "verify", name: "gates", form: "parallel" as const, state: "queued" as const, done: 0, total: 2, failed: 0, agentCount: 2, units: { done: 0, failed: 0, running: 0, parked: 0 }, agentNames: ["lint", "typecheck"] },
      { key: "report", phaseId: "report", section: "verify", name: "Report", form: "single" as const, state: "queued" as const, done: 0, total: 1, failed: 0 },
    ],
  }
  const card = {
    kind: "agentGroup" as const, id: "workflow-1", toolUseId: "tu-workflow", containerKind: "workflow" as const,
    label: "Review Ui", description: "Review UI", status: "active" as const, children: [tool({ id: "inner", name: "bash", presentation: { name: "Bash", detail: "inner-call" }, fileChangeKind: undefined })],
    totalToolCount: 50, totalTokens: 104_200, linkUri: "flywheel://workflow/workflow", timestamp: Date.now(), card: workflowCard,
  }
  const html = renderBlock(card, { roles: { assignments: { chat: { model: "claude-opus-5.5", effort: "medium" } } } })
  // The glyph asks for its text form, which iOS Safari otherwise draws as a colour emoji.
  assert.match(html, /<span class="tool-title"><span class="workflow-glyph">\u2699\uFE0E <\/span>Review Ui<\/span>/)
  assert.doesNotMatch(html, />0s</)
  assert.doesNotMatch(html, /tokens/)
  assert.match(html, /class="workflow-card +opens *"/)
  assert.match(html, /class="workflow-card-id">reviews</)
  assert.match(html, /<div class="workflow-card-section wide-only">verify</)
  assert.match(html, /Next: gates, report/)
  const resumed = renderBlock({ ...card, card: { ...workflowCard, phases: workflowCard.phases.map(phase =>
    phase.key === "report" ? { ...phase, state: "done" as const, done: 1 } : phase) } })
  assert.match(resumed, /Next: gates</)
  assert.match(resumed, /class="workflow-card-id">report</)
  assert.ok(resumed.includes('class="workflow-card-section">verify<'), "the visible report needs its heading on a phone")
  // One chit for each unit up to the slots, then the slots in proportion:
  // the plan bar holds 21 of 40 on a desktop and 20 on a phone. Only the
  // desktop repeats chits for reviews and gates. The failed reviewer keeps a red chit.
  assert.equal(html.match(/class="workflow-chit /g)?.length, 21 + 20 + 12 + 2)
  assert.match(html, /workflow-chit tone-failed/)
  // A running phase shows its agents as a tree: the failed one first, then
  // the running one, then one counted line for the rest by state.
  const { mountWorkflowTree } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const mounted = mountWorkflowTree(workflowCard)
  try {
    assert.match(mounted.text(), /db\.ts.*Type check failed: db\.ts:42 expects a Pool.*config\.ts.*\+12 more · 2 done · 10 running/)
    assert.match(mounted.text(), /12 more: 2 done, 10 running/)
    assert.ok(mounted.elements().some(node => String(node.properties.class).startsWith("workflow-card-agent state-failed")))
    assert.ok(mounted.elements().some(node => String(node.properties.class).startsWith("workflow-card-agent state-running")))
  } finally { mounted.dispose() }
  // The line of a phase of one agent opens that agent, as an agent line does.
  assert.match(html, /<button type="button" class="workflow-card-phase state-done[^"]*"[^>]*>[\s\S]*?scout/)
  assert.doesNotMatch(html, /agents\.ts · auth\.ts/)
  assert.ok(html.indexOf('class="workflow-card-bar"') < html.indexOf('class="workflow-card-phase'))
  assert.match(html, /<button type="button" class="workflow-card-phase state-queued[^"]*"[^>]*aria-disabled="true"[^>]*tabindex="-1"[^>]*>[\s\S]*?class="workflow-card-id">report</)
  // A phase of named agents that has not started names each agent in the
  // colour of an agent's name, with dots between them.
  assert.match(html, /<span class="workflow-card-agent-name">lint<\/span> · <span class="workflow-card-agent-name">typecheck<\/span>/)
  assert.match(html, /6\/21 done/)
  // A phone reads the short count, and drops the running part first when the label does not fit.
  assert.match(html, /bar-label phone-only"><span class="workflow-card-bar-part tone-plain ">6\/21<\/span><span class="workflow-card-bar-part tone-plain active"> \u00b7 11 running<\/span><span class="workflow-card-bar-part tone-failed "> \u00b7 1 failed</)
  assert.match(html, />Cancel</)
  for (const absent of [/operations/, /claude-opus-5\.5/, /inner-call/, /agent-activity-preview/]) assert.doesNotMatch(html, absent)
  const settled = renderBlock({ ...card, status: "completed", duration: 686_000, card: {
    ...workflowCard, done: 21, running: 0,
    phases: [{ ...workflowCard.phases[0]!, detail: { text: "The scout gate exists", tone: "muted" as const } }],
  } })
  assert.match(settled, /class="workflow-card settled opens *"/)
  assert.match(settled, /The scout gate exists</)
  assert.doesNotMatch(settled, /workflow-card-section|data-section=/)
  assert.match(settled, /Completed/)
  assert.doesNotMatch(settled, />Cancel</)
  assert.match(renderBlock({ ...card, status: "completed", card: undefined }), /This workflow&#39;s plan is unavailable\.|This workflow's plan is unavailable\./)
})
test("a card subscribes to hidden agents of shown phases but not to omitted phases", async () => {
  const { mountWorkflowTree } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const run = fanoutView(ACTIVE_REVIEWS)
  const outline = workflowOutline({ ...run, attempts: run.attempts.map(attempt => ({ ...attempt, sessionId: attempt.id })) })
  const card = foldWorkflowCard(outline, { settled: false })
  const mounted = mountWorkflowTree({ ...card, before: 1, phases: card.phases.slice(1) }, outline)
  try {
    expect(mounted.subscribed.has("scout-1")).toBe(false)
    expect(mounted.subscribed.has("reviews:14:review-1")).toBe(true)
  } finally { mounted.dispose() }
})

test("a card folded at both ends keeps both fold lines in place through equal updates and an advance", async () => {
  const { mountWorkflowTree } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const phase = (index: number, running: number) => ({ key: `p${index}`, phaseId: `p${index}`, name: `P${index}`, form: "single" as const, state: index < running ? "done" as const : index === running ? "running" as const : "queued" as const, done: index < running ? 1 : 0, total: 1, failed: 0 })
  const card = (before: number) => ({
    done: before + 2, total: 14, failed: 0, finishedFailed: 0, running: 1, parked: 0, before, after: 8 - before,
    phases: [0, 1, 2, 3, 4, 5].map(offset => phase(before + offset, before + 2)),
  })
  const mounted = mountWorkflowTree(card(5))
  try {
    const lines = () => mounted.elements().filter(node => /^workflow-card-(fold|phase)/.test(String(node.properties.class)))
    const folds = () => lines().filter(node => String(node.properties.class).startsWith("workflow-card-fold"))
    const shown = lines()
    const ends = folds()
    assert.equal(ends.length, 2)
    assert.match(shown[0]!.textContent, /5 done/)
    assert.match(shown.at(-1)!.textContent, /3 more/)
    mounted.publish(structuredClone(card(5)))
    assert.deepEqual(lines(), shown)
    mounted.publish(card(6))
    assert.deepEqual(folds(), ends)
    assert.equal(lines()[0], ends[0])
    assert.match(ends[0]!.textContent, /6 done/)
    assert.equal(lines().at(-1), ends[1])
    assert.match(ends[1]!.textContent, /2 more/)
  } finally { mounted.dispose() }
})

const view = (state: LoadedWorkflowView["state"]): LoadedWorkflowView => ({ attemptsStatus: "loaded", state, attempts: [], tree: plainAgentTree([]) })
const totals = { totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalInputTokens: 0, totalOutputTokens: 0 }
const detail: WorkflowDetail = {
  workflowId: "run", title: "Run", workflowDefinitionId: "probe", createdAt: "", lastUpdated: "", executionCwd: "/scratch",
  roleAssignments: { defaults: {}, overrides: {} }, launchedFrom: { parentSessionId: "chat", conversationId: "conversation", toolUseId: "call" },
  auth: null, workflowState: "failed", readability: "readable", admittedActions: ["workflow.resume", "workflow.delete"],
  totals, policyUsage: totals, attribution: "available", durationMs: 0, streamingStartedAt: null, activeIntervals: [], totalsLoading: false,
}

test("a workflow that starts and moves while its chat is hidden is complete when the chat first shows, and again on each return", async () => {
  const { mountWorkflowChats } = await loadActivityFixture()
  const attempts = (sessionId?: string): LoadedWorkflowView["attempts"] => [
    { id: "scout", definitionId: "scout", briefId: "scout", name: "scout", ...(sessionId === undefined ? { status: "pending" } : { status: "running", startedAt: 1, sessionId }) },
    { id: "report", definitionId: "report", briefId: "report", name: "report", status: "pending" },
  ]
  const plan = (sessionId?: string): LoadedWorkflowView => ({ attemptsStatus: "loaded", state: "running", attempts: attempts(sessionId), tree: plainAgentTree(attempts(sessionId)) })
  const reads: string[] = []
  const listeners = new Set<(event: FrontendEvent) => void>()
  const connection = fakeRuntimeConnection({
    onQuery: query => { reads.push(query.type) },
    queries: {
      workflowDetail: () => ({ snapshotPosition: 0, view: { ...detail, workflowState: "running", admittedActions: ["workflow.interrupt"] } }),
      workflowViewSnapshot: () => ({ snapshotPosition: 0, view: plan() }),
      workflowLiveSnapshot: () => ({ snapshotPosition: 0, view: { agents: [] } }),
      "workflow.modelRecords": () => ({ records: [{ phaseId: "report", definitionId: "report", roleId: "report" }] }),
      modelAssignments: ({ slots }) => slots.map(slot => ({ slot, label: "Report", model: "pending-model", effort: "low", modelSource: "default", matchesInheritedPair: true, configured: { kind: "absent" } })),
    },
  }, { subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } })
  let position = 0
  const work = (activity: string) => {
    position++
    const agent = { attemptId: "scout", sessionId: "scout-session", operations: 1, duration: 0, revision: position, activity: { name: "Read", detail: activity } }
    for (const listener of listeners) listener({ type: "patch", patch: { cursor: workflowLiveCursor("run"), position, prevPosition: position - 1, payload: { kind: "workflow_live.changed", agents: [agent], order: ["scout-session"] } } })
  }
  const card = {
    kind: "agentGroup" as const, id: "card", toolUseId: "launch", containerKind: "workflow" as const, status: "active" as const,
    label: "Review", description: "Review", children: [], totalToolCount: 0, timestamp: 0, linkUri: "flywheel://workflow/run",
  }
  const chats = mountWorkflowChats(connection, card)
  try {
    expect(reads).toEqual([])
    chats.deliver({ kind: "deltas", structural: true, streamingChanged: false, replaced: [{ localIndex: 0, prior: undefined, next: card, appendedText: "" }] })
    await settle()
    for (const listener of listeners) listener({ type: "patch", patch: { cursor: workflowViewCursor("run"), position: 1, prevPosition: 0, payload: { kind: "workflow_view.updated", workflowView: plan("scout-session") } } })
    work("first.ts")
    await settle()
    expect(chats.keptRoles()).toEqual([["scout-session"]])
    reads.length = 0
    for (const activity of ["second.ts", "third.ts"]) {
      work(activity)
      const shown = chats.show()
      expect(shown.text).toContain(activity)
      expect(shown.text).toContain("pending-model low")
      expect(shown.controls).toContain("Interrupt")
      chats.hide()
    }
    await settle()
    expect(reads).toEqual([])
  } finally { chats.dispose() }
  expect(chats.keptRoles()).toEqual([])
  expect(listeners.size).toBe(0)
})

test("a run and its agent opened from a forked chat go back level by level to the view that each was opened from, also once the run's detail names another chat", async () => {
  const { mountWorkflowPlaces } = await loadActivityFixture()
  const { connection } = navigationConnection({ rows: ["chat", "fork"] })
  const attempts: LoadedWorkflowView["attempts"] = [{ id: "draft", definitionId: "draft", briefId: "draft", name: "Draft", status: "completed", sessionId: "member" }]
  const page = mountWorkflowPlaces({ ...connection, query: runtimeQuery({
    workflowDetail: () => ({ snapshotPosition: 0, view: detail }),
    workflowViewSnapshot: () => ({ snapshotPosition: 0, view: { attemptsStatus: "loaded", state: "completed", attempts, tree: plainAgentTree(attempts) } }),
    workflowLiveSnapshot: () => ({ snapshotPosition: 0, view: { agents: [] } }),
  }, connection.query) })
  const { session, client } = page
  const card = "flywheel://workflow/run"
  const agent = `${card}#agent=draft`
  try {
    await settle()
    await session.select("fork")
    const fork = { sessionId: "fork", parentSessionId: undefined }
    client.openUri(card)
    await settle()
    expect(page.over()).toBe("fork")
    expect(page.place()).toEqual({ ...fork, card: true })
    client.openUri(agent)
    await settle()
    expect(page.over()).toBe("fork")
    expect(page.place()).toEqual({ sessionId: "member", parentSessionId: "fork", card: false })
    client.back()
    expect(page.place()).toEqual({ ...fork, card: true })
    client.back()
    expect(page.place()).toEqual({ ...fork, card: false })

    // Over a subagent that the fork's card opened, with the run's detail already read.
    await session.select("child", { label: "Review agent", parentSessionId: "fork" })
    await settle()
    for (const link of [card, agent]) {
      client.openUri(link)
      await settle()
      expect(page.over()).toBe("child")
      client.back()
      expect(page.place()).toEqual({ sessionId: "child", parentSessionId: "fork", card: false })
    }

    // An agent's session that a link in the fork names has no level of its own yet.
    await session.select("fork")
    await session.select("member", { label: "Draft", parentSessionId: "fork" })
    await settle()
    expect(page.over()).toBe("fork")
    client.back()
    expect(page.place()).toEqual({ ...fork, card: false })
  } finally { page.dispose() }
})

for (const [where, sessionId, shown, empty] of [["after its conversation", "member", "end", "surface"], ["in place of the conversation that it never had", undefined, "surface", "end"]] as const) test(`the view of a failed agent states why it failed and what the provider said ${where}`, async () => {
  const { mountWorkflowPlaces } = await loadActivityFixture()
  const { connection } = navigationConnection({ rows: ["chat", "earlier"] })
  const attempt = { id: "draft", agentNodeId: "draft", definitionId: "draft", briefId: "draft", name: "Draft", status: "failed" as const, ...(sessionId === undefined ? {} : { sessionId }) }
  const tree = { nodes: plainAgentTree([attempt]).nodes.map(node => node.kind === "agent" ? { ...node, reason: "The provider rejected the request.", providerDetail: "400 No such model." } : node) }
  const page = mountWorkflowPlaces({ ...connection, query: runtimeQuery({
    workflowDetail: () => ({ snapshotPosition: 0, view: detail }),
    workflowViewSnapshot: () => ({ snapshotPosition: 0, view: { attemptsStatus: "loaded", state: "failed", attempts: [{ ...attempt, id: "before", sessionId: "earlier", conversationId: "conversation" }, attempt], tree } }),
    workflowLiveSnapshot: () => ({ snapshotPosition: 0, view: { agents: [] } }),
  }, connection.query) })
  try {
    const pane = page.draw()
    await settle()
    await page.session.select("chat")
    page.client.openUri("flywheel://workflow/run#agent=draft")
    await settle()
    expect(pane.words("header")).toContain("draftFailed")
    expect(pane.words(shown)).toBe("The provider rejected the request.400 No such model.")
    expect(pane.words(empty)).toBe("")

    // The earlier session of the agent is not the one that failed last.
    pane.press("Earlier run 1")
    await settle()
    expect(page.place().sessionId).toBe("earlier")
    expect(pane.words("end") + pane.words("surface")).toBe("")
    pane.press("Latest run")
    await settle()
    expect(pane.words(shown)).toBe("The provider rejected the request.400 No such model.")
  } finally { page.dispose() }
})

test("inline workflow menus keep admitted controls and dispatch the selected action or parent-call Cancel", async () => {
  const { mountWorkflowActivity } = await loadActivityFixture()
  const sent: string[] = []
  let publish: ((reading: WorkflowReading) => void) | undefined
  const block = {
    kind: "agentGroup" as const, id: "workflow-menu", toolUseId: "workflow-call", containerKind: "workflow" as const,
    status: "active" as const, label: "Review", description: "Review files", children: [], totalToolCount: 1,
    timestamp: 0, linkUri: "flywheel://workflow/run",
  }
  const questions: { readonly title: string; readonly label: string; readonly answer: (confirmed: boolean) => void }[] = []
  const mounted = mountWorkflowActivity(block, {
    confirm: (request) => new Promise(answer => { questions.push({ title: request.title, label: request.confirmLabel, answer }) }),
    control: (id, kind) => { sent.push(`${id}:${kind}`) },
    subscribe: (_id, notify) => {
      publish = notify
      notify({ detail: { ...detail, workflowState: "running", admittedActions: ["workflow.interrupt"] }, plan: currentHeld(null), live: [] })
      return Object.assign(() => {}, { update() {} })
    },
  })
  const menuWords = () => mounted.elements().filter(node => node.properties.role === "menuitem").map(node => node.properties["aria-label"])
  try {
    mounted.click("Actions")
    assert.deepEqual(menuWords(), ["Interrupt", "Cancel"])
    mounted.click("Interrupt", true)
    assert.deepEqual(sent, ["run:interrupt"])
    assert.deepEqual(menuWords(), [])
    mounted.click("Actions")
    mounted.click("Cancel", true)
    assert.deepEqual(questions.map(({ title }) => title), ["Cancel Review?"])
    assert.equal(questions[0]!.label, "Cancel workflow")
    assert.deepEqual(mounted.terminated, [], "a Cancel waits for its confirmation")
    questions[0]!.answer(true)
    await Promise.resolve()
    assert.deepEqual(mounted.terminated, ["workflow-call"])
    mounted.setBlock({ ...block, status: "paused", pausedBy: "person" })
    publish?.({ detail: { ...detail, workflowState: "paused", admittedActions: ["workflow.resume"] }, plan: currentHeld(null), live: [] })
    mounted.click("Actions")
    assert.deepEqual(menuWords(), ["Resume"])
    mounted.click("Resume", true)
    assert.deepEqual(sent.at(-1), "run:resume")
    mounted.setBlock({ ...block, status: "error", failure: { title: "Failed", message: "The run failed.", guidance: "" } })
    publish?.({ detail: { ...detail, admittedActions: ["workflow.restart"] }, plan: currentHeld(null), live: [] })
    mounted.click("Actions")
    assert.deepEqual(menuWords(), ["Restart"])
    assert.match(mounted.text(), /Run it again from its request\./)
    mounted.click("Restart", true)
    assert.deepEqual(sent.at(-1), "run:restart")
  } finally { mounted.dispose() }
})

test("an inline workflow card says in place that an interrupt holds agents, and what the Resume beside its Interrupt starts", async () => {
  const { mountWorkflowActivity } = await loadActivityFixture()
  let publish: ((reading: WorkflowReading) => void) | undefined
  const running: WorkflowDetail = { ...detail, workflowState: "running", admittedActions: ["workflow.interrupt"] }
  const beside: WorkflowDetail = { ...running, admittedActions: ["workflow.interrupt", "workflow.resume"] }
  const run = (first: "completed" | "failed"): LoadedWorkflowView => {
    const agent = (id: string, status: LoadedWorkflowView["attempts"][number]["status"]) => ({ id, definitionId: id, briefId: id, name: id, status })
    const attempts = [agent("draft", first), agent("review", "running"), agent("report", "pending")]
    return { attemptsStatus: "loaded", state: "running", attempts, tree: plainAgentTree(attempts) }
  }
  const plan = run("completed")
  const failing = run("failed")
  const mounted = mountWorkflowActivity({
    kind: "agentGroup", id: "held-card", toolUseId: "workflow-call", containerKind: "workflow", status: "active", label: "Review", description: "Review files",
    children: [], totalToolCount: 1, timestamp: 0, linkUri: "flywheel://workflow/run",
  }, { subscribe: (_id, notify) => { publish = notify; notify({ detail: running, plan: currentHeld(plan), live: [] }); return Object.assign(() => {}, { update() {} }) } })
  const notices = () => mounted.text().match(/An interrupt holds.*?(?:them|again)\./g) ?? []
  const resumeTitles = () => mounted.elements().filter(node => node.properties["aria-label"] === "Resume").map(node => node.properties.title)
  const held = "Start every agent that an interrupt holds and run any failed agent again, with no new message."
  try {
    const card = mounted.elements().find(node => String(node.properties.class).split(" ").includes("workflow-card"))
    assert.ok(card)
    assert.deepEqual([notices(), resumeTitles()], [[], []])
    publish?.({ detail: { ...beside, startsHeld: true }, plan: currentHeld(plan), live: [] })
    assert.deepEqual([notices(), resumeTitles()], [["An interrupt holds the agents still to start. Resume starts them."], [held]])
    publish?.({ detail: { ...beside, startsHeld: true }, plan: currentHeld(failing), live: [] })
    assert.deepEqual([notices(), resumeTitles()], [["An interrupt holds the agents still to start. Resume starts them and runs failed agents again."], [held]])
    publish?.({ detail: beside, plan: currentHeld(failing), live: [] })
    assert.deepEqual([notices(), resumeTitles()], [[], ["Run the failed agents again, with no new message. Every finished agent that does not read a failed agent's output keeps its result."]])
    assert.ok(mounted.elements().includes(card), "the hold must not replace the card")
  } finally { mounted.dispose() }
})

test("a forked chat's copy of a workflow card draws from its block alone, and opens the workflow only while it exists", async () => {
  const { mountWorkflowActivity } = await loadActivityFixture()
  const agent = (id: string, status: LoadedWorkflowView["attempts"][number]["status"]) => ({ id, definitionId: id, briefId: id, name: id, status })
  const attempts = [agent("draft", "completed"), agent("review", "failed"), agent("report", "pending")]
  const plan: LoadedWorkflowView = { attemptsStatus: "loaded", state: "failed", attempts, tree: plainAgentTree(attempts) }
  const block = {
    kind: "agentGroup" as const, id: "copied-card", toolUseId: "workflow-call", containerKind: "workflow" as const, label: "Review", description: "Review files",
    children: [], totalToolCount: 1, timestamp: 0, linkUri: "flywheel://workflow/run", card: foldWorkflowCard(workflowOutline(plan), { settled: true }),
  }
  const failed = { ...block, status: "error" as const, failure: { title: "Failed", message: "The run failed.", guidance: "" } }
  const mount = (initial: Parameters<typeof mountWorkflowActivity>[0]) => mountWorkflowActivity(initial, {
    subscribe: (_id, notify) => {
      if (initial.copied) throw new Error("The copy read its run")
      notify({ detail, plan: currentHeld(plan), live: [] })
      return Object.assign(() => {}, { update() {} })
    },
  })
  /** The Resume controls, and the plan lines that act: an agent that started opens, and one that has not opens the run's model settings. */
  const offers = (mounted: ReturnType<typeof mount>) => ({
    resume: mounted.elements().filter(({ properties }) => properties["aria-label"] === "Resume").length,
    lines: mounted.elements().filter(({ properties }) => String(properties.class).startsWith("workflow-card-phase") && properties["aria-disabled"] !== true).length,
  })
  const own = mount(failed)
  try { expect(offers(own)).toEqual({ resume: 1, lines: 3 }) } finally { own.dispose() }
  /** Presses `node` as a browser does: the handler of each ancestor runs until one stops the event. */
  const press = (node: ReturnType<ReturnType<typeof mount>["elements"]>[number]): void => {
    const event = { stopped: false, stopPropagation() { event.stopped = true } }
    const handler = node.properties.onClick
    if (typeof handler === "function") handler(event)
    if (!event.stopped && node.parentNode !== null) press(node.parentNode)
  }
  const hunt = {
    key: "hunt", phaseId: "hunt", name: "Hunt", form: "list" as const, state: "parked" as const, done: 0, total: 4, failed: 0, agentCount: 4, units: { done: 0, failed: 0, running: 4, parked: 0 },
    agents: [{ agentNodeId: "hunt:a", label: "a", state: "parked" as const }], agentsMore: { count: 3, done: 0, running: 0, parked: 3, failed: 0, waiting: 0, skipped: 0 },
  }
  const phases = [...block.card.phases, hunt].map(phase => ({ ...phase, section: ["draft", "review"].includes(phase.phaseId) ? "work" : "verify" }))
  const long = { ...block, copied: true as const, card: { ...block.card, phases } }
  for (const copy of [{ ...failed, ...long }, { ...long, status: "interrupted" as const }]) {
    const mounted = mount(copy)
    try {
      expect(offers(mounted)).toEqual({ resume: 0, lines: 2 })
      expect(mounted.text()).toContain("1/3 done")
      const headings = () => mounted.elements().filter(node => node.properties.class === "workflow-card-section")
      const before = headings()
      expect(before).toHaveLength(2)
      mounted.setBlock({ ...copy, card: structuredClone(copy.card) })
      expect(headings()).toHaveLength(2)
      expect(headings()[0]).toBe(before[0])
      expect(headings()[1]).toBe(before[1])
      press(before[0]!)
      expect(mounted.openedWorkflows()).toEqual([])
      mounted.open()
      expect(mounted.openedWorkflows()).toEqual(["run"])
      // The counted line lists nothing here, so its press reaches the card.
      const pressCounted = () => press(mounted.elements().find(({ properties }) => String(properties.class).includes("workflow-card-counted"))!)
      pressCounted()
      expect(mounted.openedWorkflows()).toEqual(["run", "run"])
      const { linkUri: _linkUri, ...gone } = copy
      mounted.setBlock(gone)
      expect(offers(mounted)).toEqual({ resume: 0, lines: 0 })
      expect(mounted.text()).toContain("1/3 done")
      expect(mounted.text()).not.toMatch(/Open|unavailable/)
      pressCounted()
      mounted.open()
      expect(mounted.openedWorkflows()).toEqual(["run", "run"])
    } finally { mounted.dispose() }
  }
})

test("a resident transcript card keeps its values across demand changes and new lanes, and reads only the domains it demands", async () => {
  const reads: string[] = []
  const populated = view("running")
  const answered = (plan: LoadedWorkflowView | null, live = agents) => ({ detail, plan: hold<LoadedWorkflowView | null>(IDLE, "run", { kind: "ready", value: plan }), live })
  const agents = [{ sessionId: "agent", attemptId: "attempt", operations: 1, duration: 0, revision: 1 }]
  /** Answers a deferred read at `snapshotPosition`, with its domain's view or with none. */
  const resumed = new Map<string, (snapshotPosition: number, present: boolean) => void>()
  let defer = false
  const listeners = new Set<(event: FrontendEvent) => void>()
  const lanes = fakeLanes()
  const reconnect = () => {
    for (const listener of listeners) listener(LANE_BREAK)
    lanes.end()
    lanes.open()
  }
  const snapshot = <View>(type: string, held: View): { snapshotPosition: number; view: View | null } | Promise<{ snapshotPosition: number; view: View | null }> => {
    if (!defer) return { snapshotPosition: 1, view: held }
    const answer = Promise.withResolvers<{ snapshotPosition: number; view: View | null }>()
    resumed.set(type, (snapshotPosition, present) => answer.resolve({ snapshotPosition, view: present ? held : null }))
    return answer.promise
  }
  const connection = fakeRuntimeConnection({
    onQuery: query => { reads.push(query.type) },
    queries: {
      workflowDetail: () => snapshot("workflowDetail", detail),
      workflowViewSnapshot: () => snapshot("workflowViewSnapshot", populated),
      workflowLiveSnapshot: () => snapshot("workflowLiveSnapshot", { agents }),
    },
  }, { ...lanes.client, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } })
  const inspections = createWorkflowInspections(connection)
  try {
    const publications: WorkflowReading[] = []
    const card = inspections.subscribe("run", reading => { publications.push(reading) }, { kind: "card", status: "active", hasChoices: false })
    await settle()
    expect(reads).toEqual(["workflowDetail", "workflowViewSnapshot", "workflowLiveSnapshot"])
    expect(publications.at(-1)).toEqual(answered(populated))
    const beforePause = publications.length
    const held = answered(populated)
    card.update({ kind: "card", status: "paused", hasChoices: false })
    card.update({ kind: "card", status: "active", hasChoices: false })
    await settle()
    expect(publications.slice(beforePause)).toEqual([held, held])
    expect(reads).toEqual(["workflowDetail", "workflowViewSnapshot", "workflowLiveSnapshot"])
    defer = true
    /** Parks the card, reads what it still demands on a new lane, then resumes it. */
    const resumeOnNewLane = async () => {
      card.update({ kind: "card", status: "paused", hasChoices: false })
      reads.length = 0
      publications.length = 0
      reconnect()
      await settle()
      expect(reads).toEqual(["workflowDetail"])
      resumed.get("workflowDetail")!(2, true)
      await settle()
      card.update({ kind: "card", status: "active", hasChoices: false })
      await settle()
      expect(reads).toEqual(["workflowDetail", "workflowViewSnapshot", "workflowLiveSnapshot"])
      expect(publications).toEqual([held, held])
    }
    for (const [first, second] of [["workflowLiveSnapshot", "workflowViewSnapshot"], ["workflowViewSnapshot", "workflowLiveSnapshot"]] as const) {
      await resumeOnNewLane()
      resumed.get(first)!(2, true)
      await settle()
      expect(publications).toEqual([held, held, held])
      resumed.get(second)!(2, true)
      await settle()
      expect(publications).toEqual([held, held, held, held])
    }
    await resumeOnNewLane()
    resumed.get("workflowViewSnapshot")!(3, false)
    await settle()
    expect(publications.at(-1)).toEqual(answered(null))
    resumed.get("workflowLiveSnapshot")!(3, false)
    await settle()
    expect(publications.at(-1)).toEqual(answered(null, []))
    card()
  } finally { inspections.dispose() }
  expect(listeners.size).toBe(0)
})

test("a cold failed transcript card reads detail and offers Resume without opening view or live", async () => {
  const reads: string[] = []
  const connection = fakeRuntimeConnection({
    onQuery: query => { reads.push(query.type) },
    queries: { workflowDetail: () => ({ snapshotPosition: 1, view: detail }) },
  })
  const inspections = createWorkflowInspections(connection)
  let controls = workflowCardControls(undefined, false, false)
  try {
    const release = inspections.subscribe("run", reading => { controls = workflowCardControls(reading.detail, false, false) }, { kind: "card", status: "error", hasChoices: false })
    await settle()
    expect(reads).toEqual(["workflowDetail"])
    expect(controls).toEqual({ primary: "resume", stop: false })
    release()
  } finally { inspections.dispose() }
})

test("a workflow's row in the agents list reads its run only while its menu is open, and offers what the run admits", async () => {
  const { mountWorkflowPlaces } = await loadActivityFixture()
  const reads: string[] = []
  const sent: unknown[] = []
  const failedPlan = (): LoadedWorkflowView => {
    const attempts = [{ id: "draft", definitionId: "draft", briefId: "draft", name: "draft", status: "failed" as const }]
    return { attemptsStatus: "loaded", state: "running", attempts, tree: plainAgentTree(attempts) }
  }
  let admittedActions: WorkflowDetail["admittedActions"] = ["workflow.interrupt", "workflow.resume"]
  const { connection } = navigationConnection({})
  const places = mountWorkflowPlaces({
    ...connection,
    query: runtimeQuery({
      workflowDetail: () => { reads.push("detail"); return { snapshotPosition: 1, view: { ...detail, workflowState: "running", admittedActions } } },
      workflowViewSnapshot: () => { reads.push("view"); return { snapshotPosition: 1, view: failedPlan() } },
      workflowLiveSnapshot: () => ({ snapshotPosition: 1, view: { agents: [] } }),
    }, connection.query),
    dispatch: async (mutation) => { sent.push(mutation); return await connection.dispatch(mutation) },
  })
  const row = { id: "run", kind: "workflow", title: "Review", startedAtMs: 0, cardToolUseId: "call", target: { kind: "workflow", workflowId: "run" }, status: "running" } as const
  try {
    const actions = places.listActions(row)
    await settle()
    expect([actions.read(), reads]).toEqual([undefined, []])
    actions.want(true)
    expect(actions.read()).toBeUndefined()
    await settle()
    // A failed agent beside running ones can run again, which only the plan says.
    expect(actions.read()?.map(({ word }) => word)).toEqual(["Interrupt", "Resume"])
    actions.read()?.[0]?.run()
    expect(sent).toContainEqual({ type: "workflow.interrupt", workflowId: "run" })
    actions.want(false)
    expect(actions.read()).toBeUndefined()
    admittedActions = ["workflow.resume"]
    actions.setRow({ ...row, status: "interrupted" })
    actions.want(true)
    await settle()
    expect(actions.read()?.map(({ word }) => word)).toEqual(["Resume"])
  } finally { places.dispose() }
})
