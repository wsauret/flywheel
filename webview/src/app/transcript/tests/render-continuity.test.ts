import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mountComposerSubmission } from "../../composer/composer-submission-loader-fixture.js"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"

import { workflowCard } from "../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { plainAgentTree } from "../../../../../tests/helpers/workflow-view.js"
import { fanoutView, REVIEW_KEYS, type AgentFixture, type FanoutFixture } from "../../../../../tests/unit/protocol/client/work/workflow/_workflow-card-fixtures.js"
import type { WorkflowReading } from "../../../modules/workflows/inspection.js"
import type { WorkflowSurface } from "../../../../../src/protocol/client/work/workflow/workflow-surface.js"
import { mountMarkdown, mountToolGroup } from "../render-ownership-loader-fixture.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createElement, createTextNode, MemoryElement, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { patchMarkdownChildren } from "../../controls/markdown-dom.js"
import type { FrontendQuestionBlock } from "../../../client/questions/question-answer.js"
import type { LocalChatSubmission } from "../../../../../src/protocol/client/chat/chat-submissions.js"
import type { ComposerCheckpoint } from "../../../client/input/input-reload-checkpoint.js"

test("a personal command stays outside folded work and patches its output, controls and time in place", () => {
  const launch: FrontendToolEntry = {
    kind: "tool", name: "bash", action: "shell_exec", id: "person-shell:mine", timestamp: 1000, status: "completed",
    background: true, personShell: { shell: "PowerShell" }, executionCwd: "C:\\project folder",
    presentation: { name: "You · PowerShell", detail: "echo <b>literal</b>" },
  }
  const before: FrontendOutputBlock[] = [
    { kind: "userMessage", id: "person", timestamp: 100, pending: false, injected: false, content: "Inspect" },
    { kind: "tool", id: "agent", timestamp: 500, status: "completed", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "ls" } },
  ]
  const reply: FrontendOutputBlock = { kind: "text", id: "reply", timestamp: 2000, content: "Done" }
  const mounted = mountToolGroup([...before, launch, reply])
  const processStatus = { activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], activeBackgroundCommands: [{ id: "process", toolUseId: launch.id, description: "Shell", startedAtMs: 1000 }] }
  const row = () => mounted.rows().find(item => item.id === `tool:${launch.id}`)?.node
  try {
    const initial = row()
    assert.ok(initial)
    assert.match(initial.textContent, /Status unknown/)
    const directory = nodes(initial).find(child => child.tag === "button" && child.textContent.includes("C:\\project folder"))
    assert.ok(directory)
    assert.equal(directory.properties["aria-expanded"], false)
    directory.click()
    mounted.publish({ activity: "idle", interruptible: false, processStatus, streamingToolText: { [launch.id]: { content: "alpha" } } })
    const node = row()
    assert.ok(node, "the command has its own row")
    assert.equal(node, initial)
    assert.match(node.textContent, /You · PowerShell/)
    assert.match(node.textContent, /Running/)
    assert.ok(node.textContent.includes("C:\\project folder"))
    assert.ok(node.textContent.includes("echo <b>literal</b>"))
    const output = nodes(node).find(child => child.tag === "pre")
    const time = nodes(node).find(child => child.tag === "time")
    const stop = nodes(node).find(child => child.tag === "button" && child.textContent === "Stop")
    assert.ok(time && stop && output)
    assert.equal(output.textContent, "alpha")
    stop.focus()
    const long = `${"b".repeat(100_000)}\n<latest>`
    mounted.publish({ blocks: structuredClone([...before, launch, reply]), streamingToolText: { [launch.id]: { content: long } } })
    assert.equal(row(), node)
    assert.ok(nodes(node).includes(stop))
    assert.equal(stop.ownerDocument.activeElement, stop)
    assert.ok(output.textContent.length < long.length)
    assert.match(output.textContent, /<latest>/)
    stop.click()
    assert.deepEqual(mounted.terminated(), [launch.id])
    mounted.toggleFold()
    assert.equal(row(), node)
    const more = nodes(node).find(child => child.tag === "button" && child.properties["aria-expanded"] === false)
    assert.ok(more)
    more.click()
    assert.equal(output.textContent, long)
    const result: FrontendToolEntry = { ...launch, personShell: { shell: "PowerShell", outcome: "completed" }, exitCode: 2, endedAt: 46_600, content: "last line", contentOmittedLines: 5 }
    mounted.publish({ blocks: [...before, result, reply], streamingToolText: {}, processStatus: { ...processStatus, activeBackgroundCommands: [] } })
    assert.equal(row(), node)
    assert.ok([output, more, time, directory].every(child => nodes(node).includes(child)))
    assert.equal(directory.properties["aria-expanded"], true)
    assert.ok(!nodes(node).includes(stop))
    assert.match(node.textContent, /Exit 2/)
    assert.match(time.textContent, /45s/)
    assert.equal(output.textContent, "last line")
    assert.deepEqual(mounted.hydrationRequests, [launch.id])
    mounted.publish({ bodies: { [launch.id]: { blockId: launch.id, content: long } } })
    assert.equal(output.textContent, long)
    assert.equal(more.properties["aria-expanded"], true)
    const reopened = mountToolGroup([{ ...result, content: undefined }])
    try {
      const shell = reopened.elements().find(child => child.properties.class === "block person-shell")
      assert.ok(shell)
      reopened.show(shell)
      assert.deepEqual(reopened.hydrationRequests, [], "visible history never requests omitted output without a tap")
      const all = nodes(shell).find(child => child.tag === "button" && child.textContent === "Show all output")
      assert.ok(all)
      all.click()
      assert.deepEqual(reopened.hydrationRequests, [launch.id], "only a deliberate expansion requests the whole output")
      reopened.publish({ bodies: { [launch.id]: { blockId: launch.id, content: "saved output" } } })
      assert.match(shell.textContent, /saved output/)
    } finally { reopened.dispose() }
  } finally { mounted.dispose() }
})

test("replacement transfers active, inactive, and new-chat drafts without renumbering prepared files", async () => {
  const original = mountComposerSubmission()
  let checkpoint: ComposerCheckpoint
  try {
    original.leaveSession()
    original.type("new chat")
    original.openChat("other")
    original.type("inactive")
    original.openChat("chat")
    original.type("active")
    await original.attach("first.txt")
    await original.attach("second.txt")
    original.remove("first.txt")
    checkpoint = original.capture()
  } finally { original.dispose() }
  const successor = mountComposerSubmission()
  try {
    successor.adopt(checkpoint)
    assert.equal(successor.text(), "active")
    assert.equal(successor.attachmentCount(), 1)
    assert.equal(successor.sent.length, 0)
    successor.send()
    assert.equal(successor.sent[0]?.attachments?.[0]?.marker, "[File #2 second.txt]")
    assert.equal(successor.sent[0]?.attachments?.[0]?.data, btoa("contents"))
    assert.equal(successor.sent[0]?.attachments?.[0]?.mediaType, "text/plain")
    assert.equal(successor.sent[0]?.attachments?.[0]?.name, "second.txt")
    successor.openChat("other")
    assert.equal(successor.text(), "inactive")
    successor.leaveSession()
    assert.equal(successor.text(), "new chat")
  } finally { successor.dispose() }
})

test("the question dock keeps its nodes and local choices through recovery until new attention arrives", async () => {
  const block: FrontendQuestionBlock = {
    kind: "question", toolUseId: "ask", timestamp: 1,
    questions: [{ question: "Which file?", header: "File", multiSelect: true, choices: [{ kind: "option", choiceId: "file", label: "a.ts", requiresText: true }, { kind: "freeform", label: "Other" }] }],
  }
  const mounted = mountComposerSubmission({ question: block, attentionAtMount: true })
  const dock = () => mounted.elements().find((node) => node.properties.class === "command-panel question-panel")
  const row = () => mounted.elements().find((node) => node.properties.class === "question-choice-row")
  const marks = () => mounted.elements().filter((node) => node.properties.class === "question-mark")
  const answer = () => mounted.elements().find((node) => node.properties["aria-label"] === "Answer")
  const skip = () => mounted.elements().find((node) => node.tag === "button" && textContent(node) === "Skip")
  try {
    await mounted.settle()
    const originalDock = dock()
    const originalRow = row()
    assert.ok(originalDock)
    assert.ok(originalRow)
    const originalMarks = marks()
    assert.equal(originalMarks.length, 2)
    mounted.clickQuestion("a.ts")
    const field = mounted.elements().find((node) => node.properties["aria-label"] === "a.ts: Which file?")
    assert.ok(field)
    mounted.typeQuestion("a.ts: Which file?", "keep this draft")
    await mounted.settle()
    const heldSkip = skip()
    assert.ok(heldSkip)
    heldSkip.focus()
    mounted.unmerged()
    assert.equal(skip(), heldSkip)
    assert.equal(heldSkip.properties.focused, true)
    assert.notEqual(heldSkip.properties.disabled, true, "holding a focused button must not natively disable it")
    assert.equal(heldSkip.properties["aria-disabled"], "true")
    mounted.merged()
    assert.equal(heldSkip.properties.focused, true)
    mounted.clickQuestion("Minimize question")
    assert.equal(originalDock.properties["data-collapsed"], "true")
    mounted.unmerged()
    assert.equal(dock(), originalDock, "recovery must not remove the question dock")
    assert.equal(row(), originalRow, "minimizing must keep the choice row mounted")
    assert.equal(answer()?.properties.disabled, false)
    assert.equal(answer()?.properties["aria-disabled"], "true")
    assert.notEqual(skip()?.properties.disabled, true)
    assert.equal(skip()?.properties["aria-disabled"], "true")
    mounted.merged()
    mounted.publishQuestionBlock(structuredClone(block))
    assert.equal(dock(), originalDock)
    assert.equal(row(), originalRow, "an equal publication must patch the choice row")
    assert.ok(originalMarks.every((mark, index) => mark === marks()[index]), "recovery must keep the mark of each choice")
    assert.equal(originalDock.properties["data-collapsed"], "true")
    assert.equal(originalRow.properties["aria-checked"], true)
    assert.equal(mounted.elements().find((node) => node.properties["aria-label"] === "a.ts: Which file?"), field, "a re-read must keep the draft's input node")
    assert.equal(field.properties.value, "keep this draft")
    assert.equal(answer()?.properties.disabled, false)
    assert.equal(skip()?.properties["aria-disabled"], undefined)
    mounted.type("/")
    assert.equal(dock(), originalDock, "a slash panel must hide, not dispose, the dock")
    assert.deepEqual(originalDock.properties.style, { display: "none" })
    mounted.type("")
    assert.deepEqual(originalDock.properties.style, { display: undefined })
    mounted.openChat("other")
    mounted.publishQuestionBlock(undefined)
    mounted.openChat("chat")
    mounted.publishQuestionBlock(structuredClone(block))
    assert.equal(dock()?.properties["data-collapsed"], "true", "returning to a session must restore its local choices")
    assert.equal(row()?.properties["aria-checked"], true)
    assert.equal(mounted.elements().find((node) => node.properties["aria-label"] === "a.ts: Which file?")?.properties.value, "keep this draft")
    mounted.attend()
    await mounted.settle()
    assert.equal(dock()?.properties["data-collapsed"], "false", "only a new attention request expands the dock")
    mounted.clickQuestion("Minimize question")
    mounted.unmerged()
    mounted.publishQuestionBlock({ ...block, cancelled: true })
    assert.ok(dock(), "untrusted settlement must not remove the dock")
    mounted.merged()
    assert.equal(dock(), undefined, "current settlement removes the dock")
    mounted.unmerged()
    mounted.publishQuestionBlock(structuredClone(block))
    assert.equal(dock()?.properties["data-collapsed"], "false", "a stale re-read after settlement must not recover retired disclosure")
    assert.equal(row()?.properties["aria-checked"], false, "settlement retires the picks even if an old window reappears")
    assert.equal(mounted.elements().some((node) => node.properties["aria-label"] === "a.ts: Which file?"), false, "settlement retires the draft")
  } finally { mounted.dispose() }
})

test("replacement adopts question text, picks, Other, and minimization without submitting or reviving a settled question", async () => {
  const block: FrontendQuestionBlock = {
    kind: "question", toolUseId: "ask", timestamp: 1,
    questions: [
      { question: "Named?", multiSelect: true, choices: [{ kind: "option", choiceId: "named", label: "Named", requiresText: true }] },
      { question: "Free?", multiSelect: false, choices: [{ kind: "freeform", label: "Other" }] },
    ],
  }
  const original = mountComposerSubmission({ question: block })
  let saved: ComposerCheckpoint
  try {
    original.clickQuestion("Named")
    original.typeQuestion("Named: Named?", "named words")
    original.typeQuestion("Your own answer: Free?", "free words")
    original.clickQuestion("Minimize question")
    saved = original.capture()
  } finally { original.dispose() }
  const successor = mountComposerSubmission({ question: block })
  try {
    successor.adopt(saved)
    await successor.settle()
    assert.equal(successor.elements().find((node) => node.properties.class === "command-panel question-panel")?.properties["data-collapsed"], "true")
    assert.equal(successor.elements().find((node) => node.properties["aria-label"] === "Named: Named?")?.properties.value, "named words")
    assert.equal(successor.elements().find((node) => node.tag === "textarea" && node.properties["aria-label"] === "Your own answer: Free?")?.properties.value, "free words")
    assert.equal(successor.elements().filter((node) => node.properties["aria-checked"] === true).length, 1)
    assert.equal(successor.elements().filter((node) => node.properties.class === "question-progress").map(textContent).join(""), "2 of 2 answered")
    assert.equal(successor.questionAnswers.length, 0)
    assert.equal(successor.questionSkips.length, 0)
    successor.publishQuestionBlock({ ...block, cancelled: true })
    assert.equal(successor.question(), false)
    assert.deepEqual(successor.capture().questions, {})
  } finally { successor.dispose() }
})

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("../../../modules/workflows/activity-fixture.tsx", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "module-activity-memory-host", setup(builder) {
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find(candidate => candidate.kind === "entry-point")
if (!output) throw new Error("Activity fixture build produced no JavaScript")
const { mountWorkflowActivity }: typeof import("../../../modules/workflows/activity-fixture.js") = await importBuiltModule(output)

test("a queued workflow phase retains its row and cells when its agent starts", () => {
  const card = (started: boolean) => workflowCard(workflowOutline(fanoutView({
    scout: started ? { disposition: "running", startedAt: 1 } : { disposition: "pending" },
    gates: [started ? { disposition: "running", startedAt: 1 } : { disposition: "pending" }, { disposition: "pending" }],
    report: { disposition: "pending" },
  })), { settled: false, choices: { phases: new Map([["gates", "expanded"]]), all: new Set() } })
  const block = {
    kind: "agentGroup" as const, id: "workflow", toolUseId: "workflow", containerKind: "workflow" as const,
    status: "active" as const, label: "Probe", description: "Probe", children: [], totalToolCount: 1,
    timestamp: 1000, linkUri: "flywheel://workflow/workflow", card: card(false),
  }
  const mounted = mountWorkflowActivity(block)
  try {
    const row = mounted.elements().find(node => String(node.properties.class).includes("workflow-card-phase"))
    assert.ok(row)
    const agent = mounted.elements().find(node => String(node.properties.class).includes("workflow-card-agent state-queued"))
    assert.ok(agent)
    const agentCells = [...agent.children]
    // An agent that has not started opens the run's model settings at its
    // record, and starts to open its own view once it starts (PI-INTERACTION-170).
    assert.equal(agent.tag, "button")
    assert.equal(agent.properties["aria-disabled"], undefined)
    assert.equal(agent.properties.tabindex, 0)
    const queuedClick = agent.properties.onClick
    assert.equal(typeof queuedClick, "function")
    if (typeof queuedClick === "function") queuedClick({ stopPropagation() {} })
    // The fixture's run publishes no view, so its records are unknown and
    // the settings open at no row.
    assert.deepEqual(mounted.configured(), ["workflow"])
    agent.focus()
    const cells = [...row.children]
    assert.match(String(row.properties.class), /state-queued/)
    assert.equal(row.properties["aria-disabled"], undefined)
    assert.equal(row.properties.tabindex, 0)
    const click = () => {
      const handler = row.properties.onClick
      assert.equal(typeof handler, "function")
      if (typeof handler === "function") handler({ stopPropagation() {} })
    }
    click()
    assert.deepEqual(mounted.configured(), ["workflow", "workflow"])
    assert.deepEqual(mounted.selectedSessions(), [])
    mounted.setBlock({ ...block, card: card(true) })
    assert.ok(mounted.elements().includes(row), "starting the agent must not replace its phase row")
    assert.ok(mounted.elements().includes(agent), "starting the agent must not replace its own row")
    assert.ok(agentCells.every(cell => agent.children.includes(cell)), "the agent cells remain resident")
    assert.equal(agent.properties.focused, true)
    assert.equal(agent.properties["aria-disabled"], undefined)
    assert.equal(agent.properties.tabindex, 0)
    assert.ok(cells.every(cell => row.children.includes(cell)), "the phase cells remain resident")
    assert.match(String(row.properties.class), /state-running/)
    assert.equal(row.properties["aria-disabled"], undefined)
    assert.equal(row.properties.tabindex, 0)
    click()
    assert.deepEqual(mounted.openedWorkflows(), ["workflow"])
    assert.deepEqual(mounted.selectedSessions(), [], "a workflow card never selects an aggregate as a session")
  } finally { mounted.dispose() }
})

test("Markdown retains its parsed nodes across equal publications and live text growth", () => {
  const mounted = mountMarkdown("First paragraph")
  try {
    const first = mounted.children()[0]
    assert.ok(first)
    mounted.publish("First paragraph")
    assert.equal(mounted.children()[0], first)
    mounted.publish("First paragraph grows")
    assert.equal(mounted.children()[0], first)
    assert.match(mounted.text(), /First paragraph grows/)
    mounted.publish("First paragraph grows\n\nNext paragraph")
    assert.equal(mounted.children()[0], first, "settling the live paragraph keeps its node")
    const second = mounted.children()[1]
    assert.ok(second)
    mounted.publish("First paragraph grows\n\nNext paragraph grows")
    assert.equal(mounted.children()[0], first)
    assert.equal(mounted.children()[1], second)
    assert.match(mounted.text(), /Next paragraph grows/)
    mounted.publish("Revised paragraph")
    assert.equal(mounted.children()[0], first, "a source revision patches existing content")
    assert.equal(mounted.children().length, 1)
    assert.match(mounted.text(), /Revised paragraph/)
  } finally { mounted.dispose() }
})

test("growing tool and person shell output keeps its text node and edits only what is new", async () => {
  const tool: FrontendToolEntry = { kind: "tool", id: "tool", timestamp: 1, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "build" }, status: "streaming", content: "alpha" }
  const shell: FrontendToolEntry = { ...tool, id: "shell", personShell: { shell: "Bash" } }
  const mounted = mountToolGroup([tool, shell])
  try {
    const click = (label: string) => {
      const control = mounted.elements().find(node => node.properties["aria-expanded"] === false && String(node.textContent).includes(label))
      const press = control?.properties.onClick
      if (typeof press === "function") press({ currentTarget: control, target: control, stopPropagation() {} })
    }
    const publish = (content: string) => mounted.publish({ streamingToolText: { tool: { content }, shell: { content } } })
    publish("alpha")
    click("Bash")
    const outputs = () => mounted.elements().filter(node => node.tag === "pre" && /person-shell-output|^code$/.test(String(node.properties.class)))
    const texts = outputs().map(node => node.children[0])
    assert.equal(texts.length, 2)
    assert.ok(texts.every(node => node !== undefined))
    publish("alpha beta")
    assert.deepEqual(outputs().map(node => node.children[0]), texts)
    for (const text of texts) {
      assert.match(String(text?.nodeValue), /alpha beta/)
      const edits = text?.properties.edits
      assert.ok(Array.isArray(edits))
      assert.deepEqual(edits.at(-1), [String(text?.nodeValue).indexOf(" beta"), 0, " beta"])
    }
  } finally { mounted.dispose() }
})

test("Markdown retains nested elements and text while patching hand-built DOM trees", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Element")
  Object.defineProperty(globalThis, "Element", { configurable: true, value: MemoryElement })
  const tree = (text: string, code: string, inlineTag = "strong") => {
    const paragraph = createElement("p")
    const inline = createElement(inlineTag)
    inline.setAttribute("class", text === "first" ? "old" : "new")
    if (text === "first") inline.setAttribute("title", "obsolete")
    inline.append(createTextNode(text))
    paragraph.append(inline)
    const pre = createElement("pre")
    const codeElement = createElement("code")
    codeElement.append(createTextNode(code))
    pre.append(codeElement)
    const last = createElement("p")
    last.append(createTextNode("last paragraph"))
    return [paragraph, pre, last]
  }
  const root = createElement("div")
  const publish = (replacement: ReturnType<typeof tree>) => {
    patchMarkdownChildren(root, replacement)
  }
  try {
    publish(tree("first", "const a = 1"))
    const retained = nodes(root)
    const paragraph = root.children[0]!
    const inline = paragraph.children[0]!
    const text = inline.children[0]!
    const pre = root.children[1]!
    const code = pre.children[0]!
    const codeText = code.children[0]!
    publish(tree("first grows", "const a = 1"))
    assert.ok(nodes(root).every((node, index) => node === retained[index]), "growth retains every existing node")
    assert.equal(textContent(text), "first grows")
    assert.deepEqual(text.properties.edits, [[5, 0, " grows"]], "a selection in the words that stay keeps its place")
    assert.equal(inline.getAttribute("class"), "new")
    assert.equal(inline.hasAttribute("title"), false)
    publish(tree("first grows", "const a = 2"))
    assert.equal(root.children[1], pre)
    assert.equal(pre.children[0], code)
    assert.equal(code.children[0], codeText)
    assert.equal(textContent(codeText), "const a = 2")
    assert.deepEqual(codeText.properties.edits, [[10, 1, "2"]])
    const settled = nodes(root)
    publish(tree("first grows", "const a = 2"))
    assert.ok(nodes(root).every((node, index) => node === settled[index]), "equal multi-paragraph publications preserve every node")
    publish(tree("first grows", "const a = 2", "em"))
    assert.equal(root.children[0], paragraph)
    assert.notEqual(paragraph.children[0], inline)
    assert.equal(paragraph.children[0]?.tag, "em")
    assert.equal(root.children[1], pre)
    assert.equal(root.children[2], retained.at(-2))
  } finally {
    if (original) Object.defineProperty(globalThis, "Element", original)
    else Reflect.deleteProperty(globalThis, "Element")
  }
})

test("workflow summary publications keep their live subscription and label nodes", () => {
  const attempts = [{ id: "draft", definitionId: "draft", briefId: "draft", name: "Draft", status: "running" as const, startedAt: 1000, sessionId: "member" }]
  const view = { name: "Probe", attempts, attemptsStatus: "loaded" as const, state: "running" as const, tree: plainAgentTree(attempts) }
  const block = {
    kind: "agentGroup" as const, id: "workflow", toolUseId: "workflow", containerKind: "workflow" as const,
    status: "active" as const, label: "Probe", description: "Probe", children: [], totalToolCount: 1,
    timestamp: 1000, linkUri: "flywheel://workflow/workflow", card: workflowCard(workflowOutline(view), { settled: false }),
  }
  let subscriptions = 0
  let releases = 0
  const updates: WorkflowSurface[] = []
  const mounted = mountWorkflowActivity(block, {
    subscribe(_id, listener) {
      subscriptions += 1
      const totals = { totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalInputTokens: 0, totalOutputTokens: 0 }
      listener({ detail: {
        workflowId: "workflow", title: "Probe", workflowDefinitionId: "probe", createdAt: "", lastUpdated: "", executionCwd: "/scratch",
        roleAssignments: { defaults: {}, overrides: {} }, launchedFrom: { parentSessionId: "chat", conversationId: "conversation", toolUseId: "call" },
        auth: null, readability: "readable", admittedActions: ["workflow.interrupt", "workflow.resume"],
        totals, policyUsage: totals, attribution: "available", durationMs: 0, streamingStartedAt: null, activeIntervals: [], totalsLoading: false,
      }, plan: currentHeld(view), live: [{ attemptId: "draft", sessionId: "member", operations: 1, duration: 0, revision: 1, activity: { name: "Read", detail: "current.ts" } }] })
      return Object.assign(() => { releases += 1 }, { update(surface: WorkflowSurface) { updates.push(surface) } })
    },
  })
  try {
    assert.match(mounted.text(), /current\.ts/)
    const labels = mounted.elements().filter(node => String(node.properties.class).includes("workflow-card-bar-part") || String(node.properties.class).includes("tone-"))
    assert.ok(labels.length > 0)
    const card = mounted.elements().find(node => String(node.properties.class).split(" ").includes("workflow-card"))
    const bar = mounted.elements().find(node => node.properties.class === "workflow-card-bar")
    assert.ok(card)
    assert.ok(bar)
    for (let i = 1; i <= 3; i++) {
      mounted.setBlock({ ...block, totalTokens: i })
      assert.match(mounted.text(), /current\.ts/)
      assert.equal(subscriptions, 1)
      assert.equal(releases, 0)
      assert.ok(labels.every(node => mounted.elements().includes(node)), "existing labels update in place")
    }
    mounted.setBlock({ ...block, status: "paused", pausedBy: "person" })
    assert.equal(subscriptions, 1)
    assert.equal(releases, 0)
    assert.deepEqual(updates, [{ kind: "card", status: "paused", hasChoices: false, agentModels: true }])
    assert.ok(mounted.elements().some(node => node.properties["aria-label"] === "Resume"), "a parked card retains its admitted Resume")
    assert.ok(labels.every(node => mounted.elements().includes(node)), "changing read demand must keep the card's existing labels")
    mounted.setBlock({ ...block, status: "completed" })
    assert.equal(subscriptions, 1)
    assert.equal(releases, 0, "settlement updates the resident reading without disposing it")
    assert.deepEqual(updates.at(-1), { kind: "card", status: "completed", hasChoices: false, agentModels: false })
    assert.ok(mounted.elements().includes(card), "settlement must keep the card mounted")
    assert.ok(mounted.elements().includes(bar), "settlement must not redraw the card from the start")
    assert.equal(mounted.elements().some(node => node.properties["aria-label"] === "Resume" || node.properties["aria-label"] === "Interrupt"), false, "settlement must not offer retained controls")
  } finally { mounted.dispose() }
})

test("a live workflow card keeps its plan bar, phase rows, and cells while the run moves", () => {
  const pending: AgentFixture = { disposition: "pending" }
  const running = (startedAt: number): AgentFixture => ({ disposition: "running", startedAt })
  const done = (startedAt: number, completedAt: number): AgentFixture => ({ disposition: "completed", startedAt, completedAt })
  const waiting = { gates: [pending, pending] as const, report: pending }
  const lanesDone = [[done(184, 230), done(230, 250)], [done(184, 240), done(240, 260)], [done(184, 300), done(300, 496)]] as const
  const run = {
    launched: { scout: pending, ...waiting },
    scout: { scout: running(0), ...waiting, currentAgentNodeId: "scout" },
    lanes: { scout: done(0, 184), lanes: [[running(191), pending], [done(184, 270), running(290)], [done(184, 271), running(291)]] as const, ...waiting },
    reviews: { scout: done(0, 184), lanes: lanesDone, reviews: REVIEW_KEYS.map((_, index) => index < 3 ? done(500, 570) : running(507)), ...waiting },
    reviewsFailing: {
      scout: done(0, 184), lanes: lanesDone, ...waiting,
      reviews: REVIEW_KEYS.map((key, index) => key === "db.ts" ? { disposition: "failed" as const, startedAt: 500, completedAt: 540, reason: "Type check failed" } : index < 2 ? done(500, 560) : running(507)),
    },
  } satisfies { readonly [point: string]: FanoutFixture }
  const block = {
    kind: "agentGroup" as const, id: "workflow", toolUseId: "workflow", containerKind: "workflow" as const,
    status: "active" as const, label: "Probe", description: "Probe", children: [], totalToolCount: 1,
    timestamp: 1000, linkUri: "flywheel://workflow/workflow", card: workflowCard(workflowOutline(fanoutView(run.launched)), { settled: false }),
  }
  let publish: ((reading: WorkflowReading) => void) | undefined
  const mounted = mountWorkflowActivity(block, {
    subscribe(_id, listener) { publish = listener; listener({ detail: undefined, plan: currentHeld(fanoutView(run.launched)), live: [] }); return Object.assign(() => {}, { update() {} }) },
  })
  const withClass = (name: string) => mounted.elements().filter(node => String(node.properties.class).split(" ").includes(name))
  const scoutCall = (operations: number, name: string, detail: string) => ({ detail: undefined, plan: currentHeld(fanoutView(run.scout)), live: [{ attemptId: "scout-1", sessionId: "scout-session", operations, duration: 0, revision: operations, activity: { name, detail } }] })
  try {
    const [bar] = withClass("workflow-card-bar")
    assert.ok(bar)
    const rows = withClass("workflow-card-phase")
    assert.equal(rows.length, 6)
    const [next] = withClass("workflow-card-next")
    assert.ok(next)
    assert.equal(textContent(next), "○Next: scout, probe, check, review, gates, report")
    const cells = rows.map(row => [...row.children])
    const steady = (step: string) => {
      assert.deepEqual(withClass("workflow-card-bar"), [bar], `${step}: the plan bar stays one mounted line`)
      assert.ok(rows.every((row, index) => withClass("workflow-card-phase")[index] === row), `${step}: every phase row keeps its node`)
      assert.ok(rows.every((row, index) => cells[index]!.every((cell, at) => row.children[at] === cell)), `${step}: every phase cell keeps its node`)
    }
    publish?.({ detail: undefined, plan: currentHeld(fanoutView(run.scout)), live: [] })
    steady("the first agent starts")
    assert.equal(withClass("workflow-card-next")[0], next)
    assert.equal(textContent(next), "○Next: probe, check, review, gates, report")
    publish?.(scoutCall(1, "Read", "a.ts"))
    steady("its first call appears")
    const [tool] = withClass("workflow-card-tool")
    assert.ok(tool)
    publish?.(scoutCall(2, "Bash", "ls"))
    steady("its next call replaces the first")
    assert.deepEqual(withClass("workflow-card-tool"), [tool], "a newer call rewrites the call's text in place")
    assert.match(mounted.text(), /Bash ls/)
    publish?.({ detail: undefined, plan: currentHeld(fanoutView(run.lanes)), live: [] })
    steady("a list reads its items and its agents run")
    const agents = withClass("workflow-card-agent")
    assert.ok(agents.length > 0)
    publish?.({ detail: undefined, plan: currentHeld(fanoutView(run.reviews)), live: [] })
    steady("the next list runs")
    assert.equal(textContent(next), "○Next: gates, report")
    const result = withClass("workflow-card-detail").find(node => textContent(node) === "3 results")
    assert.ok(result)
    assert.ok(withClass("wide-only").includes(result), "the phone does not repeat the completed count")
    publish?.({ detail: undefined, plan: currentHeld(fanoutView(run.reviewsFailing)), live: [] })
    steady("an agent fails")
    publish?.({ detail: undefined, plan: currentHeld(fanoutView({ ...run.scout, lanes: [], report: { disposition: "skipped" } })), live: [] })
    assert.equal(textContent(next), "○Next: review, gates", "empty lists and skipped phases have their own result")
    const long = fanoutView(run.scout)
    const later = ["build", "publish", "verify", "cleanup"].map((id) => ({
      id, kind: "phase" as const, form: "single" as const, phaseId: id, label: id, parentId: null, disposition: id === "cleanup" ? "conditional" as const : "pending" as const,
    }))
    publish?.({ detail: undefined, plan: currentHeld({ ...long, tree: { nodes: [...long.tree.nodes, ...later] } }), live: [] })
    assert.equal(textContent(next), "○Next: probe, check, review, gates, report, build, publish, verify, cleanup")
  } finally { mounted.dispose() }
})

test("a sent message keeps its row, pictures, open viewer and shown text when the runtime's own row replaces it", () => {
  const image = { mediaType: "image/png", data: "sent" }
  const entry: LocalChatSubmission = { id: "sent-1", input: { text: "Look at this", attachments: [{ ...image, marker: "[Image #1]", name: "shot.png" }] }, timestamp: 1, delivery: { kind: "sending" } }
  const row: Extract<FrontendOutputBlock, { kind: "userMessage" }> = { kind: "userMessage", id: "queued-1", content: "Look at this", timestamp: 1, pending: true, injected: false, submissionIds: ["sent-1"], imageCount: 1 }
  const mounted = mountToolGroup([])
  const all = (match: (node: ReturnType<typeof mounted.elements>[number]) => boolean) => mounted.elements().filter(match)
  const pictures = () => all(node => node.tag === "img" && String(node.properties.src).endsWith("base64,sent"))
  try {
    mounted.publish({ localSubmissions: [entry] })
    const message = all(node => node.properties.class === "block user")[0]
    const words = all(node => node.properties.class === "user-text")[0]
    const preview = all(node => node.properties["aria-label"] === "View Image #1")[0]
    assert.ok(message && words && preview)
    words.scrollHeight = 400
    mounted.resize()
    const more = all(node => node.tag === "button" && node.textContent === "Show more")[0]
    assert.ok(more)
    more.click()
    preview.click()
    const held = [message, words, preview, more, ...pictures(), ...all(node => node.tag === "dialog")]
    assert.equal(held.length, 7, "the preview, the viewer and its picture show")
    const steps: Parameters<typeof mounted.publish>[0][] = [
      { blocks: [row], localSubmissions: [] },
      { blocks: [{ ...row }], bodies: { "queued-1": { blockId: "userMessage:queued-1", images: [image] } } },
      { blocks: [{ ...row, id: "settled-1", pending: false }], bodies: {} },
    ]
    for (const step of steps) {
      mounted.publish(step)
      assert.ok(held.every(node => mounted.elements().includes(node)))
      assert.equal(more.textContent, "Show less")
      assert.equal(all(node => node.properties.class === "block user").length, 1)
    }
    assert.deepEqual(mounted.rows().map(({ id }) => id), ["userMessage:settled-1"])
    assert.doesNotMatch(mounted.text(), /Queued/)
    assert.deepEqual(mounted.hydrationRequests, [], "the client already holds what it sent")
  } finally { mounted.dispose() }
})

test("a message that this client did not send reserves the place of its pictures", () => {
  const mounted = mountToolGroup([{ kind: "userMessage", id: "other", content: "Two", timestamp: 1, pending: false, injected: false, submissionIds: ["elsewhere"], imageCount: 2 }])
  try {
    const boxes = () => mounted.elements().filter(node => node.properties.class === "image-box")
    const before = boxes()
    assert.equal(before.length, 2)
    assert.deepEqual(mounted.hydrationRequests, ["other"])
    mounted.publish({ bodies: { other: { blockId: "userMessage:other", images: [{ mediaType: "image/png", data: "one" }, { mediaType: "image/png", data: "two" }] } } })
    assert.deepEqual(boxes(), before)
    assert.deepEqual(mounted.elements().filter(node => node.tag === "img").map(node => node.properties.src), ["data:image/png;base64,one", "data:image/png;base64,two"])
  } finally { mounted.dispose() }
})
