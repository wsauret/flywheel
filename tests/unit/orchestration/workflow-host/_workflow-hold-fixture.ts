import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { EventReaderService, EventStoreLive, EventStoreService, LocalEventStoreService } from "../../../../src/infra/substrate/store/event-store-effect"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { workflowRunOwner, workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog"
import { readPendingTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence"
import { liveSessionControl, liveWorkflowControl } from "../../../../src/orchestration/session/control/live-session-control"
import { resolveWorkflowDeliveryAddress } from "../../../../src/orchestration/session/control/messaging/workflow-addressing"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { workflowMembershipReader } from "../../../../src/orchestration/session/metadata/workflow-membership"
import { createWorkflowRunner } from "../../../../src/orchestration/workflow-host/execution/runner"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish"
import type { WorkflowWake } from "../../../../src/orchestration/workflow-host/runner-types"
import { newTestRunner } from "../../../helpers/agent-runner"
import { refusingLauncher } from "../../../helpers/launcher-fake"
import { loadedWorkflow } from "../../../helpers/workflow-files"
import { items, itemList } from "../../workflows/vm/_map-fixtures"
import { fixtureSkills } from "../../workflows/vm/host-test-support"
import { asModelClient } from "../agent-runtime/_model-client"
import { createCapabilities, makeWorkflowDeps } from "./_workflow-controller-fixtures"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

interface HoldFixtureOptions {
  readonly items: number
  /** The author's `max_parallel`, so the end of one agent admits the next. */
  readonly maxParallel?: number
  /** The first agent ends without a handoff, so it fails. */
  readonly failsFirst?: boolean
}

/** A production runner over a real store with one agent for each item, keyed `i1`, `i2`, and so on. Each agent's
 *  model stream waits until the test finishes its item. */
export async function heldItems({ items: count, maxParallel, failsFirst = false }: HoldFixtureOptions) {
  const definition = loadedWorkflow({
    id: "many", name: "Many", input: { fields: { items: itemList(count) } },
    ...(maxParallel === undefined ? {} : { guardrails: { max_parallel: maxParallel } }),
    phases: [{ phase: "work", over: "input.items", label: "title", brief: "Do one item.", name: "Work", output: { summary: "Done." }, writes: [] }],
  })
  const root = mkdtempSync(join(tmpdir(), "workflow-hold-"))
  const open = async (dbFile: string) => {
    const runtime = ManagedRuntime.make(EventStoreLive(dbFile))
    const store = await runtime.runPromise(EventStoreService)
    return {
      dbFile, runtime, store, eventReader: runtime.runSync(EventReaderService), localStore: runtime.runSync(LocalEventStoreService),
      manager: createSessionManager({ ...projectFolders(root), executionCwd: root, projectionReader: store, writer: store }),
    }
  }
  let { dbFile, runtime, store, eventReader, localStore, manager } = await open(resolveEventStoreDbFile(projectStateDir(root)))
  await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
  const base = makeWorkflowDeps()
  const capabilities = createCapabilities()
  const revision = { ...base.definitions.captureRevision(), skills: fixtureSkills }
  const keys = Array.from({ length: count }, (_, index) => `i${index + 1}`)
  const prepared = await prepareWorkflowLaunch({ workflow: definition, description: "task", deps: base, authProfileId: "default", projectRoot: root, definitionRevision: revision, input: { items: items(...keys) } })
  await manager.publishWorkflow({ id: "session", ...prepared, facts: prepared.workflowFacts, launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "launch" } })

  const keyOf = (attemptId: string): string => `i${/:item:(\d+):/.exec(attemptId)?.[1]}`
  const started: string[] = []
  const succeeded: string[] = []
  const failed: string[] = []
  const recordedCuts: unknown[] = []
  let onStored: ((fact: StoredFact) => void) | undefined
  const watch = () => localStore.onStored((facts) => {
    for (const fact of facts) {
      if (fact.type === "attempt.started") started.push(keyOf(String(fact.payload.attemptId)))
      if (fact.type === "attempt.succeeded") succeeded.push(keyOf(String(fact.payload.attemptId)))
      if (fact.type === "attempt.failed") failed.push(keyOf(String(fact.payload.attemptId)))
      if (fact.type === "workflow.run.cut.updated") recordedCuts.push(fact.payload.cut)
      onStored?.(fact)
    }
  })
  let stopWatching = watch()
  /** The model requests of each item. */
  const requests = new Map<string, number>()
  const finishes = new Map(keys.map((key) => [key, Promise.withResolvers<void>()]))
  /** The sessions whose view showed an interrupt, in order. */
  const shown: string[] = []
  let onAttach: () => Promise<void> = async () => {}
  const heldTurnEnds = new Set<() => void>()
  let failNext = failsFirst
  const makeRunner = (startMode: "launch" | "operator_resume", wake?: WorkflowWake) => createWorkflowRunner({
    sessionId: "session", workflow: definition, startMode, wake, description: "task", ...projectFolders(root), executionCwd: root, runtime, projectionReader: store, manager,
    attachChildProjection: async ({ sessionId }) => {
      await onAttach()
      return { onEvent({ type }) { if (type === "agent.turn.interrupted") shown.push(sessionId) }, applyProjectionEvent() {}, queueUserMessage() {}, lifecycle: {}, updateMetrics() {}, updateBackgroundCommands() {}, updateForegroundBash() {}, updateOperations() {}, dispose: async () => {} }
    },
    workflowDeps: {
      ...base, definitionRevision: revision,
      capabilityAccess: { available: () => true, admit: async (request) => capabilities.admit(request) },
      createAgent(options) {
        if (options.purpose.kind !== "workflow-agent") return { send() {}, abort() {}, done: Promise.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } }) }
        const id = options.purpose.workflowAttemptId
        const key = keyOf(id)
        if (failNext && options.conversation.kind === "durable-tree") {
          failNext = false
          const { conversation } = options
          const done = (async () => {
            await finishes.get(key)!.promise
            finishes.set(key, Promise.withResolvers<void>())
            await conversation.append({ kind: "assistant", content: "I stopped before the handoff." })
            await conversation.flush?.()
            return { servedRequests: 1, durationMs: 0, terminal: { kind: "completed" as const } }
          })()
          return { send() {}, abort() {}, done }
        }
        return newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "" }, async () => asModelClient({
          accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
          async *streamWithTools(request) {
            requests.set(key, (requests.get(key) ?? 0) + 1)
            yield { kind: "text_delta", text: "working", blockKey: "text" }
            await Promise.race([finishes.get(key)!.promise, new Promise<void>((resolve) => {
              if (request.signal?.aborted) resolve()
              else request.signal?.addEventListener("abort", () => resolve(), { once: true })
            })])
            if (request.signal?.aborted) return
            yield { kind: "tool_use", toolCall: { id: `handoff-${id}`, name: "handoff", input: { summary: "done", files_modified: [] } } }
            yield { kind: "done", stopReason: "tool_use" }
          },
        }), undefined, base.captureProviderConnection)
      },
    },
    onCoreCompleted: async () => ({ durable: true }),
  })
  let runner = makeRunner("launch")
  let running: ReturnType<typeof runner.run> = Promise.reject(new Error("The run has not started"))
  running.catch(() => {})
  const run = async (): Promise<void> => {
    expect(await runner.prepare()).toBeNull()
    running = runner.run()
  }
  const control = () => liveWorkflowControl(eventReader, "session")!
  async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (let tries = 0; !await condition(); tries += 1) {
      if (tries > 1_000) throw new Error(`The run did not reach: ${what}`)
      await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
    }
  }
  const memberOf = async (key: string) => (await workflowMembershipReader(store).list("session")).find(({ membership }) => keyOf(membership.attemptId) === key)!
  return {
    get store() { return store }, get manager() { return manager }, get eventReader() { return eventReader },
    started, succeeded, failed, recordedCuts, requests, shown, run, until, control,
    get runner() { return runner }, get running() { return running },
    readCut: () => workflowRunReader(store).readCut("session"),
    recordCut: (cut: Parameters<ReturnType<typeof workflowRunOwner>["cut"]>[1]) => store.append(workflowRunOwner().cut("session", cut)),
    finish: (key: string) => { finishes.get(key)!.resolve() },
    /** Calls `act` in the tick in which start number `starts` is stored. */
    atStart: <T>(starts: number, act: () => Promise<T>) => new Promise<T>((resolve, reject) => {
      onStored = () => { if (started.length >= starts) { onStored = undefined; act().then(resolve, reject) } }
    }),
    async address(...targets: string[]) {
      const result = await resolveWorkflowDeliveryAddress(store, "session", targets)
      if (!result.ok) throw new Error(result.refusal)
      return result.address
    },
    /** Waits until item `key` sent its request number `request`. */
    working: (key: string, request = 1) => until(() => (requests.get(key) ?? 0) >= request, `request ${request} of ${key}`),
    /** Waits until every started agent is interrupted and the host can start nothing. */
    async atRest() {
      await until(async () => {
        const progress = await control().workProgress!()
        return !progress.runnable && progress.members.every(({ state }) => state === "interrupted")
      }, "rest")
    },
    members: () => workflowMembershipReader(store).list("session"),
    async memberControl(key: string) {
      return liveSessionControl(eventReader, (await memberOf(key)).sessionId)!
    },
    /** Runs `hook` while each agent opens, before its worker can take a cut. */
    onAttach(hook: () => Promise<void>) { onAttach = hook },
    /** Keeps the interrupted turn end of item `key` from the store until `release`. */
    async holdTurnEnd(key: string) {
      const { conversationId } = await memberOf(key)
      const [reached, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      heldTurnEnds.add(released.resolve)
      const append = localStore.appendBatchGuarded
      localStore.appendBatchGuarded = async (events) => {
        if (events.some(({ aggregateId, payload }) => aggregateId === `conversation:${conversationId}` && JSON.stringify(payload).includes("itb-paused-"))) {
          reached.resolve()
          await released.promise
        }
        return append(events)
      }
      return { reached: reached.promise, release: released.resolve, savedEnd: () => readPendingTurnEnd(store, conversationId) }
    },
    /** The process ends now, with no graceful exit, and the next one starts from what the store held. */
    async crash(wake: WorkflowWake) {
      const next = `${dbFile}.next`
      using db = new Database(dbFile)
      db.query("vacuum into ?").run(next)
      stopWatching()
      for (const release of heldTurnEnds) release()
      await runner.abort("runtime")
      await runner.dispose()
      await runtime.dispose();
      ({ dbFile, runtime, store, eventReader, localStore, manager } = await open(next))
      stopWatching = watch()
      await this.start(wake)
    },
    /** Waits until the restarted agent of item `key` either parks or sends request number `request`. */
    async reopened(key: string, request: number) {
      await until(async () => {
        const member = await memberOf(key)
        return (requests.get(key) ?? 0) >= request || await liveSessionControl(eventReader, member.sessionId)?.state() === "interrupted"
      }, `the reopened ${key}`)
    },
    async exit() { await runner.interruptForExit(); await runner.abort("exit"); await running; await runner.dispose() },
    async start(wake: WorkflowWake) { runner = makeRunner("operator_resume", wake); await run() },
    async expectEachItemOnce() {
      for (const { resolve } of finishes.values()) resolve()
      expect((await running).completed).toBe(true)
      expect(succeeded.toSorted()).toEqual(keys.toSorted())
      expect(new Set(started).size).toBe(count)
    },
    async dispose() {
      for (const release of heldTurnEnds) release()
      await runner.abort("runtime")
      await runner.dispose()
      stopWatching()
      await runtime.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}
