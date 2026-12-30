import assert from "node:assert/strict"
import { test } from "node:test"

import { hold, IDLE, READING } from "../../../../../src/protocol/runtime/reading.js"
import type { ModuleRow } from "../../../../../src/protocol/protocol-module.js"
import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeSessionDetailView } from "../../../../../src/protocol/session/session-detail-protocol-types.js"
import { detailView } from "../../../../../tests/helpers/runtime-views.js"
import type { ModuleId } from "../../../../../src/protocol/runtime/module-ids.js"
import type { WebModule } from "../../../web-module.js"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import type { LateRead } from "./status-sheet-held-fixture.js"

const { mountStatusHeld }: typeof import("./status-sheet-held-fixture.js") = await buildMemoryHostFixture(new URL("status-sheet-held-fixture.ts", import.meta.url))

/** A module whose status row each read answers when the test says. */
function lateModule(id: ModuleId) {
  const reads: LateRead<readonly ModuleRow[]>[] = []
  const module: WebModule = { id, status: { what: "the usage", rows: (_connection, sessionId) => {
    const answer = Promise.withResolvers<readonly ModuleRow[]>()
    reads.push({ asked: sessionId ?? "", answer })
    return answer.promise
  } } }
  return { module, reads, last: () => reads.at(-1)! }
}
const usage = (value: string): readonly ModuleRow[] => [{ id: "usage", label: "Usage", value, action: { kind: "surface", id: "usage" } }]
const totals = (totalTokens: number) => ({ totalsLoading: false, totalTokens, contextPromptTokens: totalTokens, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 1, compactionThreshold: 100_000 }) as const
const chat: SessionRow = { id: "a", kind: "chat", title: "A", lifecycleState: "inactive", notices: [], inputMode: { kind: "chat" }, lastUpdated: "2026-12-29T00:00:00.000Z", executionCwd: "/repo", totalsLoading: true }
/** What a detail read answers for a chat whose totals could not be read, and for one that has them. */
const unreadable = { view: detailView(chat) }
const readable = { view: { ...unreadable.view, budget: { totalsLoading: true } } } as const

test("Status keeps a module's rows through a change of session or profile, holds their action, and patches the same nodes", async () => {
  const { module, reads, last } = lateModule("subscription-usage")
  const mounted = mountStatusHeld({ modules: [module], detail: () => readable })
  try {
    last().answer.resolve(usage("$1.00"))
    await mounted.settle()
    const row = mounted.row("Usage")
    assert.ok(row)
    for (const change of [() => mounted.select("b"), () => mounted.profile("work")]) {
      const before = mounted.rowText("Usage")
      mounted.surfaces.splice(0)
      change()
      await mounted.settle()
      assert.equal(mounted.row("Usage"), row)
      assert.equal(mounted.rowText("Usage"), before)
      assert.equal(mounted.updating(), "Updating…")
      mounted.tap("Usage")
      assert.deepEqual(mounted.surfaces, [], "a row of another scope opens nothing")
      last().answer.resolve(usage(`$${reads.length}.00`))
      await mounted.settle()
      assert.equal(mounted.row("Usage"), row)
      assert.equal(mounted.rowText("Usage"), `Usage$${reads.length}.00`)
      assert.equal(mounted.updating(), "")
      mounted.tap("Usage")
      assert.deepEqual(mounted.surfaces, ["usage"])
    }
  } finally { mounted.dispose() }
})

test("Status keeps a failed reread but removes another profile's values until Retry succeeds", async () => {
  const { module, last } = lateModule("subscription-usage")
  const mounted = mountStatusHeld({ modules: [module], detail: () => readable })
  try {
    last().answer.resolve(usage("$1.00"))
    await mounted.settle()
    const row = mounted.row("Usage")
    mounted.lane()
    last().answer.reject(new Error("Read refused"))
    await mounted.settle()
    assert.equal(mounted.row("Usage"), row)
    assert.equal(mounted.rowText("Usage"), "Usage$1.00")
    assert.match(mounted.text(), /Not updated: Read refused/)
    mounted.profile("work")
    last().answer.reject(new Error("No report"))
    await mounted.settle()
    assert.doesNotMatch(mounted.text(), /\$1\.00/)
    assert.match(mounted.text(), /Could not read the usage: No report/)
    mounted.button("Retry")?.click()
    last().answer.resolve(usage("$2.00"))
    await mounted.settle()
    assert.equal(mounted.rowText("Usage"), "Usage$2.00")
  } finally { mounted.dispose() }
})

test("Status reads a module's rows once for a session whose profile answers late, and also when the profile cannot be read", async () => {
  const { module, reads, last } = lateModule("subscription-usage")
  const mounted = mountStatusHeld({ modules: [module], detail: () => readable })
  const asked = () => reads.map((read) => read.asked).join(",")
  try {
    last().answer.resolve(usage("$1.00"))
    await mounted.settle()
    const row = mounted.row("Usage")
    assert.ok(row)
    mounted.selectUnread("b", { kind: "reading" })
    await mounted.settle()
    assert.equal(asked(), "a", "the rows wait for the profile")
    assert.equal(mounted.row("Usage"), row)
    assert.equal(mounted.updating(), "Updating…")
    mounted.tap("Usage")
    assert.deepEqual(mounted.surfaces, [])
    mounted.profile("work")
    await mounted.settle()
    assert.equal(asked(), "a,b")
    last().answer.resolve(usage("$2.00"))
    await mounted.settle()
    assert.equal(mounted.row("Usage"), row)
    assert.equal(mounted.rowText("Usage"), "Usage$2.00")
    mounted.selectUnread("c", { kind: "failed", cause: new Error("no profile") })
    await mounted.settle()
    assert.equal(asked(), "a,b,c")
    last().answer.resolve(usage("$3.00"))
    await mounted.settle()
    assert.equal(mounted.rowText("Usage"), "Usage$3.00")
  } finally { mounted.dispose() }
})

test("a module that only refreshes its own report takes no line in Status until the refresh fails", async () => {
  const refreshes: PromiseWithResolvers<void>[] = []
  const mounted = mountStatusHeld({ detail: () => readable, modules: [{ id: "definition-overrides", status: { what: "the overridden definitions", refresh: () => {
    const refresh = Promise.withResolvers<void>()
    refreshes.push(refresh)
    return refresh.promise
  } } }] })
  try {
    await mounted.settle()
    assert.doesNotMatch(mounted.text(), /Reading…/)
    mounted.select("b")
    mounted.profile("work")
    await mounted.settle()
    assert.equal(refreshes.length, 1, "the report is the workspace's")
    refreshes[0]!.reject(new Error("The folder is locked"))
    await mounted.settle()
    assert.match(mounted.text(), /Could not read the overridden definitions: The folder is locked/)
    mounted.button("Retry")?.click()
    refreshes[1]!.resolve()
    await mounted.settle()
    assert.doesNotMatch(mounted.text(), /Reading…|Could not read/)
  } finally { mounted.dispose() }
})

test("a module that turns on or off changes no row of another module, and takes its own rows with it", async () => {
  const [first, second] = [lateModule("subscription-usage"), lateModule("definition-overrides")]
  const mounted = mountStatusHeld({ modules: [first.module, second.module], detail: () => readable })
  try {
    mounted.enable("subscription-usage")
    first.last().answer.resolve(usage("$1.00"))
    await mounted.settle()
    const row = mounted.row("Usage")
    assert.ok(row)
    const reads = first.reads.length
    mounted.enable("subscription-usage", "definition-overrides")
    await mounted.settle()
    assert.equal(mounted.row("Usage"), row)
    second.last().answer.resolve([{ id: "overrides", label: "Overrides", value: "2" }])
    await mounted.settle()
    assert.equal(mounted.rowText("Overrides"), "Overrides2")
    mounted.enable("subscription-usage")
    assert.equal(mounted.row("Overrides"), undefined)
    assert.equal(mounted.row("Usage"), row)
    assert.equal(first.reads.length, reads)
    mounted.enable()
    assert.equal(mounted.row("Usage"), undefined)
  } finally { mounted.dispose() }
})

for (const docked of [false, true]) test(`Status ${docked ? "panel" : "sheet"} keeps the session together until its model answers`, async () => {
  const ui = mountStatusHeld({ docked, modules: [], detail: () => readable })
  const model = (id: string) => hold(IDLE, id, { kind: "ready", value: { seatSessionId: id, seatSlot: { kind: "role", roleId: "chat" } as const, seatModel: "model-" + id } })
  try {
    ui.patch({ seat: model("a"), budget: totals(100) })
    await ui.settle()
    const labels = ["ID", "Model", "Context", "Spend", "Debug"]
    const rows = labels.map(ui.row)
    const before = labels.map(ui.rowText)
    ui.patch({ sessionId: "b", budget: totals(200), seat: hold(model("a"), "b", READING) })
    await ui.settle()
    assert.deepEqual(labels.map(ui.rowText), before)
    assert.equal(ui.updating(), "Updating…")
    assert.equal(ui.row("Model")?.properties["aria-disabled"], true)
    ui.patch({ seat: hold(model("a"), "b", { kind: "failed", cause: new Error("role unavailable") }) })
    assert.match(ui.rowText("Model")!, /unavailable/)
    assert.match(ui.text(), /role unavailable/)
    assert.doesNotMatch(ui.text(), /model-a/)
    assert.match(ui.rowText("Spend")!, /200 tokens/)
    ui.button("Retry")?.click()
    assert.deepEqual(ui.retries, ["b"])
    ui.patch({ seat: model("b") })
    assert.match(ui.rowText("Model")!, /model-b/)
    assert.doesNotMatch(ui.text(), /role unavailable/)
    for (const [index, label] of labels.entries()) assert.equal(ui.row(label), rows[index])
  } finally { ui.dispose() }
})

test("Status keeps the Context and Spend rows while the selected session's detail is read or cannot be read", async () => {
  const details: LateRead<{ readonly view: RuntimeSessionDetailView }>[] = []
  const mounted = mountStatusHeld({ modules: [], detail: ({ sessionId }) => {
    const answer = Promise.withResolvers<{ readonly view: RuntimeSessionDetailView }>()
    details.push({ asked: sessionId, answer })
    return answer.promise
  } })
  try {
    mounted.patch({ budget: totals(1_000) })
    details[0]!.answer.resolve(readable)
    await mounted.settle()
    const rows = [mounted.row("Context"), mounted.row("Spend")]
    assert.ok(rows.every(Boolean))
    assert.match(mounted.rowText("Spend")!, /1,000|1\.0k|1k/)
    mounted.select("b")
    assert.deepEqual([mounted.row("Context"), mounted.row("Spend")], rows)
    assert.equal(mounted.rowText("Spend"), "Spendtotals loading", "another session's totals never show")
    mounted.patch({ budget: totals(2_000) })
    assert.match(mounted.rowText("Spend")!, /2,000|2\.0k|2k/)
    details[1]!.answer.reject(new Error("no detail"))
    await mounted.settle()
    assert.deepEqual([mounted.row("Context"), mounted.row("Spend")], rows)
    mounted.select("c", totals(3_000))
    details[2]!.answer.resolve(unreadable)
    await mounted.settle()
    assert.equal(mounted.row("Context"), undefined)
  } finally { mounted.dispose() }
})
