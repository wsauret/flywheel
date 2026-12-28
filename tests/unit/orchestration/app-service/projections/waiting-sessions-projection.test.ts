import { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWaitingSessionsProjection } from "../../../../../src/orchestration/app-service/projections/waiting-sessions-projection.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { asAsyncEventReadSurface, StateRequestNotServedError, type AsyncEventReadSurface, type LocalSqliteEventStore, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { WaitingSession } from "../../../../../src/protocol/session/question-protocol-types.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"

const opened: Array<{ readonly store: LocalSqliteEventStore; readonly directory: string }> = []

afterEach(() => {
  for (const { store, directory } of opened.splice(0)) {
    try {
      store.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
})

function openStore() {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-waiting-sessions-"))
  const path = join(directory, "flywheel.sqlite")
  const store = createSqliteEventStore(path)
  opened.push({ store, directory })
  return { store, path }
}

function request(sessionId: string, interactionId: string, timestamp = 2, questions = ["Continue?"]) {
  const asked = questions.map((question) => ({ question, choices: [{ kind: "option", choiceId: "continue", label: "Yes" }], multiSelect: false }))
  return { aggregateId: `session:${sessionId}`, sessionId, type: "agent_input.requested", version: 3, actor: "agent", timestamp, payload: { interactionId, conversationId: "conv-1", toolUseId: interactionId, request: asked } } as const
}

function answer(sessionId: string, interactionId: string, timestamp = 3) {
  return { aggregateId: `session:${sessionId}`, sessionId, type: "agent_input.answered", version: 3, actor: "user", timestamp, payload: { interactionId, answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "continue" }], text: "Yes" } } } } as const
}

const requested = (store: LocalSqliteEventStore, ...args: Parameters<typeof request>): StoredFact => store.append(request(...args))
const answered = (store: LocalSqliteEventStore, ...args: Parameters<typeof answer>): StoredFact => store.append(answer(...args))

function project(store: LocalSqliteEventStore, reader: AsyncEventReadSurface = asAsyncEventReadSurface(store)) {
  const patches: RuntimeUiPatchInput[] = []
  const projection = createWaitingSessionsProjection({ reader, onStored: store.onStored, bus: { publish: (patch) => { patches.push(patch) }, snapshotPosition: () => 0 } })
  const sessions = async () => (await projection.snapshot()).sessions
  const sessionIds = async () => (await sessions()).map((waiting) => waiting.sessionId)
  return { projection, patches, sessions, sessionIds }
}

describe("waiting sessions projection", () => {
  test("each question fact after the baseline publishes the whole set when a session joins, leaves, or docks another question", async () => {
    const { store } = openStore()
    requested(store, "closed", "tool-1", 10)
    const { projection, patches, sessions } = project(store)
    await sessions()

    const closed = { sessionId: "closed", openedAt: 10, question: "Continue?" }
    const first = { sessionId: "chat-2", openedAt: 20, question: "Continue?" }
    const later = { sessionId: "chat-2", openedAt: 30, question: "Continue?" }
    const next = { sessionId: "chat-2", openedAt: 30, question: `${"a".repeat(299)}…` }
    requested(store, "chat-2", "tool-2", 20)
    expect(await sessions()).toEqual([closed, first])
    // A second question waits behind the docked one: the set is unchanged.
    requested(store, "chat-2", "tool-3", 30)
    answered(store, "closed", "tool-1", 40)
    expect(await sessions()).toEqual([first])
    requested(store, "chat-2", "tool-4", 30, [`${"a".repeat(300)}?`])
    answered(store, "chat-2", "tool-2", 50)
    expect(await sessions()).toEqual([later])
    // The answer changes the dock even when both requests share a timestamp.
    answered(store, "chat-2", "tool-3", 60)
    expect(await sessions()).toEqual([next])

    const changed = (set: WaitingSession[]): RuntimeUiPatchInput => ({ cursor: { scope: "workspace", domain: "waitingSessions" }, payload: { kind: "waitingSessions.changed", sessions: set } })
    expect(patches).toEqual([
      changed([closed, first]),
      changed([first]),
      changed([later]),
      changed([next]),
    ])
    projection.dispose()
  })

  test("a question stored while the baseline reads reaches the set once, on either side of the baseline's ceiling", async () => {
    const { store } = openStore()
    requested(store, "early", "tool-1")
    const base = asAsyncEventReadSurface(store)
    const started = Promise.withResolvers<void>()
    const captured = Promise.withResolvers<void>()
    const paused: AsyncEventReadSurface = {
      ...base,
      capturePosition: async () => {
        await started.promise
        const position = await base.capturePosition()
        await captured.promise
        return position
      },
    }
    const { projection, sessionIds } = project(store, paused)
    const first = sessionIds()
    requested(store, "below", "tool-2")
    started.resolve()
    await Bun.sleep(0)
    requested(store, "above", "tool-3")
    captured.resolve()

    expect(await first).toEqual(["early", "below", "above"])
    projection.dispose()
  })

  test("a session whose question history cannot be folded stays out, the others keep their answer, and the record carries no stored content", async () => {
    const { store, path } = openStore()
    const corrupt = requested(store, "corrupt", "tool-1")
    requested(store, "duplicate", "tool-2")
    requested(store, "duplicate", "tool-2")
    requested(store, "healthy", "tool-3")
    requested(store, "later", "tool-6")
    const db = new Database(path)
    try {
      db.query("UPDATE event SET payload = ? WHERE position = ?").run("{\"question\": storedsecret", corrupt.position)
    } finally {
      db.close()
    }
    const warn = spyOn(Log.create({ service: "waiting-sessions-projection" }), "warn")
    try {
      const { projection, sessionIds } = project(store)

      expect(await sessionIds()).toEqual(["healthy", "later"])
      // A later fact of a damaged session does not fail the set either.
      requested(store, "duplicate", "tool-4")
      requested(store, "other", "tool-5")
      expect(await sessionIds()).toEqual(["healthy", "later", "other"])
      // Damage that a fact stored after the baseline brings.
      requested(store, "later", "tool-6")
      expect(await sessionIds()).toEqual(["healthy", "other"])
      projection.dispose()

      expect(warn.mock.calls.flatMap(([, fields]) => Array.isArray(fields?.sessionIds) ? fields.sessionIds : []).sort()).toEqual(["corrupt", "duplicate", "later"])
      expect(JSON.stringify(warn.mock.calls)).not.toContain("storedsecret")
    } finally {
      warn.mockRestore()
    }
  })

  test("the first request silently loads closed chats, and the request after a refused baseline reads it again", async () => {
    const { store } = openStore()
    requested(store, "closed", "tool-1", 5, ["  Which\n  branch? ", "Which commit?"])
    requested(store, "answered", "tool-2")
    answered(store, "answered", "tool-2")
    const base = asAsyncEventReadSurface(store)
    let refuse = true
    const counter = countStateRequests<AsyncEventReadSurface>({ ...base, readPage: (...args) => refuse ? Promise.reject(new StateRequestNotServedError("not served")) : base.readPage(...args) })
    const { projection, patches, sessions } = project(store, counter.reader)
    expect(counter.take()).toEqual([])

    await expect(sessions()).rejects.toBeInstanceOf(StateRequestNotServedError)
    requested(store, "asks", "tool-3", 9)
    refuse = false

    expect(await sessions()).toEqual([{ sessionId: "closed", openedAt: 5, question: "Which branch?" }, { sessionId: "asks", openedAt: 9, question: "Continue?" }])
    expect(patches).toEqual([])
    projection.dispose()
  })

  test("a watcher hears every session that one commit moved, until it stops", async () => {
    const { store } = openStore()
    requested(store, "early", "tool-1", 5)
    requested(store, "behind", "tool-2", 6)
    const { projection } = project(store)
    await projection.load()
    const heard: string[][] = []
    const stop = projection.watch((sessionIds) => { heard.push([...sessionIds]) })

    // A second question waits behind the docked one, so that chat did not move.
    store.appendBatch([answer("early", "tool-1", 9), request("behind", "tool-3", 9), request("asks", "tool-4", 9)])
    await projection.load()
    expect(heard).toEqual([["early", "asks"]])
    expect(projection.waiting("early")).toBeUndefined()
    expect(projection.waiting("asks")).toEqual({ sessionId: "asks", openedAt: 9, question: "Continue?" })

    stop()
    answered(store, "asks", "tool-4", 15)
    await projection.load()
    expect(heard).toHaveLength(1)
    projection.dispose()
  })

  test("no change after the baseline reads the store, the first one of a chat with a long history included", async () => {
    const { store } = openStore()
    let timestamp = 1
    for (const sessionId of ["chat-0", "chat-1", "chat-2"]) {
      for (let turn = 0; turn < 20; turn += 1) {
        requested(store, sessionId, `tool-${turn}`, timestamp++)
        answered(store, sessionId, `tool-${turn}`, timestamp++)
      }
    }
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const { projection, sessionIds } = project(store, counter.reader)
    expect(await sessionIds()).toEqual([])
    counter.take()

    requested(store, "chat-0", "next", timestamp++)
    expect(await sessionIds()).toEqual(["chat-0"])
    answered(store, "chat-0", "next", timestamp++)
    expect(await sessionIds()).toEqual([])
    expect(counter.take()).toEqual([])
    projection.dispose()
  })
})
