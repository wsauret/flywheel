import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { join } from "node:path"
import { buildSessionContent, planSessionContent, type SessionContentNodeRow, type StageSessionContentNodes } from "../../../../../src/infra/substrate/session-content"
import { buildMutationDiffEvidence } from "../../../../../src/infra/substrate/file-mutations/mutation-diff-evidence"
import { buildMutationFileEvidence } from "../../../../../src/infra/substrate/file-mutations/mutation-evidence"
import { CONTENT_HOLD_IN_FLIGHT_KIND } from "../../../../../src/infra/substrate/content-lifetime/content-holds"
import type { EventStoreAppend, LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createSqliteEventInserter } from "../../../../../src/infra/substrate/store/sqlite-event-store-core"
import { temporaryDirectories } from "../../../../helpers/directories"

const temporaryDirectory = temporaryDirectories()
let store: LocalSqliteEventStore

beforeEach(() => { store = createSqliteEventStore(join(temporaryDirectory("content-holds-"), "events.sqlite")) })
afterEach(() => { store.close() })

const stage: StageSessionContentNodes = async (nodes) => { store.stageSessionContentNodes("s", nodes) }
const holds = () => store.readInFlight("s", CONTENT_HOLD_IN_FLIGHT_KIND)
const heldHashes = () => holds().map(({ key }) => key).sort()
const hashesOf = (nodes: readonly SessionContentNodeRow[]) => nodes.map(({ sha256 }) => sha256).sort()
/** Distinct text of several nodes and their index. */
const longText = (label: string) => Array.from({ length: 30_000 }, (_, index) => `${label}${index}`).join(" ")

function fact(type: string, version: number, payload: EventStoreAppend["payload"], extra: Partial<EventStoreAppend> = {}): EventStoreAppend {
  return { aggregateId: "session:s", sessionId: "s", type, version, actor: "flywheel", timestamp: 1, payload, ...extra }
}
const imageOf = (reference: ReturnType<typeof planSessionContent>["reference"]) => ({ type: "image_reference", mediaType: "image/png", content: reference })

describe("content holds", () => {
  test("staging stores each node and its hold in one commit, stamped with the open and the generation", () => {
    const { nodes } = planSessionContent(longText("a"))
    store.commitItems([{ sessionId: "s", events: [], sessionContentNodes: nodes, stagingGeneration: 7 }])
    expect(heldHashes()).toEqual(hashesOf(nodes))
    const stamps = holds().map(({ payload }) => payload)
    expect(stamps.every(({ open, generation }) => typeof open === "string" && open === stamps[0]?.open && generation === 7)).toBe(true)

    // The index is refused because its last child is not there, so neither the leaves nor their holds stay.
    const refused = planSessionContent(longText("b")).nodes
    expect(() => store.stageSessionContentNodes("s", refused.toSpliced(-2, 1))).toThrow("unavailable")
    expect(heldHashes()).toEqual(hashesOf(nodes))
    expect(store.readSessionContentNode?.("s", refused[0]!.sha256)).toBeNull()
  })

  test.each<[string, () => Promise<EventStoreAppend>]>([
    ["an image of any fact", async () => fact("test.fact", 1, { part: imageOf(await buildSessionContent(longText("image"), stage)) })],
    ["a tool result", async () => fact("tool.result.recorded", 4, { toolUseId: "t", outcome: "ok", details: { mutationEvidence: await evidence() } })],
    ["a command output", async () => fact("tool.execution_output.recorded", 4, { toolUseId: "t", output: "", mutationEvidence: await evidence() })],
    ["a review notice in a chat", async () => fact("chat.entries.appended", 7, { conversationId: "c", entries: [{ kind: "message", message: { kind: "system", content: "Saved", mutationEvidence: await evidence() } }] })],
    ["a settled file change", async () => fact("file.artifact.recorded", 1, { artifactKind: "mutation_diff", evidence: await buildMutationFileEvidence({
      mutationId: "m", path: "/a", displayPath: "a", before: { kind: "absent" }, after: { kind: "text", text: "one\n" },
    }, stage) })],
  ])("the append of %s retires the hold of every node that it names, and no other", async (_name, build) => {
    const other = planSessionContent("staged by another operation").nodes
    store.stageSessionContentNodes("s", other)
    const append = await build()
    expect(heldHashes().length).toBeGreaterThan(other.length)
    store.append(append)
    expect(heldHashes()).toEqual(hashesOf(other))
  })

  async function evidence() {
    const file = { path: "a", change: "modified" as const, unifiedDiff: "@@ -1 +1 @@\n-one\n+two\n" }
    return buildMutationDiffEvidence({ version: 1, files: [file], omissions: [] }, "m", stage)
  }

  test("a refused append keeps the holds of the nodes that it names", async () => {
    const reference = await buildSessionContent(longText("a"), stage)
    const held = heldHashes()
    const missing = planSessionContent("never staged").reference
    expect(() => store.append(fact("test.fact", 1, { parts: [imageOf(reference), imageOf(missing)] }))).toThrow("unavailable")
    expect(heldHashes()).toEqual(held)
  })

  test("content that its fact carries has no hold, and loses the hold that an earlier staging gave it", () => {
    const { reference, nodes } = planSessionContent(longText("a"))
    store.stageSessionContentNodes("s", nodes.slice(0, 1))
    expect(holds()).toHaveLength(1)
    // The fact names the tree at no place that the writer proves, as a migrated fact can.
    store.append(fact("test.fact", 1, { note: reference.sha256 }, { sessionContentNodes: nodes }))
    expect(holds()).toEqual([])
    expect(store.provenContentNodes("s", hashesOf(nodes))).toHaveLength(nodes.length)
  })

  test("a tool text with the bytes of a staged node retires its hold", () => {
    const row = planSessionContent("text").nodes[0]!
    store.stageSessionContentNodes("s", [row])
    const content = JSON.stringify(row.node)
    const bytes = Buffer.byteLength(content)
    store.append(fact("tool.execution_output.recorded", 4, { toolUseId: "t", output: { sha256: row.sha256, bytes, preview: "" } }, { contentRows: [{ sha256: row.sha256, content, bytes }] }))
    expect(holds()).toEqual([])
  })

  test("an in-flight cell that names content keeps its holds", async () => {
    const reference = await buildSessionContent(longText("a"), stage)
    const held = heldHashes()
    store.putInFlight("s", "queued-input", "one", { attachments: [imageOf(reference)] })
    store.swapInFlight("s", "queued-input", "two", null, { attachments: [imageOf(reference)] })
    store.append(fact("test.fact", 1, {}, { inFlight: [{ op: "put", kind: "queued-input", key: "three", payload: { attachments: [imageOf(reference)] } }] }))
    expect(heldHashes()).toEqual(held)
  })

  test("staging held content again renews its hold, and proven content stays without one", () => {
    const { reference, nodes } = planSessionContent(longText("a"))
    const stageAs = (stagingGeneration: number) => store.commitItems([{ sessionId: "s", events: [], sessionContentNodes: nodes, stagingGeneration }])
    stageAs(1)
    expect(store.provenContentNodes("s", hashesOf(nodes))).toEqual([])
    stageAs(2)
    expect(holds().map(({ payload }) => payload.generation)).toEqual(nodes.map(() => 2))

    store.append(fact("test.fact", 1, { part: imageOf(reference) }))
    stageAs(3)
    expect(holds()).toEqual([])
    expect(store.provenContentNodes("s", [...hashesOf(nodes), "f".repeat(64)]).toSorted()).toEqual(hashesOf(nodes))
  })
})

/** Counts the work of each statement that `db.query` returns from now on, also one that is first prepared later:
 *  every execution, and every row that `all` or `iterate` returns, because one execution can read every hold.
 *  The counters sit on the objects of this database. A spy on the prototype counts nothing when an earlier test
 *  file already ran a statement in the same process. */
function countStatementWork(db: Database) {
  const work = { total: 0 }
  const watched = new Set<unknown>()
  const query = db.query.bind(db)
  db.query = <Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) => {
    const statement = query<Row, Params>(sql)
    // The database returns the same object each time for the same text.
    if (watched.has(statement)) return statement
    watched.add(statement)
    const { get, run, all, iterate } = statement
    statement.get = (...params) => {
      work.total += 1
      return get.apply(statement, params)
    }
    statement.run = (...params) => {
      work.total += 1
      return run.apply(statement, params)
    }
    statement.all = (...params) => {
      const rows = all.apply(statement, params)
      work.total += 1 + rows.length
      return rows
    }
    statement.iterate = function* (...params) {
      work.total += 1
      for (const row of iterate.apply(statement, params)) {
        work.total += 1
        yield row
      }
    }
    return statement
  }
  return work
}

test("an append does as much statement work as its own proof needs, for any number of holds and any history", () => {
  const { reference, nodes } = planSessionContent(longText("a"))
  /** The statement work of one proving append beside `others` held nodes and facts. */
  function workBeside(others: number): number {
    using db = new Database(":memory:")
    const work = countStatementWork(db)
    const inserter = createSqliteEventInserter(db)
    for (let index = 0; index < others; index += 1) {
      inserter.stageSessionContentNodes("s", planSessionContent(`other ${index}`).nodes)
      inserter.insertEventRows([{ ...fact("test.fact", 1, { index }), id: `other-${index}` }])
    }
    inserter.stageSessionContentNodes("s", nodes)
    const before = work.total
    inserter.insertEventRows([{ ...fact("test.fact", 1, { part: imageOf(reference) }), id: "proving" }])
    const appendWork = work.total - before
    expect(db.query("select count(*) as n from in_flight").get()).toEqual({ n: others })
    return appendWork
  }
  const alone = workBeside(0)
  expect(alone).toBeGreaterThan(nodes.length)
  expect(workBeside(300)).toBe(alone)
})
