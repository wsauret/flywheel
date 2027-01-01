/** @jsxImportSource @opentui/solid */
import { expect, it, spyOn } from "bun:test"
import { createRoot, createSignal, Show } from "solid-js"
import type { AgentGroupBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import { createRuntimeUiPatchSequencer } from "../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { rolesCursor, type RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"
import type { TranscriptChange } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { MODULE_DOMAIN_BINDINGS } from "../../../../src/protocol/client/modules/module-domain.js"
import { workflowCard } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowLiveCursor, workflowViewCursor } from "../../../../src/protocol/modules/workflows.js"
import { normalizeChatInput } from "../../../../src/infra/substrate/events/chat-input.js"
import type { LaunchModalRoute } from "../../../../src/infra/update/distribution/launch-state.js"
import type { AttachedRuntimeClient, FrontendEvent, RuntimeQuery } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeCursorIdentity, RuntimeUiPatchInput } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { FrontendAttempt, LoadedWorkflowView, WorkflowAgentLive } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { createChildViewerOpener } from "../../../../src/tui/child-viewer/create-child-viewer-opener.js"
import { createOverlayLayers } from "../../../../src/tui/components/modal-stack.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { NavigationProvider } from "../../../../src/tui/context/navigation.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import { RowWidthProvider } from "../../../../src/tui/context/transcript/row-width.js"
import { createModuleDomainIntakes } from "../../../../src/tui/hooks/state/domains/create-module-domain-intakes.js"
import { createRoleCache } from "../../../../src/tui/hooks/state/sessions/create-role-cache.js"
import type { TuiModuleClient } from "../../../../src/tui/tui-module-client.js"
import { workflowsTui } from "../../../../src/tui/modules/workflows/index.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { recordedQuery, runtimeDispatch, runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { workflowDetail } from "../../../helpers/runtime-views.js"
import { testRender } from "../../../helpers/tui-render.js"
import { plainAgentTree } from "../../../helpers/workflow-view.js"
import { openerViewerProps, viewerComposer, viewerSurface } from "../child-viewer/_child-session-viewer-fixtures.js"

const agent = (name: string, sessionId?: string): FrontendAttempt => ({
  id: name, definitionId: name, briefId: name, name, status: sessionId === undefined ? "pending" : "running",
  ...(sessionId === undefined ? {} : { sessionId, startedAt: 1_000 }),
})
const plan = (...attempts: readonly FrontendAttempt[]): LoadedWorkflowView => ({ attempts, attemptsStatus: "loaded", state: "running", tree: plainAgentTree(attempts) })
const reading = (attemptId: string, detail: string, revision: number): WorkflowAgentLive =>
  ({ attemptId, sessionId: `${attemptId}-session`, operations: 1, duration: 1_000, revision, activity: { name: "Read", detail } })
const serving = (model: string): RoleAssignmentView => ({ assignments: {}, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model, effort: "high" } } })
const card: AgentGroupBlock = {
  kind: "agentGroup", id: "card", toolUseId: "launch", containerKind: "workflow", status: "active", label: "Review UI", description: "Review UI",
  children: [], totalToolCount: 0, timestamp: 0, linkUri: "flywheel://workflow/run",
}

/** A runtime with one workflow, whose state a test moves as the runtime
 *  publishes it. It records every read that a client makes of the workflow. */
function runtime(initial: LoadedWorkflowView) {
  const sequencer = createRuntimeUiPatchSequencer()
  const listeners = new Set<(event: FrontendEvent) => void>()
  const at = (cursor: RuntimeCursorIdentity) => sequencer.snapshotPosition({ kind: "cursor", cursor })
  const reads: RuntimeQuery[] = []
  let view = initial
  let live: readonly WorkflowAgentLive[] = []
  let rolesHeld = Promise.resolve()
  let modelRowsAnswer: Promise<boolean> = Promise.resolve(true)
  let run = workflowDetail({ workflowId: "run", workflowState: "running", admittedActions: ["workflow.interrupt", "workflow.stop"] })
  const member = viewerSurface("workflow-agent").summary()!
  if (member.kind !== "workflow-agent") throw new Error("expected a workflow agent row")
  const memberRow = { ...member, id: "scout-session", workflowMembership: { kind: "attempt" as const, workflowId: "run", attemptId: "scout" } }
  const answer = runtimeQuery({
    sessionDetail: () => ({ view: {
      source: "durable", id: "scout-session", kind: "workflow-agent", conversationId: "conversation", budget: null, row: memberRow, status: {
        activity: "idle", activityStartedAt: 0, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0, activeBackgroundCommands: [],
        activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
        accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
      },
    } }),
    workflowDetail: () => ({ snapshotPosition: at(MODULE_DOMAIN_BINDINGS.workflow_detail.cursor("run")), view: run }),
    workflowViewSnapshot: () => ({ snapshotPosition: at(workflowViewCursor("run")), view }),
    workflowLiveSnapshot: () => ({ snapshotPosition: at(workflowLiveCursor("run")), view: { agents: live } }),
    roleSnapshot: async ({ sessionIds }) => { await rolesHeld; return { snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: serving("serving-model") })) } },
    "workflow.modelRecords": () => ({ records: view.attempts.map(({ definitionId }) => ({ phaseId: definitionId, definitionId, roleId: definitionId })) }),
    modelAssignments: async ({ slots }) => !await modelRowsAnswer ? [] : slots.map((slot) => ({ slot, label: "Agent", model: "pending-model", effort: "low", modelSource: "default", matchesInheritedPair: true, configured: { kind: "absent" } })),
  })
  const scripted = new Set<RuntimeQuery["type"]>(["sessionDetail", "workflowDetail", "workflowViewSnapshot", "workflowLiveSnapshot", "roleSnapshot", "workflow.modelRecords", "modelAssignments"])
  const client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> = {
    // Every other module domain reads on its own; those reads never answer.
    query: recordedQuery((query) => { if (scripted.has(query.type)) reads.push(query) }, (query) => scripted.has(query.type) ? answer(query) : new Promise<never>(() => {})),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    onLane: fakeLanes().onLane,
  }
  const publish = (input: RuntimeUiPatchInput) => {
    const patch = sequencer.publish(input)
    for (const listener of listeners) listener({ type: "patch", patch })
  }
  return {
    client, reads, publish,
    /** Keeps each later role reading unanswered until the returned call. */
    holdRoles() { const roles = Promise.withResolvers<void>(); rolesHeld = roles.promise; return roles.resolve },
    /** Changes the models that the profile can use, and keeps the settings that are read again unanswered until the
     *  returned call says whether the agents have a row. */
    changeCatalog(eligibilityRevision: number) {
      const rows = Promise.withResolvers<boolean>()
      modelRowsAnswer = rows.promise
      run = { ...run, auth: {
        eligibilityRevision, providers: [], warnings: [], profile: { id: "work", displayName: "Work", source: "default", availableProfiles: [] },
        subscriptionSpendConsent: { kind: "available", profileId: "work", usageGeneration: 0, authorityIncarnation: "test", authorityRevision: 0, accounts: [] },
      } }
      publish({ cursor: MODULE_DOMAIN_BINDINGS.workflow_detail.cursor("run"), payload: { kind: "workflow_detail.changed", view: run } })
      return rows.resolve
    },
    setPlan(next: LoadedWorkflowView) { view = next; publish({ cursor: workflowViewCursor("run"), payload: { kind: "workflow_view.updated", workflowView: next } }) },
    setLive(next: WorkflowAgentLive) { live = [next]; publish({ cursor: workflowLiveCursor("run"), payload: { kind: "workflow_live.changed", agents: [next], order: [next.sessionId] } }) },
  }
}

/** Mounts the module's real client over real caches, with one chat, `sessionId`,
 *  that holds the card and one that does not. An open viewer covers both. */
async function mountChats(fake: ReturnType<typeof runtime>, front: "card" | "other", { block: initial = card, sessionId = "chat" }: { readonly block?: AgentGroupBlock; readonly sessionId?: string } = {}) {
  const observers = new Set<(sessionId: string, change: TranscriptChange) => void>()
  return createRoot(async (dispose) => {
    const roles = createRoleCache({ appService: fake.client })
    const refuse = (): never => { throw new Error("The card opened a place") }
    const layers = createOverlayLayers()
    const navigated: string[] = []
    const toasts: string[] = []
    const returned: [string, string][] = []
    let inView = sessionId
    const { placeInFront, draftReturn } = createChildViewerOpener({
      viewerLayer: layers.viewer, chatInFront: () => inView, returnDraft: (chat, input) => { returned.push([chat, normalizeChatInput(input).text]) },
      showToast: refuse, openModuleSession: refuse, dispatchCommand: refuse, composer: viewerComposer(), viewer: () => openerViewerProps(),
    })
    const client = workflowsTui.createClient({
      domains: createModuleDomainIntakes({ appService: fake.client, hydration: fake.client }),
      client: { query: fake.client.query, dispatch: runtimeDispatch({}) }, hydration: fake.client,
      onTranscriptChange: (listener) => { observers.add(listener); return () => { observers.delete(listener) } },
      roleView: roles.view, ensureRoleViews: roles.ensureMany,
      viewerLayer: layers.viewer, viewer: () => openerViewerProps(), title: (id) => `Title of ${id}`, sessionInView: () => inView, placeInFront, draftReturn,
      navigateSession: async (id) => { navigated.push(id); inView = id }, showToast: ({ message }) => { toasts.push(message) }, confirmCancel: refuse, dispatchCommand: refuse,
      composer: viewerComposer(), openWorkflowModels: refuse,
    })
    const [tab, setTab] = createSignal(front)
    const [block, setBlock] = createSignal(initial)
    const viewer = () => { const element = layers.viewer.stack.at(-1)?.element; return typeof element === "function" ? element() : element }
    const render = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark"><RowWidthProvider value={{ width: () => 100, report: () => {} }}>
      <NavigationProvider value={(uri) => { void client.openUri(uri) }}><Show when={layers.viewer.stack.length === 0} fallback={viewer()}>
        {client.provide(() => <Show when={tab() === "card"} fallback={<text>other chat</text>}>{client.activity!.render({ get block() { return block() } })}</Show>)}
      </Show></NavigationProvider>
    </RowWidthProvider></ThemeProvider></TickPoolProvider>, { width: 102, height: 30 })
    const frame = async () => { await Bun.sleep(0); await render.renderOnce(); return render.captureCharFrame() }
    return {
      deliver(change: TranscriptChange) { for (const observe of observers) observe("chat", change) },
      /** Shows a chat and answers its first frame. */
      async show(next: "card" | "other") { setTab(next); await render.renderOnce(); return render.captureCharFrame() },
      navigated, client, frame, toasts, returned, setBlock,
      /** Puts another chat in front, as a tab does. */
      switchTo(id: string) { inView = id },
      type(text: string) { layers.viewer.paste(text) },
      /** The route a successor terminal reads, as the launch state carries it. */
      route: (): LaunchModalRoute => JSON.parse(JSON.stringify(layers.route())),
      views: () => layers.viewer.stack.length,
      async press(text: string) {
        const rows = (await frame()).split("\n")
        const y = rows.findIndex((line) => line.includes(text))
        await render.mockMouse.click(rows[y]!.indexOf(text), y)
        return await frame()
      },
      async key(name: string) { layers.input({ name }); return await frame() },
      dispose() { render.renderer.destroy(); dispose() },
    }
  })
}

// Hold the spinner between paints without freezing the event-loop turns that let late reads finish.
function holdCardTicks() {
  const timer = setInterval(() => {}, 1_000)
  clearInterval(timer)
  return spyOn(globalThis, "setInterval").mockReturnValue(timer)
}

it("a running card's first frame after another chat holds what changed meanwhile, and reads nothing", async () => {
  using _ticks = holdCardTicks()
  const fake = runtime(plan(agent("scout", "scout-session"), agent("report")))
  const chats = await mountChats(fake, "card")
  try {
    fake.setLive(reading("scout", "first.ts", 1))
    await Bun.sleep(0)
    const before = await chats.show("card")
    expect(before).toContain("first.ts")
    expect(await chats.show("other")).toContain("other chat")
    fake.setLive(reading("scout", "second.ts", 2))
    fake.reads.length = 0
    const after = await chats.show("card")
    expect(after).toMatch(/scout\s+serving-model high\s+Read second\.ts/)
    expect(after).toMatch(/report\s+pending-model low/)
    expect(after).toContain("Interrupt")
    await Bun.sleep(0)
    expect(await chats.show("card")).toBe(after)
    expect(fake.reads).toEqual([])
  } finally { chats.dispose() }
})

it("a workflow and an agent that start while their chat is hidden are complete in the card's first frame", async () => {
  using _ticks = holdCardTicks()
  const fake = runtime(plan(agent("scout"), agent("report")))
  const chats = await mountChats(fake, "other")
  try {
    chats.deliver({ kind: "window", reason: "merge", adopted: [{ ...card, id: "done", status: "completed", linkUri: "flywheel://workflow/done" }] })
    await Bun.sleep(0)
    expect(fake.reads).toEqual([])
    chats.deliver({ kind: "deltas", structural: true, streamingChanged: false, replaced: [{ localIndex: 0, prior: undefined, next: card, appendedText: "" }] })
    await Bun.sleep(0)
    fake.setPlan(plan(agent("scout", "scout-session"), agent("report")))
    fake.setLive(reading("scout", "second.ts", 1))
    await Bun.sleep(0)
    fake.reads.length = 0
    const first = await chats.show("card")
    expect(first).toMatch(/scout\s+serving-model high\s+Read second\.ts/)
    expect(first).toMatch(/report\s+pending-model low/)
    expect(first).toContain("Interrupt")
    await Bun.sleep(0)
    expect(await chats.show("card")).toBe(first)
    expect(fake.reads).toEqual([])
  } finally { chats.dispose() }
})

it("an agent that starts or gets a new attempt keeps the model that its line showed until the reading of its new session lands", async () => {
  const fake = runtime(plan(agent("scout", "scout-session"), agent("report")))
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/report\s+pending-model low/)
    const release = fake.holdRoles()
    fake.setPlan(plan(agent("scout", "scout-again"), agent("report", "report-session")))
    const during = await chats.frame()
    expect(during).toMatch(/scout\s+serving-model high/)
    expect(during).toMatch(/report\s+pending-model low/)
    release()
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/report\s+serving-model high/)
  } finally { chats.dispose() }
})

it("a card keeps the model of each agent when its run completes", async () => {
  const fake = runtime(plan(agent("scout", "scout-session"), agent("report", "report-session")))
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/report\s+serving-model high/)
    chats.setBlock({ ...copy("completed"), copied: undefined })
    expect(await chats.frame()).toMatch(/✓ scout\s+serving-model high/)
  } finally { chats.dispose() }
})

it.each(["cancelled", "stopped", "completed", "skipped"] as const)("an agent that can no longer start loses the model that it waited with: %s", async (end) => {
  const start = plan(agent("scout", "scout-session"), agent("report"))
  const fake = runtime(start)
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/report\s+pending-model low/)
    if (end === "skipped") fake.setPlan({ ...start, tree: { ...start.tree, nodes: start.tree.nodes.map((node) => node.id === "report" ? { ...node, disposition: "skipped" } : node) } })
    else chats.setBlock({ ...card, status: end, card: workflowCard(workflowOutline(start), { settled: true }) })
    const after = await chats.frame()
    expect(after).toMatch(/scout\s+serving-model high/)
    expect(after).toContain("report")
    expect(after).not.toContain("pending-model")
  } finally { chats.dispose() }
})

it("an agent that has started but has no session yet keeps the model that it waited with", async () => {
  const fake = runtime(plan(agent("scout", "scout-session"), agent("report")))
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/report\s+pending-model low/)
    fake.setPlan(plan(agent("scout", "scout-session"), { ...agent("report"), status: "running", startedAt: 1_000 }))
    expect(await chats.frame()).toMatch(/report\s+pending-model low/)
  } finally { chats.dispose() }
})

it("an agent that waits keeps its model while the run's settings are read again, and loses it when they name none", async () => {
  const fake = runtime(plan(agent("scout", "scout-session"), agent("report")))
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/report\s+pending-model low/)
    const asked = fake.reads.filter(({ type }) => type === "modelAssignments").length
    const answerRows = fake.changeCatalog(2)
    expect(await chats.frame()).toMatch(/report\s+pending-model low/)
    expect(fake.reads.filter(({ type }) => type === "modelAssignments")).toHaveLength(asked + 1)
    answerRows(false)
    await Bun.sleep(0)
    const after = await chats.frame()
    expect(after).toMatch(/scout\s+serving-model high/)
    expect(after).toContain("report")
    expect(after).not.toContain("pending-model")
  } finally { chats.dispose() }
})

it("a phase that folds as its run completes keeps the model that its agents share", async () => {
  const attempts = [agent("lint", "lint-session"), agent("types", "types-session")]
  const fake = runtime({ ...plan(...attempts), tree: { nodes: [
    { id: "gates", kind: "phase", form: "parallel", phaseId: "gates", label: "Gates", parentId: null, disposition: "running" },
    ...attempts.map(({ id }) => ({ id, kind: "agent" as const, definitionId: id, label: id, parentId: "gates", disposition: "running" as const, attempts: 1, currentAttemptId: id })),
  ] } })
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    expect(await chats.frame()).toMatch(/gates.*serving-model high/)
    chats.setBlock({ ...card, status: "completed", card: { done: 2, total: 2, failed: 0, finishedFailed: 0, running: 0, parked: 0, before: 0, after: 0, phases: [
      { key: "gates", phaseId: "gates", name: "Gates", form: "parallel", state: "done", done: 2, total: 2, failed: 0, agentCount: 2 },
    ] } })
    expect(await chats.frame()).toMatch(/✓ gates.*serving-model high/)
  } finally { chats.dispose() }
})

/** A fork's copy of the card, whose run the chat `parent` launched. */
const copy = (status: "completed" | "interrupted"): AgentGroupBlock => ({
  ...card, status, copied: true, card: { done: 1, total: 2, failed: 0, finishedFailed: 0, running: 0, parked: 1, before: 0, after: 0, phases: [
    { key: "scout", phaseId: "scout", name: "Scout", form: "single", state: "done", done: 1, total: 1, failed: 0, agents: [{ agentNodeId: "scout", attemptId: "scout", label: "scout", state: "done", startedAt: 1_000 }] },
  ] },
})
const mountFork = (status: "completed" | "interrupted" = "completed") =>
  mountChats(runtime(plan(agent("scout", "scout-session"), agent("report"))), "card", { sessionId: "fork", block: copy(status) })

it.each(["completed", "interrupted"] as const)("opens the run and an agent of a forked chat's %s card over the fork, which Escape returns to", async (status) => {
  const chats = await mountFork(status)
  try {
    for (const place of ["↗ Open", "✓ scout"]) {
      const opened = await chats.press(place)
      expect(chats.navigated).toEqual([])
      expect(opened).toContain("Title of fork")
      expect(opened).not.toContain("↗ Open")
      expect(await chats.key("escape")).toContain("↗ Open")
    }
  } finally { chats.dispose() }
})

it("follows a workflow link to the one view it names over the chat in front, and goes to a background target over the chat that launched it unless the person left during its read", async () => {
  const chats = await mountFork()
  try {
    for (const uri of ["flywheel://workflow/run", "flywheel://workflow/run#agent=scout"]) {
      expect(await chats.client.openUri(uri)).toBe(true)
      expect(chats.navigated).toEqual([])
      expect(chats.views()).toBe(1)
      expect(await chats.frame()).toContain("Title of fork")
      expect(await chats.key("escape")).toContain("↗ Open")
    }
    const left = chats.client.openTarget?.({ kind: "workflow", workflowId: "run" })
    chats.switchTo("other")
    expect(await left).toBe(true)
    expect(chats.navigated).toEqual([])
    expect(chats.views()).toBe(0)
    expect(await chats.client.openTarget?.({ kind: "workflow", workflowId: "run" })).toBe(true)
    expect(chats.navigated).toEqual(["parent"])
    expect(await chats.frame()).toContain("Title of parent")
  } finally { chats.dispose() }
})

it.each<[string, (client: TuiModuleClient) => Promise<boolean>]>([
  ["run", (client) => client.openUri("flywheel://workflow/run")],
  ["agent", (client) => client.openUri("flywheel://workflow/run#agent=scout")],
  ["agent's session", (client) => client.openSession({ id: "scout-session", kind: "workflow-agent" })],
])("opens a followed %s once, and only while the view that the person followed it from is in front", async (_name, open) => {
  const chats = await mountFork()
  try {
    await Promise.all([open(chats.client), open(chats.client)])
    expect(chats.views()).toBe(1)
    await chats.key("escape")
    const opening = open(chats.client)
    chats.switchTo("other")
    expect(await opening).toBe(true)
    expect(chats.views()).toBe(0)
  } finally { chats.dispose() }
})

it.each([
  ["completed", [["fork", "unsent"]], ["This agent finished. Your unsent draft is in the session's composer."]],
  ["failed", [], []],
] as const)("an unsent draft of a workflow agent that %s goes back only when the agent finished, to the chat that its view opened over", async (status, returned, toasts) => {
  const fake = runtime(plan(agent("scout", "scout-session"), agent("report")))
  const chats = await mountChats(fake, "card", { sessionId: "fork" })
  try {
    await chats.client.openUri("flywheel://workflow/run#agent=scout")
    await chats.frame()
    chats.type("unsent")
    expect(await chats.frame()).toContain("unsent")
    chats.switchTo("other")
    fake.setPlan(plan({ ...agent("scout", "scout-session"), status }, agent("report")))
    expect(await chats.frame()).not.toContain("Message agent")
    expect<readonly unknown[]>(chats.returned).toEqual(returned)
    expect<readonly unknown[]>(chats.toasts).toEqual(toasts)
  } finally { chats.dispose() }
})

it("a successor terminal shows a run's view over the chat in front, and Escape goes back through the views that were open", async () => {
  const before = await mountFork()
  const routes: LaunchModalRoute[] = []
  try {
    await before.press("✓ scout")
    routes.push(before.route())
    await before.key("escape")
    await before.press("↗ Open")
    routes.push(before.route())
    await before.press("scout")
    await before.press("scout")
    routes.push(before.route())
    expect(before.views()).toBe(2)
  } finally { before.dispose() }
  for (const [index, views] of [1, 1, 2].entries()) {
    const after = await mountFork()
    try {
      expect(await after.client.restore(routes[index]!)).toBe(true)
      expect(after.navigated).toEqual([])
      expect(after.views()).toBe(views)
      expect(await after.frame()).toContain(views === 1 ? "Title of fork" : "All agents")
      for (let view = 1; view < views; view++) expect(await after.key("escape")).toContain("Title of fork")
      expect(await after.key("escape")).toContain("↗ Open")
    } finally { after.dispose() }
  }
})

it.each([3, 30])("reads the roles of %i agents once, however often their plan and their models change", async (count) => {
  const names = Array.from({ length: count }, (_, index) => `agent-${index}`)
  const agents = () => plan(...names.map((name) => agent(name, `${name}-session`)))
  // A long run folds its first agents, so the last one always has a line.
  const last = `agent-${count - 1}`
  const fake = runtime(agents())
  const chats = await mountChats(fake, "card")
  try {
    await Bun.sleep(0)
    const roleReads = () => fake.reads.flatMap((query) => query.type === "roleSnapshot" ? [query.sessionIds.length] : [])
    expect(roleReads()).toEqual([count])
    for (let edit = 0; edit < 3; edit++) {
      fake.setPlan(agents())
      fake.publish({ cursor: rolesCursor(`${last}-session`), payload: { kind: "roles.updated", roles: serving(`edited-${edit}`) } })
    }
    await Bun.sleep(0)
    expect(await chats.show("card")).toMatch(new RegExp(`${last}\\s+edited-2 high`))
    expect(roleReads()).toEqual([count])
  } finally { chats.dispose() }
})
