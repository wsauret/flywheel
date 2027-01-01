import { EventBus } from "../../../../../src/infra/substrate/events/event-bus"
import { createChatRunnerLifecycle } from "../../../../../src/orchestration/chat/lifecycle/runner-lifecycle"
import { ChatSessionState, type ChatCallbacks, type ChatSessionDeps } from "../../../../../src/orchestration/chat/types"
import type { AgentRunResult, Agent, AgentOptions } from "../../../../../src/orchestration/agent-runtime/types"
import type { BackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer"
import { askUserStub, createTestChatSessionDeps, makeMemoryTreeWriter, outputSessionStub } from "../_chat-session-agent-runtime-fixtures"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../../helpers/directories.js"

export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
  // The turn pipeline runs as a forked Effect fiber; a macrotask lets its
  // scheduler reach the post-createContext send before assertions.
  await new Promise((resolve) => setTimeout(resolve, 0))
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

/** `prepare` changes the deps before the lifecycle reads them, such as to
 *  point them at a real store whose capacity ledger is registered. */
export function makeLifecycle(selection?: Pick<ChatSessionDeps, "moduleSelection">, prepare?: (deps: ChatSessionDeps) => void) {
  const resolvers: Array<(result: AgentRunResult) => void> = []
  const sends: Array<Array<Parameters<Agent["send"]>[0]>> = []
  let background: BackgroundExecutionOwner | undefined
  const runnerOptions: AgentOptions[] = []
  const awaitDurableFacts = async (): Promise<void> => {}
  const eventBus = new EventBus()
  const runnerStarted = Promise.withResolvers<void>()
  const createAgent = (options: AgentOptions): Agent => {
    runnerOptions.push(options)
    const sent: Array<Parameters<Agent["send"]>[0]> = []
    background = options.runtimeSurfaces?.background
    sends.push(sent)
    const done = new Promise<AgentRunResult>((resolve) => { resolvers.push(resolve) })
    return {
      send(text: Parameters<Agent["send"]>[0]) {
        sent.push(text)
        // A loop reads its queue as it starts. A wake leaves what it would read to the test.
        if (typeof text === "string") options.lifecycle.inputSource?.drainPending()
        runnerStarted.resolve()
      },
      abort() {},
      done,
    }
  }
  const deps = createTestChatSessionDeps({
    sessionId: "session-respawn",
    createAgent,
    treeWriter: makeMemoryTreeWriter(),
    ...selection,
  })
  prepare?.(deps)
  const state = new ChatSessionState(undefined, () => {})
  const ended = { count: 0 }
  const callbacks: ChatCallbacks = { onError() {}, onEnded() { ended.count += 1 } }
  const failures: string[] = []
  // The stub holds no rows, so each queued input's row is found and restored as nothing.
  const session = { ...outputSessionStub("session-respawn"), pushSystemMessage(message: string) { failures.push(message) }, withdrawQueued: () => () => {} }
  const lifecycle = createChatRunnerLifecycle({
    deps,
    eventBus,
    session,
    state,
    askUser: askUserStub(),
    setConnectionState() {},
    awaitDurableFacts,
  })
  return { lifecycle, resolvers, sends, state, background: () => background, deps, runnerOptions, awaitDurableFacts, eventBus, failures, session, callbacks, ended, runnerStarted: runnerStarted.promise }
}

/** Gives the lifecycle and its tree writer one real store. `read` wraps the
 *  surface that every reader of the lifecycle reads, such as a request counter. */
export function useStore(deps: ChatSessionDeps, projectRoot: string, read: (surface: AsyncEventStateReadSurface) => AsyncEventStateReadSurface = (surface) => surface) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  const surface = read(asAsyncEventReadSurface(store))
  deps.infra.eventStore = surface
  deps.infra.projectionReader = surface
  deps.treeWriter = createConversationTreeWriterController({
    ...projectFolders(projectRoot), sessionId: deps.sessionId, conversationId: deps.conversationId, store: surface, projectionReader: surface, writer: asAsyncEventWriter(store),
  })
  return store
}
