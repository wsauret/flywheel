import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"
import type { LoadedWorkflowView } from "../../../../../src/protocol/session/workflow-view-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { workflowDetail } from "../../../../../tests/helpers/runtime-views.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("card-screen-fixture.tsx", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "workflow-card-memory-host", setup(builder) {
    builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((candidate) => candidate.kind === "entry-point")
if (!output) throw new Error("Card fixture build produced no JavaScript")
const fixture: typeof import("./card-screen-fixture.js") = await importBuiltModule(output)

test("workflow Models confirms a run-only reset, reports a refusal and refreshes the same rows on retry", async () => {
  const slot = { kind: "role", roleId: "brief:build" } as const
  const inherited = { kind: "role", roleId: "brief:review" } as const
  const checks = { kind: "role", roleId: "brief:checks" } as const
  const configured = { kind: "absent" } as const
  const writes: unknown[] = []
  let explicit = true
  let reviewExplicit = false
  const mounted = fixture.mountRunModels({
    queries: {
      "workflow.modelRecords": () => ({ records: [
        { section: "prepare", phaseId: "prepare", definitionId: "build", roleId: slot.roleId },
        { section: "prepare", phaseId: "prepare", definitionId: "review", roleId: inherited.roleId },
        { section: "prepare", phaseId: "checks", definitionId: "checks", roleId: checks.roleId },
      ] }),
      modelAssignments: () => [
        { slot, label: "build", model: "test", effort: "low", modelSource: explicit ? "explicit" : "default", matchesInheritedPair: false, configured },
        { slot: inherited, label: "review", model: "test", effort: "high", modelSource: reviewExplicit ? "explicit" : "default", matchesInheritedPair: !reviewExplicit, configured },
        { slot: checks, label: "checks", model: "test", effort: "low", modelSource: "default", matchesInheritedPair: true, configured },
      ],
    },
    mutations: { "model.reset_assignments": request => {
      writes.push(request)
      if (writes.length === 1) throw new Error("Run unavailable")
      explicit = false
      reviewExplicit = false
      return { rows: [] }
    } },
  })
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  try {
    await settle()
    const headings = mounted.headings()
    assert.deepEqual(headings.map(textContent), ["prepare"])
    assert.equal(mounted.button("checks")?.parent?.properties["data-section"], "prepare")
    const row = mounted.button("build")
    assert.ok(row)
    assert.match(mounted.text(), /set by you/)
    const reset = mounted.button("Reset all")?.properties.onClick
    assert.ok(typeof reset === "function", "missing Reset all")
    reset()
    reset()
    assert.equal(mounted.confirmations.length, 1)
    assert.match(mounted.confirmations[0]!.title, /this workflow/i)
    mounted.confirmations[0]!.answer(false)
    await settle()
    assert.deepEqual(writes, [])
    reset()
    // Another client sets the previously inherited agent while the dialog is open.
    reviewExplicit = true
    mounted.confirmations[1]!.answer(true)
    await settle()
    assert.equal(mounted.text().match(/set by you/g)?.length, 2)
    const resetAll = { type: "model.reset_assignments", scope: { kind: "workflow", workflowId: "run-42" }, slots: [slot, inherited, checks], expected: { [slot.roleId]: configured, [inherited.roleId]: configured, [checks.roleId]: configured } }
    assert.deepEqual(writes, [resetAll])
    assert.equal(mounted.reports[0]?.severity, "warning")
    assert.match(mounted.reports[0]!.message, /Run unavailable/)
    reset()
    mounted.confirmations[2]!.answer(true)
    await settle()
    assert.deepEqual(writes, [resetAll, resetAll])
    assert.equal(mounted.headings()[0], headings[0])
    assert.ok(mounted.button("build") === row, "the model row was replaced")
    assert.equal(mounted.button("Reset all"), undefined)
    assert.doesNotMatch(mounted.text(), /set by you/)
    assert.doesNotMatch(mounted.text(), /Set by the workflow/)
    assert.equal(mounted.reports[1]?.severity, "info")
  } finally { mounted.dispose() }
})

test("workflow Models saves Fast with the effort of the record it opened, and names it after the effort", async () => {
  const slot = { kind: "role", roleId: "brief:build" } as const
  const writes: unknown[] = []
  let fast = false
  const mounted = fixture.mountRunModels({
    queries: {
      "workflow.modelRecords": () => ({ records: [{ phaseId: "plan", definitionId: "build", roleId: slot.roleId }] }),
      modelAssignments: () => [{ slot, label: "build", model: "gpt-6", effort: "low", ...(fast ? { speed: "fast", runsFast: true } : {}), modelSource: "explicit", matchesInheritedPair: false, configured: { kind: "absent" } }],
      modelOptions: () => [{ slot, model: "gpt-6", label: "gpt-6", tier: "mid", selectable: true, efforts: ["low"], effort: "low", providers: [], fast: { description: "2x speed, increased usage" } }],
      effortOptions: () => [{ slot, effort: "low", label: "Low", selectable: true, current: true }],
    },
    mutations: { "model.save_effort": request => { writes.push(request); fast = true; return { label: "build" } } },
  })
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  const tap = (label: string) => { const click = mounted.button(label)?.properties.onClick; assert.ok(typeof click === "function", `missing ${label}`); click() }
  try {
    await settle()
    assert.equal(mounted.text().match(/build/g)?.length, 1)
    assert.match(mounted.text(), /plan · build/)
    tap("build")
    await settle()
    tap("gpt-6")
    await settle()
    mounted.flipFast()
    assert.deepEqual(writes, [])
    tap("Low")
    await settle()
    assert.deepEqual(writes, [{ type: "model.save_effort", scope: { kind: "workflow", workflowId: "run-42" }, slot, model: "gpt-6", effort: "low", speed: "fast", expected: { kind: "absent" } }])
    assert.match(mounted.text(), /gpt-6 low fast/)
  } finally { mounted.dispose() }
})

/** The agent of item `a` (1) or `b` (2) in the draft (first) or review
 *  (second) phase of a stream, after a plan phase of one agent. */
function agent(definitionId: "draft" | "review", ordinal: number, disposition: "pending" | "running" | "completed") {
  const position = definitionId === "draft" ? 1 : 2
  const id = `map:item:${ordinal}:phase:${position}`
  const key = ordinal === 1 ? "a" : "b"
  return {
    id, kind: "agent", definitionId, label: definitionId === "draft" ? "Draft" : "Review", parentId: `map:phase:${position}`, disposition, attempts: disposition === "pending" ? 0 : 1,
    ...(disposition === "pending" ? {} : { currentAttemptId: `${id}:attempt:1` }),
    item: { nodeId: `map:item:${ordinal}`, key, label: `Item ${key}`, ordinal, text: key },
  } as const
}

const VIEW: LoadedWorkflowView = {
  name: "Map Run",
  attemptsStatus: "loaded", state: "running",
  attempts: [
    { id: "plan:attempt:1", definitionId: "plan", briefId: "plan", name: "Plan", status: "completed", startedAt: 1_000, completedAt: 2_000 },
    { id: "map:item:1:phase:1:attempt:1", definitionId: "draft", briefId: "draft", name: "Draft", status: "completed", startedAt: 2_000, completedAt: 3_000 },
    { id: "map:item:1:phase:2:attempt:1", definitionId: "review", briefId: "review", name: "Review", status: "running", startedAt: 3_000 },
  ],
  tree: {
    nodes: [
      { id: "plan:phase", kind: "phase", form: "single", phaseId: "plan", label: "Plan", parentId: null, disposition: "completed" },
      { id: "plan", kind: "agent", definitionId: "plan", label: "Plan", parentId: "plan:phase", disposition: "completed", attempts: 1, currentAttemptId: "plan:attempt:1" },
      { id: "map:phase:1", kind: "phase", form: "list", phaseId: "draft", label: "Draft", parentId: null, disposition: "running", list: { id: "map", expanded: true } },
      agent("draft", 1, "completed"), agent("draft", 2, "pending"),
      { id: "map:phase:2", kind: "phase", form: "list", phaseId: "review", label: "Review", parentId: null, disposition: "running", list: { id: "map", expanded: true } },
      agent("review", 1, "running"), agent("review", 2, "pending"),
    ],
    currentAgentNodeId: "map:item:1:phase:2",
  },
}

test("the full-size card names the run as its inline card does, lists every phase, moves its selection with the keys, opens a started agent and the agent of a phase of one agent, and folds and expands a phase", () => {
  const mounted = fixture.mountCardScreen(VIEW, {}, new Map([["review", "chosen-model low"]]))
  try {
    // The run's one name is its record's, never the workflow session's own title.
    assert.match(mounted.text(), /^Back to sessionMap Run/)
    assert.match(mounted.text(), /plan[\s\S]*draft[\s\S]*review/)
    assert.deepEqual(mounted.labels(), ["Interrupt", "Cancel", "Models"])
    // An agent that has not started names the pair it starts with.
    assert.match(mounted.text(), /Item bchosen-model low/)
    // The selection starts on the first phase that runs.
    assert.match(mounted.selected()[0] ?? "", /draft/)
    mounted.key("ArrowDown")
    assert.match(mounted.selected()[0] ?? "", /a/)
    // A settled agent opens pinned.
    mounted.key("Enter")
    // An agent that has not started opens the run's model settings at it (PI-INTERACTION-170).
    mounted.key("ArrowDown")
    mounted.key("Enter")
    assert.deepEqual(mounted.opened, [{ agentNodeId: "map:item:1:phase:1", follow: false }])
    assert.deepEqual(mounted.configured, ["draft"])
    mounted.click("Models")
    assert.deepEqual(mounted.configured.at(-1), "workflow")
    // Left moves from an agent to its phase, then folds the phase; Right
    // expands it again.
    mounted.key("ArrowLeft")
    assert.match(mounted.selected()[0] ?? "", /draft ▾/)
    mounted.key("ArrowLeft")
    assert.match(mounted.selected()[0] ?? "", /draft ▸/)
    mounted.key("ArrowRight")
    assert.match(mounted.selected()[0] ?? "", /draft ▾/)
    // Enter on a phase of one agent opens its agent.
    mounted.key("Home")
    assert.match(mounted.selected()[0] ?? "", /plan/)
    mounted.key("Enter")
    assert.deepEqual(mounted.opened.at(-1), { agentNodeId: "plan", follow: false })
    // A running agent opens following its item.
    mounted.key("End")
    mounted.key("ArrowUp")
    mounted.key("Enter")
    assert.deepEqual(mounted.opened.at(-1), { agentNodeId: "map:item:1:phase:2", follow: true })
    mounted.click("Interrupt")
    assert.deepEqual(mounted.controls, [{ workflowId: "workflow", control: "interrupt" }])
  } finally { mounted.dispose() }
})

test("a phase that folds takes the selection and the focus of its agent, and the next Enter only confirms it", async () => {
  const settled = (disposition: "running" | "completed"): LoadedWorkflowView => ({ ...VIEW, tree: { ...VIEW.tree, nodes: VIEW.tree.nodes.map(node =>
    node.id === "map:phase:1" || node.id.endsWith("phase:1") ? { ...node, disposition } : node) } })
  const mounted = fixture.mountCardScreen(settled("running"))
  try {
    mounted.key("ArrowDown")
    mounted.key("ArrowDown")
    assert.match(mounted.focusedLine() ?? "", /Item b/)
    mounted.publish(structuredClone(settled("running")))
    assert.match(mounted.focusedLine() ?? "", /Item b/, "an equal view moves nothing")
    mounted.publish(settled("completed"))
    assert.match(mounted.selected()[0] ?? "", /draft ▸/)
    assert.match(mounted.focusedLine() ?? "", /draft ▸/)
    assert.equal(mounted.tabStops(), 1)
    mounted.key("Enter")
    assert.match(mounted.selected()[0] ?? "", /draft ▸/, "the key was aimed at the agent")
    assert.deepEqual(mounted.opened, [])
    await new Promise(resolve => { setTimeout(resolve, 1) })
    mounted.key("Enter")
    assert.match(mounted.selected()[0] ?? "", /draft ▾/)
    mounted.key("ArrowDown")
    assert.match(mounted.focusedLine() ?? "", /Item a/, "the keys go on from the phase")
  } finally { mounted.dispose() }
})

test("a line that Tab focused stays the one that Enter acts on when another phase starts to run", () => {
  const mounted = fixture.mountCardScreen(VIEW)
  try {
    const line = () => mounted.selected()[0] ?? ""
    assert.match(line(), /draft/)
    mounted.focusSelected()
    mounted.publish({ ...VIEW, tree: { ...VIEW.tree, nodes: VIEW.tree.nodes.map(node => node.id === "map:phase:1" || node.id.endsWith("phase:1") ? { ...node, disposition: "completed" as const } : node) } })
    assert.match(line(), /draft/)
    assert.equal(mounted.focusedLine(), line())
  } finally { mounted.dispose() }
})

test("the full-size card cancels its workflow only after the person confirms it", async () => {
  const mounted = fixture.mountCardScreen(VIEW)
  try {
    mounted.click("Cancel")
    assert.deepEqual(mounted.confirmations.map(({ title }) => title), ["Cancel Map Run?"])
    assert.deepEqual(mounted.controls, [], "a Cancel waits for its confirmation")
    mounted.confirmations[0]!.answer(false)
    await Promise.resolve()
    assert.deepEqual(mounted.controls, [])
    mounted.click("Cancel")
    mounted.confirmations[1]!.answer(true)
    await Promise.resolve()
    assert.deepEqual(mounted.controls, [{ workflowId: "workflow", control: "stop" }])
  } finally { mounted.dispose() }
})

test("the full-size header's menu holds every action beside the main one, and gives the focus back to its trigger", async () => {
  const failed: LoadedWorkflowView = { ...VIEW, tree: { ...VIEW.tree, nodes: VIEW.tree.nodes.map(node => node.id === "map:item:1:phase:1" ? { ...node, disposition: "failed" as const } : node) } }
  const live = [{ attemptId: "map:item:1:phase:2:attempt:1", sessionId: "review-a", operations: 1, duration: 0, revision: 1 }]
  const mounted = fixture.mountCardScreen(failed, { admittedActions: ["workflow.interrupt", "workflow.resume", "workflow.stop"] }, undefined, live)
  try {
    assert.deepEqual(mounted.labels(), ["Interrupt", "Resume", "Cancel", "Models"])
    assert.deepEqual(mounted.openMenu(), ["Resume", "Cancel", "Models"])
    assert.equal(mounted.focused(), "Resume")
    mounted.chooseRow("Cancel")
    assert.equal(mounted.focused(), "Actions", "the question returns the focus to the trigger")
    mounted.confirmations[0]!.answer(true)
    await Promise.resolve()
    assert.deepEqual(mounted.openMenu(), ["Resume", "Cancel", "Models"], "a choice closes the menu")
    mounted.chooseRow("Resume")
    assert.deepEqual(mounted.controls, [{ workflowId: "workflow", control: "stop" }, { workflowId: "workflow", control: "resume" }])
    mounted.openMenu()
    mounted.chooseRow("Models")
    assert.deepEqual(mounted.configured, ["workflow"])
  } finally { mounted.dispose() }
  const final = fixture.mountCardScreen({ ...VIEW, state: "completed" }, { admittedActions: [] })
  try {
    assert.deepEqual(final.labels(), [])
    assert.deepEqual(final.openMenu(), [])
  } finally { final.dispose() }
})

test("the full-size header shows what the run cost, without an amount that rounds to no cent", () => {
  const totals = { priceUnavailable: false, totalInputTokens: 0, totalOutputTokens: 0 }
  for (const { totalCost, totalBilledCost, totalsLoading, shown } of [
    { totalCost: 1.64, totalBilledCost: 0.4, totalsLoading: false, shown: ["$0.40", "$1.24"] },
    { totalCost: 1.243, totalBilledCost: 0.003, totalsLoading: false, shown: ["$1.24"] },
    { totalCost: 0.004, totalBilledCost: 0, totalsLoading: false, shown: [] },
    { totalCost: 1.64, totalBilledCost: 0.4, totalsLoading: true, shown: [] },
  ]) {
    const mounted = fixture.mountCardScreen(VIEW, { totalsLoading, totals: { ...totals, totalCost, totalBilledCost } })
    try { assert.deepEqual(mounted.text().match(/\$\d+\.\d\d/g) ?? [], shown) } finally { mounted.dispose() }
  }
})

const AUTH: RuntimeAuthView = {
  providers: [], warnings: [], eligibilityRevision: 1,
  profile: { id: "home", displayName: "Home", source: "default", availableProfiles: [{ id: "home", displayName: "Home" }, { id: "work", displayName: "Work" }] },
  subscriptionSpendConsent: { kind: "available", profileId: "home", usageGeneration: 0, authorityIncarnation: "test", authorityRevision: 0, accounts: [] },
}

test("a section keeps its heading when an earlier phase gains a model", async () => {
  const running = workflowDetail({ workflowId: "run-42", workflowState: "running", auth: AUTH })
  const records = ["scan", "quality", "tests"].map(definitionId => ({
    section: "review", phaseId: definitionId === "scan" ? "scan" : "review", definitionId, roleId: `brief:${definitionId}`,
  }))
  let available = false
  const mounted = fixture.mountRunModels({
    queries: {
      "workflow.modelRecords": () => ({ records }),
      modelAssignments: () => records.slice(available ? 0 : 1).map(({ definitionId, roleId }) => ({
        slot: { kind: "role", roleId }, label: definitionId, model: "test", effort: "low", modelSource: definitionId === "scan" ? "default" : "explicit", matchesInheritedPair: false, configured: { kind: "absent" },
      } as const)),
    },
    mutations: { "auth.catalog.refresh": () => ({ ok: true }) },
  }, running)
  try {
    await new Promise<void>(resolve => { setImmediate(resolve) })
    assert.deepEqual(mounted.headings().map(textContent), ["review"])
    const heading = mounted.headings()[0]
    const row = mounted.button("quality")
    assert.ok(row)
    available = true
    mounted.publish({ ...running, auth: { ...AUTH, eligibilityRevision: 2 } })
    await new Promise<void>(resolve => { setImmediate(resolve) })
    assert.ok(mounted.button("scan"))
    assert.ok(mounted.headings()[0] === heading, "the section heading was replaced")
    assert.deepEqual(mounted.headings().map(textContent), ["review", "review"])
    assert.ok(mounted.button("quality") === row)
  } finally { mounted.dispose() }
})

const MODEL_SLOT = { kind: "role", roleId: "brief:build" } as const
const UNSET = { kind: "absent" } as const

test("a failed reread of a workflow's models keeps the rows, says why, and Retry reads again", async () => {
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })
  const running = workflowDetail({ workflowId: "run-42", workflowState: "running", auth: AUTH })
  let read: PromiseWithResolvers<void> | undefined
  let effort: "low" | "high" = "low"
  const mounted = fixture.mountRunModels({
    queries: {
      "workflow.modelRecords": async () => { await read?.promise; return { records: [{ phaseId: "plan", definitionId: "build", roleId: MODEL_SLOT.roleId }] } },
      modelAssignments: () => [{ slot: MODEL_SLOT, label: "build", model: "test", effort, modelSource: "explicit", matchesInheritedPair: false, configured: UNSET }],
    },
    mutations: { "auth.catalog.refresh": () => ({ ok: true }) },
  }, running)
  const rows = () => [mounted.button("build"), mounted.button("Reset all")]
  try {
    await settle()
    const shown = rows()
    assert.ok(shown.every(row => row !== undefined))
    read = Promise.withResolvers()
    effort = "high"
    mounted.publish({ ...running, auth: { ...AUTH, eligibilityRevision: 2 } })
    await settle()
    assert.deepEqual(rows(), shown)
    assert.match(mounted.text(), /Updating…/)
    read.reject(new Error("offline"))
    await settle()
    assert.deepEqual(rows(), shown)
    assert.match(mounted.text(), /test low.*Not updated: offline/)
    read = undefined
    mounted.button("Retry")?.click()
    await settle()
    assert.deepEqual(rows(), shown)
    assert.match(mounted.text(), /test high/)
    assert.doesNotMatch(mounted.text(), /Not updated/)
  } finally { mounted.dispose() }
})

test("workflow Models of another profile holds the old rows without their actions, and drops them when the new ones cannot be read", async () => {
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })
  const running = workflowDetail({ workflowId: "run-42", workflowState: "running", auth: AUTH })
  const work = { ...running, auth: { ...AUTH, profile: { ...AUTH.profile, id: "work", displayName: "Work" } } }
  let read: PromiseWithResolvers<void> | undefined
  let options: PromiseWithResolvers<void> | undefined
  let model = "home-model"
  let reads = 0
  let optionReads = 0
  const mounted = fixture.mountRunModels({
    queries: {
      "workflow.modelRecords": async () => { reads += 1; await read?.promise; return { records: [{ phaseId: "plan", definitionId: "build", roleId: MODEL_SLOT.roleId }] } },
      modelAssignments: () => [{ slot: MODEL_SLOT, label: "build", model, effort: "low", modelSource: "explicit", matchesInheritedPair: false, configured: UNSET }],
      modelOptions: async () => { optionReads += 1; await options?.promise; return [] },
    },
    mutations: { "auth.catalog.refresh": () => ({ ok: true }) },
  }, running)
  const rows = () => [mounted.button("build"), mounted.button("Reset all")]
  const press = () => { for (const row of rows()) row?.click() }
  try {
    await settle()
    assert.equal(reads, 1, "a held detail names the profile before the first read")
    const shown = rows()
    assert.ok(shown.every(row => row !== undefined))

    // The options of the old profile are on their way when the profile changes.
    options = Promise.withResolvers()
    mounted.button("build")?.click()
    await settle()
    assert.equal(optionReads, 1)
    read = Promise.withResolvers()
    model = "work-model"
    mounted.publish(work)
    options.resolve()
    await settle()
    assert.deepEqual(rows(), shown)
    assert.match(mounted.text(), /home-model low.*Updating…|Updating….*home-model low/)
    press()
    await settle()
    assert.equal(optionReads, 1, "a row of the old profile opened")
    assert.equal(mounted.confirmations.length, 0, "Reset all acted on the old profile's rows")
    read.resolve()
    await settle()
    assert.deepEqual(rows(), shown)
    assert.match(mounted.text(), /work-model low/)
    assert.doesNotMatch(mounted.text(), /Updating…/)

    // A page of options belongs to the profile that it was opened under.
    mounted.button("build")?.click()
    await settle()
    assert.match(mounted.text(), /Model for build/)
    read = Promise.withResolvers()
    mounted.publish(running)
    await settle()
    assert.match(mounted.text(), /Models of this workflow/)
    read.reject(new Error("offline"))
    await settle()
    assert.deepEqual(rows(), [undefined, undefined])
    assert.match(mounted.text(), /Could not read this workflow's models: offline/)
    read = undefined
    model = "home-model"
    mounted.button("Retry")?.click()
    await settle()
    assert.match(mounted.text(), /home-model low/)
    press()
    await settle()
    assert.equal(optionReads, 3)
  } finally { mounted.dispose() }
})
test("workflow Models that cannot be read at first says why, and Retry shows them", async () => {
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })
  let offline = true
  const mounted = fixture.mountRunModels({ queries: {
    "workflow.modelRecords": () => { if (offline) throw new Error("offline"); return { records: [{ phaseId: "plan", definitionId: "build", roleId: MODEL_SLOT.roleId }] } },
    modelAssignments: () => [{ slot: MODEL_SLOT, label: "build", model: "test", effort: "low", modelSource: "default", matchesInheritedPair: true, configured: UNSET }],
  } })
  try {
    await settle()
    assert.match(mounted.text(), /Could not read this workflow's models: offline/)
    offline = false
    mounted.button("Retry")?.click()
    await settle()
    assert.ok(mounted.button("build"))
  } finally { mounted.dispose() }
})

test("the reason why one profile's models could not be read stays while Retry reads, and leaves when the run takes another profile", async () => {
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })
  let read = async (): Promise<never> => { throw new Error("offline") }
  const home = workflowDetail({ workflowId: "run-42", workflowState: "running", auth: AUTH })
  const mounted = fixture.mountRunModels({
    queries: { "workflow.modelRecords": () => read(), modelAssignments: () => [] },
    mutations: { "auth.catalog.refresh": () => ({ ok: true }) },
  }, home)
  try {
    await settle()
    read = () => Promise.withResolvers<never>().promise
    mounted.button("Retry")?.click()
    await settle()
    assert.match(mounted.text(), /Could not read this workflow's models: offline/)
    mounted.publish({ ...home, auth: { ...AUTH, profile: { ...AUTH.profile, id: "work", displayName: "Work" } } })
    await settle()
    assert.doesNotMatch(mounted.text(), /offline/)
    assert.match(mounted.text(), /Reading…/)
  } finally { mounted.dispose() }
})

test("workflow Models leads with the profile while the run can start agents and another profile exists, also when it lists no agent", async () => {
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
  const writes: unknown[] = []
  const running = workflowDetail({ workflowId: "run-42", workflowState: "running", auth: AUTH })
  const mounted = fixture.mountRunModels({
    queries: { "workflow.modelRecords": () => ({ records: [] }), modelAssignments: () => [] },
    mutations: {
      "auth.catalog.refresh": () => ({ ok: true }),
      "workflow.profile.select": request => { writes.push(request); return { ok: true } },
    },
  }, running)
  try {
    await settle()
    const trigger = mounted.profile()
    assert.equal(trigger?.properties["aria-label"], "Profile: Home")
    assert.match(mounted.text(), /This workflow has no agents that can start\./)
    trigger?.click()
    mounted.button("Work")?.click()
    await settle()
    assert.deepEqual(writes, [{ type: "workflow.profile.select", workflowId: "run-42", profileId: "work" }])
    mounted.publish({ ...running, auth: { ...AUTH, profile: { ...AUTH.profile, id: "work", displayName: "Work" } } })
    assert.equal(mounted.profile(), trigger, "a new profile keeps the row")
    assert.equal(trigger?.properties["aria-label"], "Profile: Work")
    mounted.publish({ ...running, workflowState: "paused" })
    assert.ok(mounted.profile(), "an interrupted run can still start agents")
    mounted.publish({ ...running, workflowState: "completed" })
    assert.equal(mounted.profile(), undefined)
    mounted.publish({ ...running, stoppedBy: "person" })
    assert.equal(mounted.profile(), undefined)
    mounted.publish({ ...running, auth: { ...AUTH, profile: { ...AUTH.profile, availableProfiles: AUTH.profile.availableProfiles.slice(0, 1) } } })
    assert.equal(mounted.profile(), undefined)
    mounted.publish({ ...running, auth: { ...AUTH, profile: { ...AUTH.profile, source: "environment" } } })
    assert.equal(mounted.profile()?.properties.disabled, true)
  } finally { mounted.dispose() }
})

test("the full-size card says why a changed definition stops the run and offers Resume, and offers Restart for saved progress that cannot run", () => {
  const drifted = fixture.mountCardScreen({ ...VIEW, state: "paused" }, {
    admittedActions: ["workflow.resume", "workflow.delete"],
    definitionDrift: { workflowDefinitionId: "implement", changes: [{ component: "graph" }] },
  })
  try {
    assert.match(drifted.text(), /The implement workflow cannot continue because its definition changed after it started\. These parts changed: the order of its phases\. Restore them, then press Resume, or start a new workflow\./)
    assert.deepEqual(drifted.labels(), ["Resume", "Models"])
  } finally { drifted.dispose() }
  const damaged = fixture.mountCardScreen(VIEW, { admittedActions: ["workflow.restart", "workflow.delete"], durationMs: 51_400 })
  try {
    assert.match(damaged.text(), /Interrupted51s/)
    assert.match(damaged.text(), /Restart runs it again from its recorded request\./)
    damaged.click("Restart")
    assert.deepEqual(damaged.controls, [{ workflowId: "workflow", control: "restart" }])
  } finally { damaged.dispose() }
})

test("the full-size card says that an interrupt holds the agents still to start, and what the Resume beside its Interrupt starts", () => {
  const failed: LoadedWorkflowView = { ...VIEW, tree: { ...VIEW.tree, nodes: VIEW.tree.nodes.map(node => node.id === "map:item:1:phase:1" ? { ...node, disposition: "failed" as const } : node) } }
  const live = [{ attemptId: "map:item:1:phase:2:attempt:1", sessionId: "review-a", operations: 1, duration: 0, revision: 1 }]
  const held = "Start every agent that an interrupt holds and run any failed agent again, with no new message."
  const both = ["workflow.interrupt", "workflow.resume"] as const
  for (const { view, detail, notice, title } of [
    { view: VIEW, detail: { admittedActions: both, startsHeld: true as const }, notice: "An interrupt holds the agents still to start. Resume starts them.", title: held },
    { view: failed, detail: { admittedActions: both, startsHeld: true as const }, notice: "An interrupt holds the agents still to start. Resume starts them and runs failed agents again.", title: held },
    { view: failed, detail: { admittedActions: both }, notice: undefined, title: "Run the failed agents again, with no new message. Every finished agent that does not read a failed agent's output keeps its result." },
    { view: VIEW, detail: { admittedActions: ["workflow.interrupt"] as const }, notice: undefined, title: undefined },
  ]) {
    const mounted = fixture.mountCardScreen(view, detail, undefined, live)
    try {
      assert.deepEqual(mounted.text().match(/An interrupt holds.*?(?:them|again)\./g) ?? [], notice === undefined ? [] : [notice])
      assert.deepEqual(mounted.labels(), title === undefined ? ["Interrupt", "Models"] : ["Interrupt", "Resume", "Models"])
      assert.equal(mounted.title("Resume"), title)
    } finally { mounted.dispose() }
  }
})

test("the full-size card's header counts active time for interrupted and canceled runs", () => {
  // The phases started at the epoch, so a wall-clock span would read years.
  const interrupted = fixture.mountCardScreen(VIEW, {
    admittedActions: ["workflow.resume", "workflow.stop"], durationMs: 51_400,
    totals: { totalCost: 0, totalBilledCost: 0, priceUnavailable: false, totalInputTokens: 9000, totalOutputTokens: 1000 },
  })
  try {
    assert.match(interrupted.text(), /Interrupted51s/)
    assert.doesNotMatch(interrupted.text(), /tokens|10k|\$/)
  } finally { interrupted.dispose() }
  // A canceled run has no runner to report active time, so the header reads
  // the duration its row recorded.
  const canceled = fixture.mountCardScreen(VIEW, { stoppedBy: "person", admittedActions: [], durationMs: 103_600 })
  try {
    assert.match(canceled.text(), /Canceled1m 43s/)
  } finally { canceled.dispose() }
})

test("the full-size card of saved progress that cannot be read keeps its header, its notice, and Restart in place of the plan", () => {
  const damaged = fixture.mountCardScreen(undefined, { admittedActions: ["workflow.restart", "workflow.stop"], durationMs: 17_300 })
  try {
    assert.match(damaged.text(), /Interrupted17s/)
    assert.match(damaged.text(), /This workflow's saved progress cannot run\. Restart runs it again from its recorded request\./)
    assert.match(damaged.text(), /This workflow's plan is unavailable\./)
    assert.deepEqual(damaged.labels(), ["Restart", "Cancel", "Models"])
  } finally { damaged.dispose() }
})
