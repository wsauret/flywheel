import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { DebugLog } from "../../../../../../src/infra/diagnostics/debug-log"
import { openContainedDirectory } from "../../../../../../src/infra/platform/files/descriptor-directory"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths"
import { buildSessionContentManifest, planSessionContent, type SessionContentNodeRow } from "../../../../../../src/infra/substrate/session-content"
import { CONTENT_HOLD_IN_FLIGHT_KIND } from "../../../../../../src/infra/substrate/content-lifetime/content-holds"
import type { EventStoreAppend } from "../../../../../../src/infra/substrate/store/event-store-types"
import { createRuntimeEventStore, type RuntimeEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store"
import { admitStagedContentSweep, removeStagedContentStep, sweepStagedContent, type StagedContentWriter } from "../../../../../../src/orchestration/session/persistence/storage/staged-content-sweep"
import { acquireProjectStateGeneration, type SharedProjectStateLease } from "../../../../../../src/orchestration/workspace-state/project-state-lease"
import { temporaryDirectories } from "../../../../../helpers/directories"
import { contentForms, DAMAGED_CONTENT, storeFrames } from "../../../../../helpers/stored-content"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()
let projectRoot: string
let dbPath: string
let lease: SharedProjectStateLease
let store: RuntimeEventStore

beforeEach(() => {
  projectRoot = temporaryDirectory("staged-content-sweep-")
  dbPath = resolveEventStoreDbFile(projectStateDir(projectRoot))
  lease = openGeneration().downgrade()
  store = createRuntimeEventStore(dbPath)
})
afterEach(async () => {
  await store.close()
  lease.release()
})

const openGeneration = () => acquireProjectStateGeneration(openContainedDirectory(projectRoot, [".flywheel"]))

/** The writer of a store whose executor generation 2 is served. */
function writer(overrides: Partial<StagedContentWriter> = {}): StagedContentWriter {
  return {
    liveContentStagers: async () => admitStagedContentSweep(dbPath, lease.ifSoleOwner) ? { open: store.openId, generations: [2] } : null,
    removeStagedContentStep: async (nodes) => removeStagedContentStep(dbPath, nodes),
    ...overrides,
  }
}
const sweep = (by = writer(), signal = new AbortController().signal) => sweepStagedContent(dbPath, by, signal)
const stage = (nodes: readonly SessionContentNodeRow[], stagingGeneration?: number, sessionId = "s") =>
  store.writerLane.appendWriteItem({ sessionId, events: [], sessionContentNodes: nodes, ...(stagingGeneration === undefined ? {} : { stagingGeneration }) })
const isStored = (nodes: readonly SessionContentNodeRow[], sessionId = "s") => nodes.map(({ sha256 }) => store.readSessionContentNode?.(sessionId, sha256) != null)
const all = (nodes: readonly SessionContentNodeRow[]) => nodes.map(() => true)
const none = (nodes: readonly SessionContentNodeRow[]) => nodes.map(() => false)
const holdCount = () => store.readInFlight("s", CONTENT_HOLD_IN_FLIGHT_KIND).length
const longText = (label: string) => Array.from({ length: 30_000 }, (_, index) => `${label}${index}`).join(" ")
const naming = (reference: ReturnType<typeof planSessionContent>["reference"]): EventStoreAppend => ({
  aggregateId: "session:s", sessionId: "s", type: "test.fact", version: 1, actor: "flywheel", timestamp: 1,
  payload: { part: { type: "image_reference", mediaType: "image/png", content: reference } },
})

function recordedSweeps() {
  const payloads: unknown[] = []
  const spy = spyOn(DebugLog, "record").mockImplementation((input) => { if (input.type === "event_store.staged_content.swept") payloads.push(input.payload) })
  return { payloads, [Symbol.dispose]: () => { spy.mockRestore() } }
}

describe("the sweep of staged content", () => {
  test("removes what a closed generation or an ended open staged and nothing names, and writes one record", async () => {
    using recorded = recordedSweeps()
    const closed = planSessionContent(longText("closed")).nodes
    const live = planSessionContent(longText("live")).nodes
    const own = planSessionContent("staged by the state Worker itself").nodes
    const ended = planSessionContent("staged before the store was opened again").nodes
    const elsewhere = planSessionContent("in another session").nodes
    await stage(ended)
    await store.close()
    store = createRuntimeEventStore(dbPath)
    await stage(closed, 1)
    await stage(elsewhere, 1, "other")
    await stage(live, 2)
    await stage(own)

    const removed = await sweep()

    const gone = [...closed, ...ended, ...elsewhere]
    expect(removed).toEqual({ nodes: gone.length, bytes: gone.reduce((sum, { node }) => sum + Buffer.byteLength(JSON.stringify(node)), 0) })
    expect([...isStored(closed), ...isStored(ended), ...isStored(elsewhere, "other")]).toEqual(none(gone))
    expect(isStored([...live, ...own])).toEqual(all([...live, ...own]))
    expect(holdCount()).toBe(live.length + own.length)
    expect(recorded.payloads).toEqual([expect.objectContaining({ ...removed, sessions: 2, complete: true })])

    expect(await sweep()).toEqual({ nodes: 0, bytes: 0 })
    expect(recorded.payloads).toHaveLength(1)
  })

  test.each(["text", "blob"])("keeps what an in-flight cell or live staged content reaches through other held nodes that are stored as %s", async (form) => {
    // As a file-mutation plan: a cell names a manifest, whose records name the tree of each item.
    const item = planSessionContent(longText("item"))
    const plan: SessionContentNodeRow[] = [...item.nodes]
    const manifest = await buildSessionContentManifest([JSON.stringify(item.reference)], async (rows) => { plan.push(...rows) })
    const named = planSessionContent(longText("live parent"))
    const unnamed = planSessionContent("neither").nodes
    await stage([...plan, ...named.nodes.slice(0, -1), ...unnamed], 1)
    await stage(named.nodes.slice(-1), 2)
    await store.putInFlight("s", "file.mutation", "operation", { plan: manifest })
    {
      using db = new Database(dbPath)
      if (form === "blob") storeFrames(db)
      expect(new Set(contentForms(db).map((row) => row.form))).toEqual(new Set([form]))
    }

    expect((await sweep()).nodes).toBe(unnamed.length)
    expect(isStored([...plan, ...named.nodes])).toEqual(all([...plan, ...named.nodes]))

    // The operation settled without naming its plan, and the live generation ended.
    await store.dropInFlight("s", "file.mutation", "operation")
    await sweep(writer({ liveContentStagers: async () => ({ open: store.openId, generations: [3] }) }))
    expect(isStored([...plan, ...named.nodes])).toEqual(none([...plan, ...named.nodes]))
  })

  test.each(DAMAGED_CONTENT)("over a named index that holds %s removes no node of its session, and an unnamed one blocks nothing", async (_name, damaged) => {
    using recorded = recordedSweeps()
    const named = planSessionContent(longText("named by a cell"))
    const unnamed = planSessionContent(longText("unnamed"))
    const kept = [...named.nodes, ...unnamed.nodes].map(({ sha256 }) => sha256)
    await stage([...named.nodes, ...unnamed.nodes], 1)
    await stage(unnamed.nodes, 1, "other")
    await store.putInFlight("s", "file.mutation", "operation", { plan: named.reference })
    using db = new Database(dbPath)
    const damage = db.query("update tool_content set content = ? where session_id = ? and sha256 = ?")
    damage.run(damaged, "s", named.reference.root)
    damage.run(damaged, "other", unnamed.reference.root)

    expect((await sweep()).nodes).toBe(unnamed.nodes.length)
    expect(contentForms(db).map(({ sha256 }) => sha256).sort()).toEqual(kept.sort())
    expect(recorded.payloads).toEqual([expect.objectContaining({ nodes: unnamed.nodes.length, sessions: 1, damagedSessions: 1, complete: true })])

    // Nothing names the damaged index any more, so what it held is in no doubt.
    await store.dropInFlight("s", "file.mutation", "operation")
    expect((await sweep()).nodes).toBe(kept.length)
    expect(contentForms(db)).toEqual([])
  })

  test("keeps content that was staged again or proven after the plan, and records only the sessions that lost content", async () => {
    using recorded = recordedSweeps()
    const elsewhere = planSessionContent("staged again in another session").nodes
    await stage(elsewhere, 1, "other")
    const renewed = planSessionContent("staged again").nodes
    const proven = planSessionContent(longText("proven"))
    const gone = planSessionContent("gone").nodes
    await stage([...renewed, ...proven.nodes, ...gone], 1)
    const planned = new Map<string | undefined, number>()
    const removed = await sweep(writer({
      async removeStagedContentStep(nodes) {
        const sessionId = nodes[0]?.sessionId
        if (!planned.has(sessionId)) {
          planned.set(sessionId, nodes.length)
          if (sessionId === "other") await stage(elsewhere, 2, "other")
          else {
            await stage(renewed, 2)
            await store.append(naming(proven.reference))
          }
        }
        return removeStagedContentStep(dbPath, nodes)
      },
    }))
    expect(planned.get("s")).toBe(renewed.length + proven.nodes.length + gone.length)
    expect(planned.get("other")).toBe(elsewhere.length)
    expect(removed.nodes).toBe(gone.length)
    expect(isStored([...renewed, ...proven.nodes])).toEqual(all([...renewed, ...proven.nodes]))
    expect(isStored(elsewhere, "other")).toEqual(all(elsewhere))
    expect(recorded.payloads).toEqual([expect.objectContaining({ ...removed, sessions: 1, complete: true })])
  })

  test.each([
    { cut: "withdrawn", end: (withdrawal: AbortController) => { withdrawal.abort() }, nodes: 2 },
    { cut: "failed", end: () => { throw new Error("disk I/O error") }, nodes: 1 },
  ])("one step stops at its time, and a $cut sweep takes no further step and records what it removed", async ({ end, nodes: removed }) => {
    using recorded = recordedSweeps()
    const nodes = Array.from({ length: 5 }, (_, index) => planSessionContent(`piece ${index}`).nodes).flat()
    await stage(nodes, 1)
    const withdrawal = new AbortController()
    let steps = 0
    const swept = sweep(writer({
      async removeStagedContentStep(planned) {
        steps += 1
        if (steps === 2) end(withdrawal)
        return removeStagedContentStep(dbPath, planned, 0)
      },
    }), withdrawal.signal)
    await expect(swept).rejects.toThrow()
    expect(steps).toBe(2)
    expect(isStored(nodes).filter(Boolean)).toHaveLength(nodes.length - removed)
    expect(recorded.payloads).toEqual([expect.objectContaining({ nodes: removed, sessions: 1, complete: false })])
  })

  test("removes nothing while another process has the store open, because its staged content looks ended", async () => {
    const theirs = planSessionContent("staged by a headless run").nodes
    const theirLease = openGeneration().downgrade()
    const peer = createRuntimeEventStore(dbPath)
    try {
      await peer.stageSessionContentNodes("s", theirs)
      expect(await sweep()).toEqual({ nodes: 0, bytes: 0 })
      expect(isStored(theirs)).toEqual(all(theirs))
      expect(holdCount()).toBe(theirs.length)
    } finally {
      await peer.close()
      theirLease.release()
    }
    expect((await sweep()).nodes).toBe(theirs.length)
  })

  // A release without holds appends facts that name held content and keeps the hold, for example when it
  // recovers a turn that this build left. Compatibility: last written by v0.1.7.
  test("drops the holds of a store that a build without holds opened, one page in each run, and keeps their content", async () => {
    const { nodes } = planSessionContent(longText("named by the older build"))
    await stage(nodes, 1)
    const openAsOlderBuild = () => {
      using older = new Database(dbPath)
      older.exec("create index if not exists in_flight_entry_profile_idx on in_flight(kind, json_extract(case when json_valid(payload) then payload else '{}' end, '$.entry.profileId'))")
    }
    const isMarked = () => {
      using db = new Database(dbPath, { readonly: true })
      return db.query("select 1 from sqlite_schema where name = 'in_flight_entry_profile_idx'").get() !== null
    }
    openAsOlderBuild()
    // Another owner, or a start that holds the gate, can be a build without holds that does not mark the store again.
    for (const own of [() => openGeneration().downgrade(), openGeneration]) {
      const other = own()
      expect(await sweep()).toEqual({ nodes: 0, bytes: 0 })
      other.release()
      expect(isMarked()).toBe(true)
      expect(holdCount()).toBe(nodes.length)
    }

    // Every hold of the store is still untrusted after a run that dropped some of them.
    const manyHolds = nodes.length + 6_000
    using raw = new Database(dbPath)
    raw.query("with recursive n(i) as (select 1 union all select i + 1 from n where i < 6000) insert into in_flight select 's', ?, printf('%064x', i), (select payload from in_flight where kind = ?1 limit 1) from n").run(CONTENT_HOLD_IN_FLIGHT_KIND)
    expect(await sweep()).toEqual({ nodes: 0, bytes: 0 })
    expect(holdCount()).toBeGreaterThan(0)
    expect(holdCount()).toBeLessThan(manyHolds)
    expect(isMarked()).toBe(true)
    expect(isStored(nodes)).toEqual(all(nodes))

    expect(await sweep()).toEqual({ nodes: 0, bytes: 0 })
    expect(holdCount()).toBe(0)
    expect(isMarked()).toBe(false)
    expect(isStored(nodes)).toEqual(all(nodes))

    const later = planSessionContent("staged after that").nodes
    await stage(later, 1)
    // The older build opens the store between the plan and the step.
    await sweep(writer({
      async removeStagedContentStep(planned) {
        openAsOlderBuild()
        return removeStagedContentStep(dbPath, planned)
      },
    }))
    expect(isStored(later)).toEqual(all(later))
  })
})
