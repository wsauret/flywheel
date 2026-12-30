import { expect, test } from "bun:test"
import type { ChildSessionRow, FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import type { FrontendWorkflowView, LoadedWorkflowView, WorkflowAgentLive, WorkflowTreeNode } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { workflowViewCursor } from "../../../../src/protocol/modules/workflows.js"
import { runtimeQuery } from "../../../../tests/helpers/runtime-dispatch.js"
import { detailView, statusView, tailWindow, workflowDetail } from "../../../../tests/helpers/runtime-views.js"
import { navigationConnection } from "../../client/session/navigation/session-navigation-fixture.js"
import { textContent } from "../../test-support/render-ownership-host-fixture.js"
import { loadActivityFixture } from "./activity-fixture-loader.js"

const settle = () => new Promise<void>(resolve => { setTimeout(resolve, 5) })
type Attempt = LoadedWorkflowView["attempts"][number]
const attempt = (agent: string, number = 1, sessionId: string | null = `member-${agent}`): Attempt => ({
  id: `${agent}:${number}`, agentNodeId: agent, definitionId: "review", briefId: "review", name: agent,
  ...(sessionId === null ? { status: "pending" } : { status: "running", startedAt: 1, sessionId, conversationId: `conversation-${sessionId}` }),
})
/** A run with one list phase of the agents that `attempts` name and one phase that waits. */
function run(attempts: readonly Attempt[]): LoadedWorkflowView {
  const latest = new Map(attempts.map(entry => [entry.agentNodeId ?? "", entry]))
  const agents = [...latest].map(([id, { id: currentAttemptId, status }], index): WorkflowTreeNode => ({
    id, kind: "agent", definitionId: "review", label: "Review", parentId: "reviews", disposition: status === "failed" ? "failed" : status === "pending" ? "pending" : "running",
    attempts: attempts.filter(entry => entry.agentNodeId === id).length, currentAttemptId, item: { nodeId: `item-${id}`, key: id, label: id, ordinal: index + 1, text: id },
  }))
  return { attemptsStatus: "loaded", state: "running", name: "Review run", attempts, tree: { nodes: [
    { id: "reviews", kind: "phase", form: "list", phaseId: "reviews", label: "Reviews", parentId: null, disposition: "running", list: { id: "items", expanded: true } }, ...agents,
    { id: "report-phase", kind: "phase", form: "single", phaseId: "report", label: "Report", parentId: null, disposition: "pending" },
    { id: "report", kind: "agent", definitionId: "report", label: "Report", parentId: "report-phase", disposition: "pending", attempts: 0 },
  ] } }
}

/** The page over a runtime that answers at once, except the readings that `late` names, which wait for `answer`: an
 *  agent's row by its session, and its status, transcript window or roles by `status:`, `window:` or `roles:` before
 *  that, and a run's plan by `plan:` before the run. An interrupt holds the agents of the `paused` sessions. No runner holds the `unheld` sessions, so the runtime
 *  answers null for their status, admits Resume of the chat, and names no activity of them in the workflow's live value. Each session serves the model named after it, except
 *  those that `unserved` names. `narrow` draws the session header of a narrow pane too. `chat` states what the chat's row admits, and whether the chat works. */
async function mountPage(initial: FrontendWorkflowView, late: readonly string[] = [], options: { readonly paused?: readonly string[]; readonly unheld?: readonly string[]; readonly unserved?: readonly string[]; readonly narrow?: true; readonly chat?: { readonly admits: readonly ("chat.interrupt" | "chat.resume")[]; readonly works?: true } } = {}) {
  const { mountWorkflowPlaces } = await loadActivityFixture()
  const runtime = navigationConnection({ rows: ["chat"] })
  const listeners = new Set<(event: FrontendEvent) => void>()
  const waits = new Map(late.map(id => [id, Promise.withResolvers<void>()]))
  let current = initial
  let position = 0
  const paused = (id: string) => options.paused?.includes(id) === true
  const unheld = (id: string) => options.unheld?.includes(id) === true
  const chatAdmits = options.chat?.admits ?? (unheld("chat") ? ["chat.resume" as const] : undefined)
  const activity = (id: string) => id === "chat" ? options.chat?.works ? "generating" : "idle" : paused(id) ? "idle" : "generating"
  const live = (): WorkflowAgentLive[] => (current.attemptsStatus === "loaded" ? current.attempts : []).flatMap(({ id, sessionId }) => sessionId === undefined ? [] : [{
    attemptId: id, sessionId, duration: 0, revision: 0, ...(paused(sessionId) ? { interruptedAt: 1 } : {}), ...(unheld(sessionId) ? {} : { runtimeActivity: activity(sessionId) }),
  }])
  const answered = (kind: string, ids: readonly string[]) => Promise.all(ids.map(id => waits.get(`${kind}:${id}`)?.promise))
  const row = (id: string): ChildSessionRow => ({
    id, kind: "workflow-agent", title: id, shortTitle: id, lifecycleState: "active", activity: activity(id), inputMode: { kind: "message" }, admittedActions: ["session.send", paused(id) ? "chat.resume" : "chat.interrupt"],
    createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", parentSessionId: "chat", notices: [], executionCwd: "/project", totalsLoading: true,
    workflowMembership: { kind: "attempt", workflowId: "run", attemptId: id },
  })
  const page = mountWorkflowPlaces({ ...runtime.connection,
    subscribe(listener) { listeners.add(listener); const release = runtime.connection.subscribe(listener); return () => { listeners.delete(listener); release() } },
    query: runtimeQuery({
      workflowDetail: () => ({ snapshotPosition: 0, view: workflowDetail({ workflowId: "run", title: "Review run", workflowState: "running", admittedActions: ["workflow.interrupt"] }) }),
      workflowViewSnapshot: async ({ workflowId }) => {
        await answered("plan", [workflowId])
        return { snapshotPosition: position, view: current }
      },
      workflowLiveSnapshot: () => ({ snapshotPosition: 0, view: { agents: live() } }),
      statusSnapshot: async ({ sessionIds }) => {
        await answered("status", sessionIds)
        return { snapshotPosition: 0, views: sessionIds.map(sessionId => ({ sessionId, view: unheld(sessionId) ? null : statusView(activity(sessionId)) })) }
      },
      roleSnapshot: async ({ sessionIds }) => {
        await answered("roles", sessionIds)
        return { snapshotPosition: 0, views: sessionIds.map(sessionId => ({ sessionId, view: { assignments: {}, ...(options.unserved?.includes(sessionId) ? {} : { serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: `model-${sessionId}`, effort: "high" } } }) } })) }
      },
      outputWindow: async request => {
        await answered("window", [request.sessionId])
        return tailWindow([])
      },
      sessionDetailSnapshot: async request => {
        if (!request.sessionIds.some(id => id.startsWith("member-"))) {
          const answer = await runtime.connection.query(request)
          if (chatAdmits === undefined) return answer
          return { ...answer, views: answer.views.map(entry => entry.view?.kind === "chat" ? { ...entry, view: { ...entry.view, row: { ...entry.view.row, admittedActions: chatAdmits } } } : entry) }
        }
        await Promise.all(request.sessionIds.map(id => waits.get(id)?.promise))
        return { snapshotPosition: 0, views: request.sessionIds.map(sessionId => ({ sessionId, view: detailView(row(sessionId)) })) }
      },
    }, runtime.connection.query),
  })
  const pane = page.drawPane()
  const header = options.narrow ? page.drawNarrowHeader() : undefined
  const classed = (name: string) => pane.elements().filter(node => String(node.properties.class).split(" ").includes(name))
  const control = (label: string) => pane.elements().find(node => node.tag === "button" && (node.properties["aria-label"] === label || textContent(node) === label))
  const field = () => pane.elements().find(node => node.tag === "textarea")!
  await settle()
  await page.session.select("chat")
  return {
    ...page, pane, header, classed, control, field,
    offered: (label: "Interrupt" | "Resume") => { const button = control(label); return button === undefined ? "absent" : button.properties["aria-disabled"] === true ? "held" : "live" },
    line: () => classed("workflow-agent-line").map(textContent).join(""),
    text: () => textContent(pane.root),
    type(value: string) { const input = field().properties.onInput; if (typeof input === "function") input({ currentTarget: Object.assign(field(), { value, selectionStart: value.length }) }) },
    enter() { const key = field().properties.onKeyDown; if (typeof key === "function") key({ key: "Enter", shiftKey: false, preventDefault() {} }) },
    /** What reached the runtime for any agent, in order. */
    acted: () => runtime.dispatched.flatMap(command => command.type === "session.send" ? [`send ${command.sessionId}: ${typeof command.input === "string" ? command.input : command.input.text}`] : /interrupt|resume|stop/.test(command.type) ? [`${command.type}${"sessionId" in command ? ` ${command.sessionId}` : ""}`] : []),
    async answer(id: string) { waits.get(id)?.resolve(); await settle() },
    async fail(id: string) { waits.get(id)?.reject(new Error("disk broke")); waits.delete(id); await settle() },
    /** What a reread answers from now on. */
    answers(next: FrontendWorkflowView) { current = next },
    async publish(workflowView: FrontendWorkflowView) {
      current = workflowView
      position++
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: workflowViewCursor("run"), position, prevPosition: position - 1, payload: { kind: "workflow_view.updated", workflowView } } })
      await settle()
    },
    async open(agent?: string) { page.client.openUri(`flywheel://workflow/run${agent === undefined ? "" : `#agent=${agent}`}`); await settle() },
    end() { page.dispose(); pane.restore() },
  }
}
const LATE = "This agent is not ready yet. Your text stays here."
const FAILED: FrontendWorkflowView = { attemptsStatus: "failed", reason: "a stored fact cannot be decoded" }

test("while the next agent is late, its composer stays, nothing typed or pressed reaches any agent, and each draft stays with its own", async () => {
  const page = await mountPage(run([attempt("a"), attempt("b")]), ["member-b", "status:member-b"])
  try {
    await page.open("a")
    const [field, header] = [page.field(), page.classed("workflow-agent-chrome")[0]]
    expect(page.pane.composerHidden()).toBe(false)
    expect(page.offered("Interrupt")).toBe("live")
    page.type("words for a")
    page.client.move(1)
    await settle()
    expect(page.place().sessionId).toBe("member-b")
    expect([page.pane.composerHidden(), page.field() === field, page.classed("workflow-agent-chrome")[0] === header]).toEqual([false, true, true])
    expect([field.properties.disabled, field.properties.value, field.properties.placeholder]).toEqual([false, "", "Message b"])
    // The control of the last agent keeps its place and does nothing.
    expect(page.offered("Interrupt")).toBe("held")
    expect(page.control("Interrupt")?.properties.title).toBe(LATE)
    page.control("Interrupt")?.click()
    page.type("words for b")
    page.enter()
    page.control("Send message")?.click()
    await settle()
    expect(page.acted()).toEqual([])
    expect(field.properties.value).toBe("words for b")
    expect(page.pane.reports).toEqual([LATE, LATE])
    await page.answer("member-b")
    expect(page.offered("Interrupt")).toBe("held")
    await page.answer("status:member-b")
    expect(page.offered("Interrupt")).toBe("live")
    expect(field.properties.value).toBe("words for b")
    page.enter()
    await settle()
    expect(page.acted()).toEqual(["send member-b: words for b"])
    page.client.move(-1)
    await settle()
    expect(page.field().properties.value).toBe("words for a")
  } finally { page.end() }
})

test("a held Resume keeps its place until the next paused agent's status and transcript window have answered", async () => {
  const page = await mountPage(run([attempt("a"), attempt("b")]), ["member-b", "status:member-b", "window:member-b"], { paused: ["member-a", "member-b"] })
  try {
    await page.open("a")
    expect(page.offered("Resume")).toBe("live")
    page.client.move(1)
    await settle()
    expect(page.offered("Resume")).toBe("held")
    for (const reading of ["member-b", "status:member-b"]) {
      await page.answer(reading)
      expect([reading, page.offered("Resume")]).toEqual([reading, "held"])
      page.control("Resume")?.click()
    }
    expect(page.acted()).toEqual([])
    await page.answer("window:member-b")
    expect(page.offered("Resume")).toBe("live")
  } finally { page.end() }
})

test("Resume of an interrupted agent that no runner holds is live after a move and on a direct open", async () => {
  for (const from of ["a", undefined]) {
    const page = await mountPage(run([attempt("a"), attempt("b")]), ["member-b"], { paused: ["member-a", "member-b"], unheld: ["member-b"] })
    try {
      if (from !== undefined) {
        await page.open(from)
        page.client.move(1)
        await settle()
        expect(page.offered("Resume")).toBe("held")
      } else await page.open("b")
      expect(page.place().sessionId).toBe("member-b")
      await page.answer("member-b")
      expect([from, page.offered("Resume")]).toEqual([from, "live"])
      page.control("Resume")?.click()
      await settle()
      expect(page.acted()).toEqual(["chat.resume member-b"])
    } finally { page.end() }
  }
})

test("an interrupted chat that no runner holds shows its own Resume, not the control of the agent that the person left", async () => {
  const page = await mountPage(run([attempt("a")]), [], { unheld: ["chat"] })
  try {
    await page.open("a")
    expect(page.offered("Interrupt")).toBe("live")
    page.client.back()
    await settle()
    expect(page.place().sessionId).toBe("chat")
    expect([page.offered("Interrupt"), page.offered("Resume")]).toEqual(["absent", "live"])
  } finally { page.end() }
})

test("a chat whose row admits both Interrupt and Resume takes no control of the agent that the person left, before its status answers and after", async () => {
  const page = await mountPage(run([attempt("a")]), [], { unheld: ["chat"], chat: { admits: ["chat.interrupt", "chat.resume"] } })
  try {
    await page.open("a")
    expect(page.offered("Interrupt")).toBe("live")
    page.client.back()
    await settle()
    expect(page.place().sessionId).toBe("chat")
    expect([page.offered("Interrupt"), page.offered("Resume")]).toEqual(["absent", "live"])
  } finally { page.end() }
})

test.each(["the chat", "the run's card"])("an agent opened from %s over a working chat keeps Interrupt in place, reaching neither, until its row and then its status answer", async (from) => {
  const page = await mountPage(run([attempt("a")]), ["member-a", "status:member-a"], { chat: { admits: ["chat.interrupt"], works: true } })
  // The card under the agent's view has an Interrupt of its own, so the composer's is found by its class.
  const interrupt = () => page.classed("composer-stop").find(node => node.properties["aria-label"] === "Interrupt")
  try {
    expect(page.offered("Interrupt")).toBe("live")
    if (from === "the run's card") await page.open()
    await page.open("a")
    expect(page.place().sessionId).toBe("member-a")
    const button = interrupt()
    expect(button).toBeDefined()
    for (const reading of ["nothing", "member-a"]) {
      await page.answer(reading)
      expect([reading, interrupt() === button, button?.properties["aria-disabled"]]).toEqual([reading, true, true])
      button?.click()
      await settle()
      expect(page.acted()).toEqual([])
    }
    await page.answer("status:member-a")
    expect([interrupt() === button, button?.properties["aria-disabled"]]).toEqual([true, undefined])
    button?.click()
    await settle()
    expect(page.acted()).toEqual(["chat.interrupt member-a"])
  } finally { page.end() }
})

test("an agent whose row cannot be read drops the last agent's controls and keeps the draft", async () => {
  const page = await mountPage(run([attempt("a"), attempt("b")]), ["member-b"])
  try {
    await page.open("a")
    page.client.move(1)
    await settle()
    page.type("words for b")
    expect(page.offered("Interrupt")).toBe("held")
    await page.fail("member-b")
    expect(page.offered("Interrupt")).toBe("absent")
    page.enter()
    await settle()
    expect([page.pane.composerHidden(), page.field().properties.value, page.acted()]).toEqual([false, "words for b", []])
  } finally { page.end() }
})

test("the header names an agent with its own model only, and keeps it for a new attempt until that one answers", async () => {
  const failed = { ...attempt("a"), status: "failed" as const, completedAt: 2 }
  const page = await mountPage(run([attempt("a")]), ["roles:member-a", "roles:member-b", "roles:member-a2"], { unserved: ["member-a2"] })
  try {
    await page.open("a")
    expect(page.line()).toContain("a")
    expect(page.line()).not.toContain("model-")
    await page.answer("roles:member-a")
    expect(page.line()).toContain("model-member-a high")
    await page.publish(run([attempt("a"), attempt("b")]))
    page.client.move(1)
    await settle()
    expect(page.place().sessionId).toBe("member-b")
    expect(page.line()).not.toContain("model-")
    await page.answer("roles:member-b")
    expect(page.line()).toContain("model-member-b high")
    page.client.move(-1)
    await settle()
    expect(page.line()).toContain("model-member-a high")
    await page.publish(run([failed, attempt("a", 2, "member-a2"), attempt("b")]))
    expect(page.place().sessionId).toBe("member-a2")
    expect(page.line()).toContain("model-member-a high")
    // The new attempt answers that it names no serving model.
    await page.answer("roles:member-a2")
    expect(page.line()).not.toContain("model-")
  } finally { page.end() }
})

test("a new attempt that waits for its session keeps the agent's view, and the draft goes on with it", async () => {
  const page = await mountPage(run([attempt("a")]))
  try {
    await page.open("a")
    const [field, header] = [page.field(), page.classed("workflow-agent-chrome")[0]]
    const steady = () => [page.client.coversConversation(), page.pane.composerHidden(), page.field() === field, page.classed("workflow-agent-chrome")[0] === header]
    const failed = { ...attempt("a"), status: "failed" as const, completedAt: 2 }
    await page.publish(run([failed, attempt("a", 2, null)]))
    expect(page.place().sessionId).toBe("member-a")
    expect(steady()).toEqual([false, false, true, true])
    expect(page.control("Latest run")).toBeUndefined()
    page.type("go on")
    page.enter()
    page.control("Interrupt")?.click()
    await settle()
    expect(page.acted()).toEqual([])
    await page.publish(run([failed, attempt("a", 2, "member-a2")]))
    expect(page.place().sessionId).toBe("member-a2")
    expect(steady()).toEqual([false, false, true, true])
    expect(field.properties.value).toBe("go on")
    page.enter()
    await settle()
    expect(page.acted()).toEqual(["send member-a2: go on"])
  } finally { page.end() }
})

test("a plan that cannot be read again keeps the card and the agent's view, says why, and offers Retry", async () => {
  const plan = run([attempt("a"), attempt("b")])
  const page = await mountPage(plan)
  try {
    await page.open()
    const rows = page.classed("workflow-card-agent")
    expect(rows).toHaveLength(2)
    await page.publish(FAILED)
    expect(page.classed("workflow-card-agent")).toEqual(rows)
    expect(page.classed("sheet-notice").map(textContent)).toEqual(["Not updated: a stored fact cannot be decodedRetry"])
    page.answers(plan)
    page.control("Retry")?.click()
    await settle()
    expect(page.classed("workflow-card-agent")).toEqual(rows)
    expect(page.text()).not.toContain("Not updated")

    await page.open("a")
    const [field, header] = [page.field(), page.classed("workflow-agent-chrome")[0]]
    await page.publish(FAILED)
    expect([page.client.coversConversation(), page.pane.composerHidden(), page.field() === field, page.classed("workflow-agent-chrome")[0] === header]).toEqual([false, false, true, true])
    // The reason stands with the composer, where it covers no row of the transcript.
    expect(page.classed("composer-notice").map(textContent)).toEqual(["Not updated: a stored fact cannot be decodedRetry"])
    page.answers(plan)
    page.control("Retry")?.click()
    await settle()
    expect(page.text()).not.toContain("Not updated")
    await page.publish(FAILED)
    page.client.back()
    await settle()
    expect(page.classed("composer-notice")).toEqual([])
  } finally { page.end() }
})

test("Retry reads a failed plan without waiting for the background retry", async () => {
  const page = await mountPage(run([attempt("a")]), ["plan:run"])
  try {
    await page.open()
    await page.fail("plan:run")
    expect(page.text()).toContain("disk broke")
    page.control("Retry")?.click()
    await settle()
    expect(page.text()).not.toContain("disk broke")
    expect(page.text()).toContain("reviews")
  } finally { page.end() }
})

test("a plan whose first read fails says why on the card and in an agent's view, and Retry shows it", async () => {
  const page = await mountPage(FAILED)
  try {
    await page.open()
    const reason = "Could not read this workflow's plan: a stored fact cannot be decoded"
    expect(page.text()).toContain(reason)
    expect(page.text()).not.toContain("plan is unavailable")
    await page.open("a")
    expect(page.text()).toContain(reason)
    expect(page.classed("workflow-agent-back")).not.toEqual([])
    page.answers(run([attempt("a")]))
    page.control("Retry")?.click()
    await settle()
    expect(page.text()).not.toContain(reason)
    expect(page.place().sessionId).toBe("member-a")
  } finally { page.end() }
})

test("the way to an agent and back keeps the card's folds, selection, scroll, and rows", async () => {
  const page = await mountPage(run([attempt("a"), attempt("b")]))
  const selected = () => page.pane.elements().filter(node => node.properties["aria-selected"] === true)
  try {
    await page.open()
    const scroller = page.classed("workflow-card-screen-scroll")[0]!
    const screen = page.classed("workflow-card-screen")[0]!
    // The person folds the running phase and chooses the one after it.
    const phase = page.classed("workflow-card-phase")[0]!
    const fold = phase.properties.onClick
    if (typeof fold === "function") fold({ stopPropagation() {} })
    expect(phase.properties["aria-expanded"]).toBe(false)
    page.classed("workflow-card-phase")[1]!.focus()
    const [chosen] = selected()
    scroller.scrollTop = 120
    await page.open("a")
    expect(page.place().sessionId).toBe("member-a")
    expect(page.classed("workflow-card-screen")).toEqual([screen])
    expect(screen.properties.inert).toBe(true)
    // The run moves on under the agent's view.
    await page.publish(run([attempt("a"), attempt("b"), attempt("c")]))
    page.client.back()
    await settle()
    expect(page.classed("workflow-card-screen")).toEqual([screen])
    expect(screen.properties.inert).toBe(false)
    expect(page.classed("workflow-card-screen-scroll")).toEqual([scroller])
    expect(scroller.scrollTop).toBe(120)
    expect(phase.properties["aria-expanded"]).toBe(false)
    expect(page.classed("workflow-card-phase")[0]).toBe(phase)
    expect(selected()).toEqual([chosen!])
  } finally { page.end() }
})

test("an agent that has not started keeps the header and says so in place of its transcript", async () => {
  const page = await mountPage(run([attempt("a"), attempt("b", 1, null)]))
  try {
    await page.open("b")
    expect(page.classed("workflow-agent-chrome")).toHaveLength(1)
    expect(page.text()).toContain("This agent has not")
    expect(page.pane.composerHidden()).toBe(true)
  } finally { page.end() }
})

/** The page with the session header of a narrow pane, and what that header says. */
async function mountNarrowPage(...[initial, late, options]: Parameters<typeof mountPage>) {
  const page = await mountPage(initial, late, { ...options, narrow: true })
  const { header } = page
  if (header === undefined) throw new Error("The page has no narrow header")
  const words = (nodes: ReturnType<typeof header.rows>) => nodes.map(node => textContent(node).replaceAll("\u00a0", " "))
  return { ...page, header,
    says: () => ({ title: header.title()?.textContent, agent: words(header.facts())[3], mark: header.mark()?.properties["data-mark"], held: header.rows().some(node => node.properties["aria-disabled"] === true && !node.properties.class?.toString().includes("toolbar-more-edit")) }),
    async press(node: { click(): void } | undefined) { if (node === undefined) throw new Error("Missing control"); node.click(); await settle() },
  }
}

test("the narrow header keeps the last agent marked and lets a second move win while the next agent's row waits", async () => {
  const page = await mountNarrowPage(run([attempt("a"), attempt("b"), attempt("c")]), ["member-b"])
  const { header } = page
  try {
    await page.open("a")
    await page.press(header.more())
    const own = page.says()
    expect(own).toEqual({ title: "member-a", agent: "a", mark: "working", held: false })
    const nodes = [header.title(), header.mark(), ...header.backs(), ...header.rows(), ...header.facts()]
    const steady = () => { const now = [header.title(), header.mark(), ...header.backs(), ...header.rows(), ...header.facts()]; return now.length === nodes.length && now.every((node, index) => node === nodes[index]) }
    await page.press(header.row("Next agent"))
    expect(page.place().sessionId).toBe("member-b")
    expect(page.says()).toEqual({ ...own, title: "member-a, updating", held: true })
    expect(steady()).toBe(true)
    await page.press(header.row("Review run"))
    expect([page.place().sessionId, page.place().card]).toEqual(["member-b", false])
    await page.press(header.row("Next agent"))
    const last = { title: "member-c", agent: "c", mark: "working", held: false }
    expect(page.says()).toEqual(last)
    await page.answer("member-b")
    expect(page.says()).toEqual(last)
    expect(steady()).toBe(true)
  } finally { page.end() }
})

test("the narrow header drops the last agent when the next one's row cannot be read, and names the next one from the plan", async () => {
  const page = await mountNarrowPage(run([attempt("a"), attempt("b")]), ["member-b"])
  try {
    await page.open("a")
    await page.press(page.header.more())
    await page.press(page.header.row("Next agent"))
    expect(page.says().title).toBe("member-a, updating")
    const line = page.classed("workflow-agent-line")[0]
    if (!line) throw new Error("Missing agent line")
    expect(page.line()).toContain("model-member-a")
    expect(page.classed("reading-muted")).toContain(line)
    await page.fail("member-b")
    expect(page.classed("workflow-agent-line")[0]).toBe(line)
    expect(page.classed("reading-muted")).not.toContain(line)
    expect(page.line()).toContain("model-member-b")
    expect(page.says()).toEqual({ title: "reviews › b", agent: "b", mark: undefined, held: false })
    await page.press(page.header.row("Previous agent"))
    expect(page.says().title).toBe("member-a")
  } finally { page.end() }
})

test("the narrow header keeps the last agent, marked, while the plan of another run is read", async () => {
  const page = await mountNarrowPage(run([attempt("a"), attempt("b")]), ["plan:other"])
  try {
    await page.open("a")
    page.client.openUri("flywheel://workflow/other#agent=b")
    await settle()
    await page.press(page.header.more())
    expect(page.says()).toEqual({ title: "member-a, updating", agent: "a", mark: "working", held: true })
    await page.answer("plan:other")
    expect([page.place().sessionId, page.says().title]).toEqual(["member-b", "member-b"])
  } finally { page.end() }
})

test("the way back works while the narrow header still names the last agent", async () => {
  const page = await mountNarrowPage(run([attempt("a"), attempt("b")]), ["member-b"])
  try {
    await page.open("a")
    page.client.move(1)
    await settle()
    expect(page.says().title).toBe("member-a, updating")
    await page.press(page.header.backs()[0])
    expect(page.place().sessionId).toBe("chat")
    expect(page.says().title).not.toContain("member")
  } finally { page.end() }
})

test("the narrow header of a run whose plan cannot be read names no agent, and Retry names the agent", async () => {
  const page = await mountNarrowPage(FAILED)
  try {
    await page.open("a")
    await page.press(page.header.more())
    expect([page.says().title, page.header.backs().length, page.header.row("Next agent")]).toEqual(["Review run", 1, undefined])
    expect(page.text()).toContain("Could not read this workflow's plan")
    page.answers(run([attempt("a")]))
    page.control("Retry")?.click()
    await settle()
    expect(page.says()).toMatchObject({ title: "member-a", agent: "a" })
  } finally { page.end() }
})
