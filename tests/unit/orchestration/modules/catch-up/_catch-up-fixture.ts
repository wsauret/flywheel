import { afterEach, setSystemTime } from "bun:test"
import { join, resolve } from "node:path"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface, type AsyncEventWriter, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import type { WallClock } from "../../../../../src/infra/timing/wall-clock-sleep.js"
import { createCatchUpService } from "../../../../../src/orchestration/modules/catch-up/service.js"
import { decodeWriteRequest, type WriteAnswer } from "../../../../../src/orchestration/modules/catch-up/write-request.js"
import { chatEntriesFacts } from "../../../../../src/orchestration/session/conversation/conversation-facts.js"
import type { ConversationEntry } from "../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import type { CatchUpView } from "../../../../../src/protocol/modules/catch-up/index.js"
import type { RuntimeUiPatchInput } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
const START = Date.UTC(2027, 0, 1, 8)

type Message = Extract<ConversationEntry, { kind: "message" }>["message"]

/** What the model answers when a test states nothing else: a line from the newest message. */
export const ANSWER = JSON.stringify({ headline: "The work stands.", needsYou: [], done: [{ text: "It is done.", sources: ["m1"] }], problems: [] })

/** One project over a real store and a clock that only `pass` moves. It registers hooks, so call it at the top level. */
export function catchUpProjects() {
  const directory = temporaryDirectories()
  const cleanups: (() => Promise<void> | void)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
    setSystemTime()
  })
  return () => {
    let now = START
    setSystemTime(now)
    const sleepers = new Set<() => void>()
    const clock: WallClock = {
      now: () => now,
      sleep: (_ms, signal) => new Promise((settled) => {
        const wake = () => { sleepers.delete(wake); settled() }
        sleepers.add(wake)
        signal.addEventListener("abort", wake, { once: true })
      }),
    }
    const store: LocalSqliteEventStore = createSqliteEventStore(join(directory("flywheel-catch-up-"), "flywheel.sqlite"))
    cleanups.push(() => store.close())
    let entries = 0
    const sessions = new Set<string>()
    /** Stores the creation of a session once. A session of a test is a chat unless the test says otherwise first. */
    const create = (sessionId: string, kind: "chat" | "subagent" = "chat"): void => {
      if (sessions.has(sessionId)) return
      sessions.add(sessionId)
      const at = new Date(now).toISOString()
      store.append({
        aggregateId: `session:${sessionId}`, sessionId, type: "session.created", version: 6, actor: "flywheel", timestamp: now,
        payload: {
          label: `Check ${sessionId}`, lastUpdated: at, createdAt: at, lifecycleState: "inactive", kind, command: kind, conversationId: `conv-${sessionId}`, executionCwd: resolve("/workspace"),
          ...(kind === "subagent" ? { launchedFrom: { parentSessionId: "chat", toolUseId: `launch-${sessionId}` } } : {}),
        },
      })
    }
    const append = (sessionId: string, message: Message): string => {
      create(sessionId)
      const id = `${sessionId}-${++entries}`
      const entry: ConversationEntry = { kind: "message", id, parentId: null, timestamp: new Date(now).toISOString(), message }
      for (const fact of chatEntriesFacts(`conv-${sessionId}`, [entry])) store.append({ ...fact, aggregateId: `conversation:conv-${sessionId}`, sessionId, timestamp: now })
      return id
    }
    const settle = async () => { for (let turn = 0; turn < 40; turn += 1) await Bun.sleep(0) }

    /** One life of the service, as one open of the project has it. */
    function serve(options: { readonly reader?: AsyncEventStateReadSurface; readonly writer?: AsyncEventWriter } = {}) {
      const patches: RuntimeUiPatchInput[] = []
      const requests: { readonly sessionId: string; readonly evidence: string }[] = []
      const deadlines: (number | null)[] = []
      const places = new Set<() => void>()
      const selections = new Set<() => void>()
      const sends = new Set<(sessionId: string) => void>()
      let at: readonly string[] = []
      let enabled = true
      let answer: (signal: AbortSignal) => Promise<WriteAnswer> = async () => ({ kind: "answered", text: ANSWER })
      const services = {
        projectionReader: options.reader ?? asAsyncEventReadSurface(store),
        eventWriter: options.writer ?? asAsyncEventWriter(store),
        onStored: store.onStored,
        onSelectionChanged: (listener: () => void) => { selections.add(listener); return () => { selections.delete(listener) } },
        onPersonMessage: (listener: (sessionId: string) => void) => { sends.add(listener); return () => { sends.delete(listener) } },
        publish: (patch: RuntimeUiPatchInput) => { patches.push(patch); return undefined },
        enabled: () => enabled,
        clientPlaces: () => ({
          present: () => new Set(at),
          subscribe: (listener: () => void) => { places.add(listener); return () => { places.delete(listener) } },
        }),
        runTask: async (task: { readonly input: unknown }, signal: AbortSignal) => {
          requests.push(decodeWriteRequest(task.input))
          return await answer(signal)
        },
        reportDeadline: async (_source: string, time: number | null) => { deadlines.push(time) },
      }
      const service = createCatchUpService(services, clock)
      service.start()
      let disposed = false
      const stop = async () => {
        if (disposed) return
        disposed = true
        await service.dispose()
      }
      cleanups.push(stop)
      return {
        service, patches, requests, deadlines, stop,
        /** The person is at these sessions, on all of their clients together. */
        async visit(...sessionIds: string[]) {
          at = sessionIds
          for (const listener of places) listener()
          await settle()
        },
        answers(next: typeof answer) { answer = next },
        turn(on: boolean) {
          enabled = on
          for (const listener of selections) listener()
        },
        /** The runtime takes a message of the person, which it can hold before the conversation has it. */
        async accept(sessionId = "chat") {
          for (const listener of sends) listener(sessionId)
          await settle()
        },
        view: async (sessionId = "chat"): Promise<CatchUpView | null> => (await service.snapshot(sessionId, () => 0)).view,
      }
    }

    return {
      store, settle, serve, create, append,
      now: () => now,
      async pass(ms: number) {
        now += ms
        setSystemTime(now)
        for (const wake of sleepers) wake()
        await settle()
      },
      person: (text = "Do the work.", sessionId = "chat") => append(sessionId, { kind: "user", origin: "human", content: text }),
      /** A message that ends the agent's work. */
      final: (text = "Done.", sessionId = "chat") => append(sessionId, { kind: "assistant", content: [{ type: "text", text }] }),
      /** A message that goes on with a call. */
      step: (text = "Next.", call = "call", sessionId = "chat") => append(sessionId, { kind: "assistant", content: [{ type: "text", text }, { type: "tool_use", id: call, name: "bash", input: {} }] }),
      turn: (type: "chat.turn.started" | "chat.turn.stopped", sessionId = "chat") => store.append({
        aggregateId: `session:${sessionId}`, sessionId, type, version: 1, actor: "flywheel", timestamp: now,
        payload: { conversationId: `conv-${sessionId}`, ...(type === "chat.turn.stopped" ? { ending: { kind: "completed" } } : {}) },
      }),
    }
  }
}
