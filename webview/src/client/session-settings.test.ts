import assert from "node:assert/strict"
import { test } from "node:test"
import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import type { ModuleProtocolRow } from "../../../src/protocol/runtime/module-protocol-types.js"
import { readWorkspaceSettings } from "./session-settings.js"
import { createSeatReading, type SeatReading } from "./session/residents/session-seat.js"
import { activeModelOf } from "./session/residents/active-model.js"
import { backgroundReads } from "../../../src/protocol/client/runtime/background-reads.js"
import type { RoleAssignmentView } from "../../../src/protocol/auth/role-protocol-types.js"
import type { RuntimeConfigStatusView } from "../../../src/protocol/settings/runtime-config-protocol-types.js"
import type { RuntimeQuery } from "../../../src/protocol/runtime/app-service-types.js"
import type { EffortOptionRow, ModelSelectionEffort } from "../../../src/protocol/auth/model-assignment-protocol-types.js"
import { configView, modulesView } from "../../../tests/helpers/runtime-views.js"
import { runtimeQuery } from "../../../tests/helpers/runtime-dispatch.js"

const shown = ({ seat }: SeatReading) => seat.kind === "ready" ? seat.value : undefined
const stopsOf = ({ efforts }: SeatReading) => efforts.reading.kind === "ready" ? efforts.reading.value : undefined

function connection(modules: readonly ModuleProtocolRow[], idleCompaction = true, autoDeleteSessionDays = 0): Pick<RuntimeConnection, "query"> {
  const capabilities = { ...modulesView(), modules }
  const config = configView({ idleCompaction, autoDeleteSessionDays, proactiveCompactionThreshold: 80 })
  return { query: runtimeQuery({
    moduleSnapshot: async () => ({ snapshotPosition: 0, capabilities }),
    configSnapshot: async () => ({ snapshotPosition: 0, config }),
  }) }
}

test("the capability count reads only the installed modules that have a switch", async () => {
  const settings = await readWorkspaceSettings(connection([
    { id: "bash", installed: true, effective: true, dependencies: [], setting: { control: "binary", topic: "Tools & permissions", heading: "Commands", shortcutRank: 190, label: "Bash", description: "Run shell commands" } },
    { id: "skills", installed: true, effective: false, dependencies: [], setting: { control: "binary", topic: "Agents & workflows", heading: "Memory and skills", shortcutRank: 160, label: "Skills", description: "Use skills" } },
    { id: "workflows", installed: true, effective: true, dependencies: [], setting: { control: "workflow-mode", topic: "Agents & workflows", heading: "Delegation", label: "Workflows", description: "Workflows" } },
    { id: "development", installed: false, effective: false, dependencies: [] },
  ]))
  assert.equal(settings.capabilitiesOn, 2)
  assert.equal(settings.capabilitiesTotal, 3)
})

test("workspace settings preserve the runtime's compaction opt-out and automatic deletion interval", async () => {
  const defaults = await readWorkspaceSettings(connection([]))
  assert.equal(defaults.idleCompaction, true)
  assert.equal(defaults.autoDeleteSessionDays, 0)

  const configured = await readWorkspaceSettings(connection([], false, 14))
  assert.equal(configured.idleCompaction, false)
  assert.equal(configured.autoDeleteSessionDays, 14)
})

test("a malformed configuration says where its problem is named, and a valid one says nothing", async () => {
  const settingsWith = (status: RuntimeConfigStatusView) => readWorkspaceSettings({ query: runtimeQuery({
    moduleSnapshot: async () => ({ snapshotPosition: 0, capabilities: modulesView() }),
    configSnapshot: async () => ({ snapshotPosition: 0, config: { ...configView(), status } }),
  }) })
  assert.equal((await settingsWith({ kind: "malformed", fallback: "defaults", message: "The configuration is malformed. Default values are active." })).configStatus,
    "The configuration is malformed. Default values are active. Use /doctor to see what to fix.")
  assert.equal((await settingsWith({ kind: "valid" })).configStatus, undefined)
})

test("a seat hidden before its read fails stays stale without a background notice", async () => {
  const request = Promise.withResolvers<never>()
  const link: Pick<RuntimeConnection, "query"> = { query: () => request.promise }
  const seat = createSeatReading({ connection: link, sessionId: "chat", slot: () => ({ kind: "role", roleId: "chat" }), changed() {} })
  try {
    seat.show(true)
    seat.show(false)
    request.reject(new Error("late failure"))
    for (let index = 0; index < 8; index++) await Promise.resolve()
    assert.equal(backgroundReads(link).failing, false)
  } finally { seat.dispose() }
})

test("the seat of a new chat says fast only while its route offers Fast, and keeps the saved speed", async () => {
  for (const runsFast of [true, undefined]) {
    const seat = createSeatReading({
      connection: { query: runtimeQuery({
        effortOptions: async () => [],
        modelAssignments: async ({ slots }) => slots.map((slot) => ({
          slot, label: "Main agent", model: "gpt-6", effort: "high" as const, speed: "fast" as const, ...(runsFast ? { runsFast } : {}),
          modelSource: "explicit" as const, matchesInheritedPair: false, configured: { kind: "absent" as const },
        })),
      }) },
      sessionId: undefined, slot: () => ({ kind: "role", roleId: "chat" }), changed() {},
    })
    try {
      await seat.refresh()
      assert.equal(shown(seat)?.seatSpeed, "fast")
      assert.deepEqual(activeModelOf(shown(seat)), { model: "gpt-6", effort: "high", ...(runsFast ? { runsFast } : {}) })
    } finally { seat.dispose() }
  }
})

test("the shown agent seat follows published selection, keeps its model's effort stops through a re-read, and keeps its session-local picker target", async () => {
  let view: RoleAssignmentView = {
    assignments: { chat: { model: "wrong-chat", effort: "low" } },
    serving: { slot: { kind: "role", roleId: "brief.build.at.worker" }, selection: { model: "worker-model", effort: "high" } },
  }
  let notify: ((next: RoleAssignmentView | undefined) => void) | undefined
  const reads: { readonly request: RuntimeQuery; readonly answer: PromiseWithResolvers<readonly EffortOptionRow[]> }[] = []
  const settle = async () => { for (let turn = 0; turn < 8; turn++) await Promise.resolve() }
  const efforts: readonly ModelSelectionEffort[] = ["medium", "high"]
  const stops = (current: ModelSelectionEffort): EffortOptionRow[] => efforts.map((effort) => ({ slot: { kind: "role", roleId: "brief.build.at.worker" }, effort, label: effort, current: effort === current, selectable: true }))
  // This owner reads only effort options after receiving a serving publication.
  const link: Pick<RuntimeConnection, "query"> = { query: runtimeQuery({ effortOptions: (request) => {
    const answer = Promise.withResolvers<readonly EffortOptionRow[]>()
    reads.push({ request, answer })
    return answer.promise
  } }) }
  let changes = 0
  const seat = createSeatReading({
    connection: link, sessionId: "worker", slot: () => ({ kind: "role", roleId: "chat" }), changed() { changes++ },
    roles: { get: () => view, subscribe: (_id, listener) => { notify = listener; listener(view); return () => { notify = undefined } } },
  })
  try {
    seat.show(true)
    assert.deepEqual(activeModelOf(shown(seat)), view.serving?.selection)
    assert.equal(shown(seat)?.seatSlot.roleId, "brief.build.at.worker")
    assert.equal(shown(seat)?.seatSessionId, "worker")
    view = { ...view, serving: { ...view.serving!, selection: { model: "edited-model", effort: "medium" } } }
    notify?.(view)
    assert.deepEqual(activeModelOf(shown(seat)), view.serving?.selection)
    assert.deepEqual(reads.at(-1)?.request, { type: "effortOptions", scope: { kind: "session", sessionId: "worker" }, slot: view.serving?.slot, model: "edited-model" })
    reads.at(-1)?.answer.resolve(stops("medium"))
    await settle()
    assert.equal(shown(seat)?.seatModel, "edited-model")
    const options = stopsOf(seat)
    assert.equal(options?.length, 2)

    view = { ...view, serving: { ...view.serving!, selection: { model: "edited-model", effort: "high" } } }
    const before = changes
    notify?.(view)
    assert.equal(changes, before + 1, "the new selection publishes before its read returns")
    assert.equal(shown(seat)?.seatEffort, "high")
    assert.equal(stopsOf(seat), options, "the same model keeps its stops while the read runs")
    reads.at(-1)?.answer.resolve(stops("high"))
    await settle()
    assert.deepEqual(stopsOf(seat)?.map((entry) => entry.current), [false, true])

    view = { ...view, serving: { ...view.serving!, selection: { model: "edited-model", effort: "high", speed: "fast", runsFast: true } } }
    notify?.(view)
    assert.equal(shown(seat)?.seatSpeed, "fast")
    reads.at(-1)?.answer.resolve(stops("high"))
    await settle()
    assert.equal(shown(seat)?.seatSpeed, "fast")
    assert.equal(activeModelOf(shown(seat))?.runsFast, true, "the read of the effort stops keeps the seat's speed")

    seat.show(false)
    const count = reads.length
    view = { ...view, serving: { ...view.serving!, selection: { model: "hidden-edit", effort: "low" } } }
    notify?.(view)
    assert.equal(reads.length, count)
    seat.show(true)
    assert.deepEqual(activeModelOf(shown(seat)), view.serving?.selection)
    assert.equal(stopsOf(seat), undefined, "another model's stops are not its own")
  } finally { seat.dispose() }
  assert.equal(notify, undefined)
})

test("roles that name no serving seat answer with a seat that no model serves, and unread roles answer nothing", async () => {
  let view: RoleAssignmentView | undefined
  let notify = () => {}
  const seat = createSeatReading({
    connection: { query: runtimeQuery({}) }, sessionId: "chat", slot: () => ({ kind: "role", roleId: "chat" }), changed() {},
    roles: { get: () => view, subscribe: (_id, listener) => { notify = () => listener(view); return () => {} } },
  })
  try {
    seat.show(true)
    assert.equal(seat.seat.kind, "reading")
    view = { assignments: {} }
    notify()
    assert.deepEqual(shown(seat), { seatSlot: { kind: "role", roleId: "chat" }, seatSessionId: "chat" })
    assert.deepEqual(stopsOf(seat), [])
  } finally { seat.dispose() }
})
