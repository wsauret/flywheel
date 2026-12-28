import { afterEach, describe, expect, test } from "bun:test"

import type { DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND, commandHandoverRetirement, commandHandoversOfAsync, writeCommandHandover } from "../../../../src/orchestration/session/command-handover.js"
import { claimSavedWork, forgetCommand, readSavedWork, SAVED_WORK_IN_FLIGHT_KIND, savedWorkOf, storeCommandEnd, writeSavedWork, type CommandEnd } from "../../../../src/orchestration/session/control/saved-work.js"
import { handedOverRow, savedScriptRow } from "../agent-runtime/_command-handover-fixtures.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporary = temporaryDirectories()
let cleanup = new DisposableStack()
afterEach(() => {
  cleanup.dispose()
  cleanup = new DisposableStack()
})

const OWNER = { sessionId: "chat", conversationId: "conversation" }
const WORK = savedScriptRow(OWNER, { processId: "code-bg-1", commands: [{ processId: "bash-bg-1" }, { processId: "bash-bg-2" }] })
const END: CommandEnd = { content: "{}", script: "json", completion: { key: "command:bash-bg-1", text: "ended" } }
const LATER: CommandEnd = { content: "unknown outcome", script: "reject" }

async function openStore() {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("saved-work-row-"))))
  cleanup.defer(() => { store.close() })
  const rows = { reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) }
  await writeSavedWork(rows.writer, WORK)
  const handover = async () => {
    const row = handedOverRow("/scratch", OWNER, { processId: "bash-bg-1" })
    await writeCommandHandover({ ...rows, row })
    const [stored] = await commandHandoversOfAsync(rows.reader, OWNER.sessionId, OWNER.conversationId)
    if (stored === undefined) throw new Error("no handover was stored")
    return commandHandoverRetirement(stored)
  }
  return { store, rows, handover, handovers: () => store.readInFlight(OWNER.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND).length }
}

describe("the row of saved work", () => {
  test("is claimed in place by exactly one of two hosts, which gets the end of a command that was stored meanwhile", async () => {
    const { rows } = await openStore()
    const [claimed] = await Promise.all([
      Promise.all([claimSavedWork(rows, WORK), claimSavedWork(rows, WORK)]),
      storeCommandEnd(rows, WORK, "bash-bg-1", END),
    ])
    const winners = claimed.filter((row) => row !== undefined)
    expect(winners).toHaveLength(1)
    // The end came before the claim or after it, and the row holds it in each case.
    expect([undefined, END]).toContainEqual(winners[0]?.commands[0]?.end)
    expect(await readSavedWork(rows.reader, WORK)).toEqual({ version: 1, ...WORK, claimed: true, commands: [{ processId: "bash-bg-1", end: END }, { processId: "bash-bg-2" }] })
    expect(await claimSavedWork(rows, WORK)).toBeUndefined()
  })

  test("takes the end of a command in the commit that retires its handover, and keeps the first end", async () => {
    const { rows, handover, handovers } = await openStore()
    expect(await storeCommandEnd(rows, WORK, "bash-bg-1", END, await handover())).toBe("stored")
    expect(handovers()).toBe(0)
    expect(await storeCommandEnd(rows, WORK, "bash-bg-1", LATER)).toBe("stored")
    expect((await readSavedWork(rows.reader, WORK))?.commands[0]).toEqual({ processId: "bash-bg-1", end: END })
  })

  test("takes nothing from a consumer that lost the handover, or for a command that no work waits for", async () => {
    const { rows, handover, handovers } = await openStore()
    const retirement = await handover()
    expect(await storeCommandEnd(rows, WORK, "bash-bg-3", END, retirement)).toBe("unwaited")
    expect(handovers()).toBe(1)
    await rows.writer.dropInFlight(OWNER.sessionId, COMMAND_HANDOVER_IN_FLIGHT_KIND, "bash-bg-1")
    expect(await storeCommandEnd(rows, WORK, "bash-bg-1", END, retirement)).toBe("lost")
    expect((await readSavedWork(rows.reader, WORK))?.commands).toEqual(WORK.commands)
    await forgetCommand(rows, WORK, "bash-bg-1")
    expect(await storeCommandEnd(rows, WORK, "bash-bg-1", END)).toBe("unwaited")
  })

  test("that this release cannot read is reported once and stays in place, and hides no other row", async () => {
    const { store, rows } = await openStore()
    store.putInFlight("chat", SAVED_WORK_IN_FLIGHT_KIND, "code-bg-2", { ...WORK, processId: "code-bg-2", version: 2 })
    store.putInFlight("chat", SAVED_WORK_IN_FLIGHT_KIND, "code-bg-3", { ...WORK, processId: "code-bg-3", version: 1, later: true })
    const records: DebugLogRecordInput[] = []
    await Log.init({ forward: (record) => { records.push(record) } })
    try {
      for (let read = 0; read < 2; read += 1) expect((await savedWorkOf(rows.reader, "chat")).map(({ processId }) => processId)).toEqual(["code-bg-1"])
      expect(await claimSavedWork(rows, { sessionId: "chat", processId: "code-bg-2" })).toBeUndefined()
    } finally {
      await Log.closeGlobal()
    }
    expect(records.filter(({ type }) => type === "log.warn").map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ processId: "code-bg-2", version: "2" }), expect.objectContaining({ processId: "code-bg-3", version: "1" }),
    ])
    expect(store.readInFlight("chat", SAVED_WORK_IN_FLIGHT_KIND)).toHaveLength(3)
  })

  test("is claimed and changed by one read of its own key, however much other work the session saved", async () => {
    const { store, rows } = await openStore()
    for (let other = 0; other < 20; other += 1) await writeSavedWork(rows.writer, { ...WORK, processId: `other-${other}` })
    const read: number[] = []
    const reader = { readInFlight: async (...request: Parameters<typeof rows.reader.readInFlight>) => {
      const found = await rows.reader.readInFlight(...request)
      read.push(found.length)
      return found
    } }
    await claimSavedWork({ ...rows, reader }, WORK)
    await storeCommandEnd({ ...rows, reader }, WORK, "bash-bg-1", END)
    expect(read).toEqual([1, 1])
    expect(store.readInFlight("chat", SAVED_WORK_IN_FLIGHT_KIND)).toHaveLength(21)
  })
})
