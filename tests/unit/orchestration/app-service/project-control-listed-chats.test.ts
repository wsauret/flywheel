import { describe, expect, test } from "bun:test"
import { createProjectControlClient, type ProjectControlExecutor } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import type { ListedChatsOptions } from "../../../../src/orchestration/app-service/projections/catalog/listed-chats.js"
import { projectSessionCatalogRow } from "../../../../src/orchestration/session/control/session-catalog-row.js"
import { statusCursor, type StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { sessionCursor } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { SessionCatalogRow } from "../../../../src/protocol/runtime/app-service-types.js"
import { interleavings } from "../../../helpers/interleavings.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { statusView } from "../../../helpers/runtime-views.js"
import { readyCatalogRow } from "../../../helpers/session-catalog.js"
import { countStateRequests } from "../../../helpers/state-requests.js"
import { durableRow } from "./_frontend-projection-fixtures.js"
import { fixture, privateExecutor } from "./_project-control-client-fixture.js"

const flush = () => Bun.sleep(0)

function followed(count = 2, statuses?: () => Promise<ReadonlyMap<string, StatusView>>) {
  const executor = privateExecutor()
  let repair: (() => Promise<void>) | undefined
  let reset: (() => void) | undefined
  const calls: string[] = []
  const port: ProjectControlExecutor = {
    ...executor.client,
    query: runtimeQuery({
      snapshot: async () => { calls.push("snapshot"); return { snapshotPosition: 1, rows: [...f.metadata.values()].flatMap((metadata) => { const row = projectSessionCatalogRow(metadata); return row.kind === "chat" ? [row] : [] }), errors: [], activeRuntimeCount: 0, projectRoot: "/workspace", projectShell: "Bash", runtimeVersion: "test", runtimeBuildId: null, chatDefault: { kind: "none" }, executor: { kind: "serving" }, service: { kind: "serving" } } },
      statusSnapshot: async (request) => { calls.push("statusSnapshot"); const views = await statuses?.(); return { snapshotPosition: 1, views: request.sessionIds.map((sessionId) => ({ sessionId, view: views?.get(sessionId) ?? null })) } },
    }),
    dispatch: async () => { throw new Error("the feed asks the executor for nothing") },
    onOutputGap(listener) { repair = listener; return () => {} },
  }
  const f = fixture(port)
  for (let index = 0; index < count; index += 1) f.metadata.set(`chat-${index}`, durableRow(`chat-${index}`, { label: `Chat ${index}` }))
  const attached: boolean[] = []
  const counter = countStateRequests({ capturePosition: f.options.state.capturePosition, readPage: f.options.state.readPage, readSlice: f.options.state.readSlice })
  const listings = countStateRequests(f.options.state.sessions)
  const client = createProjectControlClient({
    ...f.options, state: { ...f.options.state, ...counter.reader, capturePosition: counter.reader.capturePosition, readPage: counter.reader.readPage, readSlice: counter.reader.readSlice, sessions: listings.reader },
    onPublicSubscriptionChange: (active) => { attached.push(active) },
    onExecutionReset(listener) { reset = listener; return () => {} },
  })
  const publish = async (sessionId: string, status: StatusView | null) => {
    executor.bus.publish({ cursor: statusCursor(sessionId), payload: status === null ? { kind: "status.removed" } : { kind: "status.updated", status } })
    await executor.bus.drain()
  }
  const publishRow = async (row: SessionCatalogRow) => {
    executor.bus.publish({ cursor: sessionCursor(row.id), payload: { kind: "session.updated", row } })
    await executor.bus.drain()
  }
  const store = (sessionId: string, type: string, payload: { readonly [field: string]: unknown }): StoredFact => {
    const position = (f.facts.at(-1)?.position ?? 0) + 1
    const fact: StoredFact = { id: `f${position}`, position, seq: position, aggregateId: `session:${sessionId}`, sessionId, type, version: type.startsWith("agent_input") ? 3 : 1, actor: type.startsWith("agent_input") ? "agent" : "flywheel", timestamp: position, payload }
    f.facts.push(fact)
    f.stored.emit([fact])
    return fact
  }
  return {
    f, client, attached, calls, publish, publishRow, store,
    follow(options: Partial<ListedChatsOptions> = {}) {
      const changed: string[][] = []
      const listed = client.followListedChats({ announceAfter: undefined, changed: (ids) => { changed.push([...ids]) }, ...options })
      return { listed, changed, working: () => listed.rows().filter((row) => row.working).map((row) => row.id) }
    },
    takeReads: () => [...counter.take(), ...listings.take()],
    repair: () => repair?.(), reset: () => reset?.(),
    async close() { await client.close(); await executor.bus.clear() },
  }
}

describe("the listed chats of an open project", () => {
  test("follow status, title, question, and stop, with no client attached and no call to the executor", async () => {
    const h = followed()
    const { listed, changed } = h.follow()
    try {
      await listed.load()
      expect(listed.rows().map((row) => [row.id, row.title, row.working])).toEqual([["chat-0", "Chat 0", false], ["chat-1", "Chat 1", false]])
      await h.publish("chat-0", statusView("generating"))
      expect(listed.row("chat-0")).toMatchObject({ working: true })
      await h.publish("chat-0", statusView("idle"))
      expect(listed.row("chat-0")).toMatchObject({ working: false })
      await h.publishRow({ ...readyCatalogRow("chat-0", "Chat 0"), admittedActions: ["chat.interrupt", "chat.resume"] })
      expect(listed.row("chat-0")).toMatchObject({ working: false, control: "resume" })
      // The row still admits both while the resumed turn has recorded no reply.
      await h.publish("chat-0", statusView("generating"))
      expect(listed.row("chat-0")).toMatchObject({ working: true, control: "interrupt" })
      await h.publish("chat-0", { ...statusView("idle"), waitingOnBackgroundWork: true, workingChildCount: 1 })
      expect(listed.row("chat-0")).toMatchObject({ working: true, control: "interrupt" })
      // The person interrupts the wait, and its agent works on.
      await h.publish("chat-0", { ...statusView("idle"), workingChildCount: 1 })
      expect(listed.row("chat-0")).toMatchObject({ working: true, control: "resume" })
      await h.publishRow({ ...readyCatalogRow("chat-0", "Chat 0"), admittedActions: ["chat.interrupt"] })
      // A row that no detail read filled cannot say that the turn can resume, and it never offers a wrong Interrupt.
      expect(listed.row("chat-0")).toMatchObject({ working: true })
      expect(listed.row("chat-0")).not.toHaveProperty("control")
      await h.publish("chat-0", statusView("idle"))
      expect(listed.row("chat-0")).not.toHaveProperty("control")
      h.f.metadata.set("chat-1", durableRow("chat-1", { label: "Renamed" }))
      h.f.notify({ kind: "changed", sessionIds: ["chat-1"] })
      await flush()
      expect(listed.row("chat-1")).toMatchObject({ title: "Renamed" })
      h.store("chat-1", "agent_input.requested", { interactionId: "q", conversationId: "c", toolUseId: "q", request: [{ question: "Go?", choices: [{ kind: "option", choiceId: "y", label: "Yes" }], multiSelect: false }] })
      await flush()
      expect(listed.row("chat-1")).toMatchObject({ question: { line: "Go?" } })
      h.store("chat-0", "chat.turn.started", { conversationId: "c" })
      h.store("chat-0", "chat.turn.stopped", { conversationId: "c", ending: { kind: "completed" }, finalEntryId: "a", firstLine: "Done." })
      expect(listed.row("chat-0")).toMatchObject({ stopped: { stopKey: "a", firstLine: "Done." }, announcedStop: "a" })
      h.f.notify({ kind: "deleted", sessionId: "chat-0" })
      await flush()
      expect(listed.row("chat-0")).toBeUndefined()
      expect(new Set(changed.flat())).toEqual(new Set(["chat-0", "chat-1"]))
      expect(h.attached).toEqual([])
      expect(h.calls).toEqual([])
      expect(h.f.failures).toEqual([])
    } finally {
      await h.close()
    }
  })

  // The account feed, each open Projects view, and the count before an act on a project follow the same open project.
  for (const steps of interleavings([["feed", "join"], ["feed", "release"]], [["view", "join"], ["view", "release"]])) {
    test(`only current followers hear each change: ${steps.map((step) => step.join(" ")).join(", ")}`, async () => {
      const h = followed()
      const active = new Map<string, ReturnType<typeof h.follow>>()
      const heard: string[][] = []
      const check = (id: string) => {
        expect(heard.splice(0).sort()).toEqual([...active.keys()].sort().map((who) => [who, id]))
      }
      try {
        for (const [index, [who, action]] of steps.entries()) {
          if (action === "join") {
            const follower = h.follow({ changed: (ids) => { heard.push([who, ...ids]) } })
            active.set(who, follower)
            await follower.listed.load()
            heard.length = 0
          } else {
            active.get(who)!.listed.release()
            active.delete(who)
          }
          await h.publish("chat-0", statusView(index % 2 === 0 ? "generating" : "idle"))
          check("chat-0")
          const label = `Renamed ${index}`
          h.f.metadata.set("chat-1", durableRow("chat-1", { label }))
          h.f.notify({ kind: "changed", sessionIds: ["chat-1"] })
          await flush()
          check("chat-1")
          for (const { listed } of active.values()) expect(listed.row("chat-1")).toMatchObject({ title: label })
        }
      } finally {
        await h.close()
      }
    })
  }

  // The project state sends the stored fact and the change of the catalog as two messages. A row
  // between them would file the chat by its creation, and a cursor on it would lose its neighbour.
  test("a deleted chat leaves in one step, also while the catalog still lists it", async () => {
    const h = followed()
    const { listed, changed } = h.follow()
    try {
      await listed.load()
      h.store("chat-0", "chat.turn.started", { conversationId: "c" })
      h.store("chat-0", "chat.turn.stopped", { conversationId: "c", ending: { kind: "completed" }, finalEntryId: "a", firstLine: "Done." })
      changed.length = 0
      h.store("chat-0", "session.deleted", {})
      expect(changed.flat()).toEqual(["chat-0"])
      expect(listed.row("chat-0")).toBeUndefined()
      expect(listed.rows().map((row) => row.id)).toEqual(["chat-1"])
      h.f.notify({ kind: "deleted", sessionId: "chat-0" })
      await flush()
      expect(listed.row("chat-0")).toBeUndefined()
      expect(h.f.failures).toEqual([])
    } finally {
      await h.close()
    }
  })

  test("a status names its chat only when it starts or ends the chat's work", async () => {
    const h = followed()
    const { listed, changed } = h.follow()
    try {
      await listed.load()
      const named: string[][] = []
      for (const status of ["idle", "generating", "thinking", "executing_tools", "idle", null, "generating", null] as const) {
        changed.length = 0
        await h.publish("chat-0", status === null ? null : statusView(status))
        named.push([`${status}`, ...changed.flat()])
      }
      expect(named).toEqual([["idle"], ["generating", "chat-0"], ["thinking"], ["executing_tools"], ["idle", "chat-0"], ["null"], ["generating", "chat-0"], ["null", "chat-0"]])
    } finally {
      await h.close()
    }
  })

  test("the changed lines name their chat with each edit, and the usage of a chat that works only with the end of its work", async () => {
    const h = followed()
    const { listed, changed } = h.follow()
    const usage = { totalCost: 1.25, totalBilledCost: 0.5, priceUnavailable: false, contextPercent: 12, durationMs: 9000 }
    const publish = async (totalTokens: number, added: number) => {
      changed.length = 0
      const row = readyCatalogRow("chat-0", "Chat 0", { totalTokens, diffStats: { added, modified: 0, removed: 0 } })
      await h.publishRow(row)
      return changed.flat()
    }
    try {
      await listed.load()
      expect(listed.row("chat-0")).not.toHaveProperty("usage")
      expect(await publish(500, 1)).toEqual(["chat-0"])
      expect(listed.row("chat-0")).toMatchObject({ diffStats: { added: 1, modified: 0, removed: 0 }, usage: { ...usage, totalTokens: 500 } })
      expect(listed.row("chat-0")?.usage).not.toHaveProperty("totalsUpdating")
      await h.publish("chat-0", statusView("generating"))
      expect(listed.row("chat-0")?.usage).toEqual({ ...usage, totalsUpdating: true, totalTokens: 500 })
      expect(await publish(600, 1)).toEqual([])
      expect(await publish(700, 2)).toEqual(["chat-0"])
      expect(await publish(800, 2)).toEqual([])
      changed.length = 0
      await h.publish("chat-0", statusView("idle"))
      expect(changed.flat()).toEqual(["chat-0"])
      expect(listed.row("chat-0")).toMatchObject({ diffStats: { added: 2, modified: 0, removed: 0 } })
      expect(listed.row("chat-0")?.usage).toEqual({ ...usage, totalTokens: 800 })
      expect(await publish(900, 2)).toEqual(["chat-0"])
    } finally {
      await h.close()
    }
  })

  test("a generation reset ends all work, and a repaired gap reads it again unless a newer status arrived meanwhile", async () => {
    const gate = Promise.withResolvers<void>()
    const h = followed(3, async () => {
      await gate.promise
      return new Map([["chat-0", statusView("generating")], ["chat-1", statusView("generating")], ["chat-2", statusView("generating")]])
    })
    const { listed, working } = h.follow()
    try {
      await listed.load()
      await h.publish("chat-0", statusView("generating"))
      h.reset()
      expect(working()).toEqual([])
      const repaired = h.repair()
      await flush()
      // Both arrive while the repair reads statuses that are older than them.
      await h.publish("chat-1", statusView("idle"))
      await h.publish("chat-2", null)
      gate.resolve()
      await repaired
      expect(working()).toEqual(["chat-0"])
    } finally {
      await h.close()
    }
  })

  test("one change names one chat and reads as much whatever the number of chats, and nothing is told after the release", async () => {
    const costs = await Promise.all([3, 80].map(async (count) => {
      const h = followed(count)
      const { listed, changed } = h.follow()
      try {
        await listed.load()
        h.takeReads()
        changed.length = 0
        await h.publish("chat-1", statusView("generating"))
        h.store("chat-1", "chat.turn.started", { conversationId: "c" })
        await flush()
        const row = readyCatalogRow("chat-1", "Chat 1")
        await h.publishRow({ ...row, step: "Build" })
        expect(listed.row(row.id)?.step).toBe("Build")
        const next = { ...row, step: "Run tests" }
        await h.publishRow(next)
        expect(listed.row(row.id)?.step).toBe("Run tests")
        await h.publishRow({ ...next, notices: [{ id: "error", scope: "session", presentation: "transcript.unavailable", severity: "error", title: "Error", message: "/private/path", startedAt: 1, updatedAt: 1 }] })
        expect(listed.row(row.id)?.error).toBe(true)
        expect(JSON.stringify(listed.row(row.id))).not.toContain("/private/path")
        await h.publishRow(next)
        expect(listed.row(row.id)?.error).toBeUndefined()
        const cost = { reads: h.takeReads().length, named: changed.flat() }
        listed.release()
        changed.length = 0
        await h.publish("chat-1", statusView("idle"))
        expect(listed.row(row.id)?.step).toBeUndefined()
        h.store("chat-1", "chat.turn.stopped", { conversationId: "c", ending: { kind: "completed" }, finalEntryId: "a" })
        return { ...cost, afterRelease: changed.length }
      } finally {
        await h.close()
      }
    }))
    expect(costs[0]).toEqual({ reads: 0, named: Array.from({ length: 6 }, () => "chat-1"), afterRelease: 0 })
    expect(costs[1]).toEqual(costs[0])
  })
})
