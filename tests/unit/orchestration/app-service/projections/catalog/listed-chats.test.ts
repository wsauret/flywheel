import { describe, expect, test } from "bun:test"
import { createListedChats } from "../../../../../../src/orchestration/app-service/projections/catalog/listed-chats.js"
import { createUnreadChatsProjection } from "../../../../../../src/orchestration/app-service/projections/unread-chats-projection.js"
import { asAsyncEventReadSurface, type StoredFact } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { chatStores, mark, newestThrough, presence, project, receipts, started, stopped, type Connection } from "../_unread-chats-fixture.js"

const openStore = chatStores()

describe("listed chats", () => {
  test("a stop that the person marked unread is listed and never new, in one batch and in a baseline that announces later stops", async () => {
    const { store } = openStore()
    const chatIds = ["handled", "unattended", "again"]
    for (const sessionId of chatIds) started(store, sessionId)
    // Another process serves the project, and this reader hears of its facts later, all at once.
    let hear: (events: readonly StoredFact[]) => void = () => {}
    const listed = (announceAfter: number | undefined) => {
      const surface = asAsyncEventReadSurface(store)
      const unread = createUnreadChatsProjection<Connection>({
        reader: surface, readNewest: newestThrough(surface), writer: { append: async (event) => store.append(event) },
        onStored: (listener) => { hear = listener; return () => {} },
        bus: { publish() {}, snapshotPosition: () => 0 },
      })
      return createListedChats({
        titles: { load: async () => {}, ids: () => chatIds, of: (sessionId) => ({ title: sessionId, active: false, createdAt: 0 }) },
        waiting: { load: async () => {}, waiting: () => undefined, watch: () => () => {} },
        unread, working: () => false,
      }, { announceAfter, changed() {} })
    }
    const stops = (rows: ReturnType<typeof listed>) => rows.rows().map(({ id, stopped: stop, announcedStop }) => [id, stop?.stopKey, announcedStop])
    const following = listed(undefined)
    await following.load()
    const before = following.position()

    const serving = project(store)
    await serving.view()
    const connection = {}
    await presence(serving.projection, connection, "handled")
    stopped(store, "handled", { entryId: "answer-h", firstLine: "Seen." })
    await mark(serving.projection, "handled", false)
    stopped(store, "unattended", { entryId: "answer-u", firstLine: "Waiting." })
    // A mark older than the newest stop says nothing about that stop.
    stopped(store, "again", { entryId: "answer-a", firstLine: "First." })
    await mark(serving.projection, "again", true)
    await mark(serving.projection, "again", false)
    started(store, "again")
    stopped(store, "again", { entryId: "answer-b", firstLine: "Second." })
    await serving.view()
    serving.projection.dispose()
    expect(receipts(store, "handled").map(({ cause }) => cause)).toEqual(["stopped_under_presence", "marked_unread"])

    const expected = [["handled", "answer-h", undefined], ["unattended", "answer-u", "answer-u"], ["again", "answer-b", "answer-b"]]
    hear(store.read({}).filter((fact) => fact.position > before))
    expect(stops(following)).toEqual(expected)
    const restarted = listed(before)
    await restarted.load()
    expect(stops(restarted)).toEqual(expected)
  })
})
