import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view"
import { expect } from "bun:test"
import { ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { ChatInputLike } from "../../../../src/infra/substrate/events/chat-input"
import { EventReaderService, EventStoreLive, EventStoreService, LocalEventStoreService } from "../../../../src/infra/substrate/store/event-store-effect"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { liveWorkflowControl } from "../../../../src/orchestration/session/control/live-session-control"
import { CAPACITY_WAIT_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/control/capacity-wait-cell"
import { registerCapacityWaits } from "../../../../src/orchestration/session/control/capacity-wait"
import { deliverSessionInput } from "../../../../src/orchestration/session/control/messaging/session-input-delivery"
import { createWorkflowRunner } from "../../../../src/orchestration/workflow-host/execution/runner"
import type { WorkflowWake } from "../../../../src/orchestration/workflow-host/runner-types"
import { resolveWorkflowDeliveryAddress } from "../../../../src/orchestration/session/control/messaging/workflow-addressing"
import { fixtureSkills, workflow } from "../../workflows/vm/host-test-support"
import { createCapabilities, makeWorkflowDeps } from "./_workflow-controller-fixtures"
import { withExecutionEnvironments } from "../../../helpers/work-copy"
import type { ModuleExecutionEnvironments } from "../../../../src/orchestration/module-contract/module-execution-environments"
import { newTestRunner } from "../../../helpers/agent-runner"
import { refusingLauncher } from "../../../helpers/launcher-fake"
import { asModelClient } from "../agent-runtime/_model-client"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish"
import { workflowMembershipReader } from "../../../../src/orchestration/session/metadata/workflow-membership"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { turnEndOfEntry, type TurnEnd } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { appendTurnEnd } from "../chat/_chat-session-agent-runtime-fixtures"
import type { ChildSessionControl } from "../../../../src/orchestration/session/control/messaging/child-session-control"
import type { BackgroundExecutionOwner } from "../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner"
import { unusedChildSessionControl } from "../../../helpers/child-session-control"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

/** The first agent can fail without a handoff or wait for model capacity while its sibling runs. With `resumeChild`,
 *  the agents control their own subagents through it. */
export async function fixture(queuedSuccessor = false, opening?: "before" | "assembling", messageAtPublication = false, firstFailure?: "no handoff" | { capacityAt: number }, resumeChild?: ChildSessionControl["resume"]) {
  const root = mkdtempSync(join(tmpdir(), "workflow-target-interrupt-"))
  const runtime = ManagedRuntime.make(EventStoreLive(resolveEventStoreDbFile(projectStateDir(root))))
  const store = await runtime.runPromise(EventStoreService)
  const definition = loadedWorkflow({
    ...workflow,
    phases: [
      { phase: "both", agents: [{ agent: "a", brief: "Do the work.", name: "A", writes: [] }, { agent: "b", brief: "Do the work.", name: "B", writes: [] }] },
      // A later phase of parallel agents, so its agent `c` is an address
      // that waits while the first phase runs.
      ...(queuedSuccessor ? [{ phase: "next", agents: [{ agent: "c", brief: "Do the work.", name: "C", writes: [] }, { agent: "d", brief: "Do the work.", name: "D", writes: [] }] }] : []),
    ],
  })
  const manager = createSessionManager({ ...projectFolders(root), executionCwd: root, projectionReader: store, writer: store })
  await manager.createChat({ id: "parent", conversationId: "parent-conversation", name: "Parent" })
  const ready = Promise.withResolvers<void>()
  const counts = new Map<string, number>()
  const backgrounds = new Map<string, BackgroundExecutionOwner>()
  const parks = new Map<string, PromiseWithResolvers<void>>()
  const resumed = new Map<string, PromiseWithResolvers<string>>()
  const finishes = new Map<string, PromiseWithResolvers<void>>()
  // What an agent's cut stream waits for before it ends, as a slow provider or tool does.
  const unwinds = new Map<string, Promise<void>>()
  // The agents whose next finish waits on their background work, so the loop parks.
  const waits = new Set<string>()
  const completed = new Map<string, PromiseWithResolvers<void>>()
  const unsubscribe = runtime.runSync(LocalEventStoreService).onStored((facts) => {
    for (const fact of facts) if (fact.type === "attempt.succeeded") completed.get(String(fact.payload.attemptId))?.resolve()
  })
  const interrupted: string[] = []
  // The agent sessions whose view showed an interrupt, in order.
  const shownInterrupts: string[] = []
  // The system rows of each agent session's live transcript, in order.
  const shownRows: string[] = []
  const aggregate: (string | undefined)[] = []
  const allInterrupted = Promise.withResolvers<void>()
  let failNext = firstFailure === "no handoff"
  let capacityAttempt: string | undefined
  const capacityArmed = Promise.withResolvers<void>()
  const ledger = typeof firstFailure === "object" ? registerCapacityWaits(runtime.runSync(EventReaderService), {
    reader: store,
    writer: { ...store, async putInFlight(...args) {
      await store.putInFlight(...args)
      if (args[1] === CAPACITY_WAIT_IN_FLIGHT_KIND) capacityArmed.resolve()
    } },
  }) : undefined
  const failed: string[] = []
  // The messages of each agent's first request.
  const opened = new Map<string, string>()
  const expected = failNext ? 1 : 2
  const base = makeWorkflowDeps()
  const capabilities = createCapabilities()
  let handBackEnabled = true
  const revision = { ...base.definitions.captureRevision(), skills: fixtureSkills }
  const prepared = await prepareWorkflowLaunch({ workflow: definition, description: "task", deps: base, authProfileId: "default", projectRoot: root, definitionRevision: revision })
  await manager.publishWorkflow({ id: "session", ...prepared, facts: prepared.workflowFacts, launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "launch" } })
  let cutOpening = opening === "assembling"
  let openingCut: Promise<boolean> | undefined
  let attached = 0
  const bothAttached = Promise.withResolvers<void>()
  let earlyMessage = messageAtPublication
  // Runs while a member opens, before its input reads the attempt's durable turn end.
  let onAttach: ((memberSessionId: string) => Promise<void>) | undefined
  let onRequest: ((attemptId: string) => void) | undefined
  let open: ModuleExecutionEnvironments["open"] | undefined
  const makeRunner = (wake?: WorkflowWake, startMode: "launch" | "operator_resume" = "launch") => createWorkflowRunner({
    sessionId: "session", workflow: definition, startMode, wake, description: "task", ...projectFolders(root), executionCwd: root,
    runtime, projectionReader: store,
    manager,
    attachChildProjection: async ({ sessionId, conversationId }) => {
      // An Interrupt of an opening agent needs the start of each agent committed: it holds every later start.
      if (opening !== undefined) {
        attached += 1
        if (attached === expected) bothAttached.resolve()
        await bothAttached.promise
        if (opening === "before") openingCut ??= runner.interrupt("person")
        await openingCut
      }
      if (earlyMessage) {
        earlyMessage = false
        await deliverSessionInput({ manager, projectionReader: store, eventWriter: store }, sessionId, { text: "Continue this member during initialization." })
      }
      await onAttach?.(sessionId)
      const id = (await workflowMembershipReader(store).conversation("session", conversationId))!.membership.attemptId
      return { onEvent(event) {
        if (event.type === "agent.turn.interrupted") shownInterrupts.push(sessionId)
        if (event.type === "agent.system_message.recorded") shownRows.push(`${sessionId} ${event.data.message}`)
        if (event.type !== "agent.turn.parked" || event.data.park !== "interrupted") return
        interrupted.push(id)
        if (!parks.has(id)) parks.set(id, Promise.withResolvers<void>())
        parks.get(id)?.resolve()
        if (new Set([...parks.keys(), ...counts.keys()]).size === expected) ready.resolve()
      }, applyProjectionEvent() {}, queueUserMessage() {}, lifecycle: {}, updateMetrics() {}, updateBackgroundCommands() {}, updateForegroundBash() {}, updateOperations() {}, dispose: async () => {} }
    },
    workflowDeps: {
      ...base,
      moduleSelection: () => open ? withExecutionEnvironments(base.moduleSelection(), open) : base.moduleSelection(),
      capabilityAccess: {
        available: () => true,
        admit: async (request) => handBackEnabled ? capabilities.admit(request)
          : { ok: false, missing: ["workflows"], reason: "Workflows are disabled" },
      },
      definitionRevision: revision,
      ...(resumeChild ? { childSessions: { ...unusedChildSessionControl(), resume: resumeChild } } : {}),
      createAgent(options) {
        if (options.purpose.kind !== "workflow-agent") return { send() {}, abort() {}, done: Promise.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } }) }
        const id = options.purpose.workflowAttemptId
        if (options.runtimeSurfaces?.background) backgrounds.set(id, options.runtimeSurfaces.background)
        if (typeof firstFailure === "object" && capacityAttempt === undefined) {
          capacityAttempt = id
          counts.set(id, 1)
          return { send() {}, abort() {}, done: Promise.resolve({
            servedRequests: 0, durationMs: 0,
            terminal: { kind: "api_error", message: "Model capacity is spent", recovery: {
              kind: "at", atMs: firstFailure.capacityAt, hold: { kind: "usage_limit", stated: true },
            } },
          }) }
        }
        if (failNext && options.conversation.kind === "durable-tree") {
          failNext = false
          failed.push(id)
          const { conversation } = options
          // The conversation ends on the agent's answer, as an agent's that ends without a handoff does.
          const done = (async () => {
            await conversation.append({ kind: "assistant", content: "I stopped before the handoff." })
            await conversation.flush?.()
            return { servedRequests: 1, durationMs: 0, terminal: { kind: "completed" as const } }
          })()
          return { send() {}, abort() {}, done }
        }
        if (cutOpening) {
          cutOpening = false
          openingCut = runner.interrupt("person")
        }
        finishes.set(id, Promise.withResolvers<void>())
        return newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "",
        }, async () => asModelClient({
          accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
          async *streamWithTools(request) {
            counts.set(id, (counts.get(id) ?? 0) + 1)
            if (!opened.has(id)) opened.set(id, JSON.stringify(request.messages))
            onRequest?.(id)
            if (new Set([...parks.keys(), ...counts.keys()]).size === expected) ready.resolve()
            if (counts.get(id)! > 1) resumed.get(id)?.resolve(JSON.stringify(request.messages))
            yield { kind: "text_delta", text: "working", blockKey: "text" }
            await Promise.race([finishes.get(id)!.promise, new Promise<void>((resolve) => {
              if (request.signal?.aborted) resolve()
              else request.signal?.addEventListener("abort", () => resolve(), { once: true })
            })])
            if (request.signal?.aborted) await unwinds.get(id)
            if (!request.signal?.aborted && waits.delete(id)) {
              finishes.set(id, Promise.withResolvers<void>())
              yield { kind: "tool_use", toolCall: { id: `wait-${id}`, name: "process", input: { action: "wait", soft_timeout: 60 } } }
              yield { kind: "done", stopReason: "tool_use" }
            } else if (!request.signal?.aborted) {
              yield { kind: "tool_use", toolCall: { id: `handoff-${id}`, name: "handoff", input: { summary: "done", files_modified: [] } } }
              yield { kind: "done", stopReason: "tool_use" }
            }
          },
        }), undefined, base.captureProviderConnection)
      },
    },
    onCoreCompleted: async () => ({ durable: true }),
    onInterruptionChanged: () => {
      aggregate.push(runner.interruption())
      if (runner.interruption() === "person") allInterrupted.resolve()
    },
  })
  let runner = makeRunner()
  expect(await runner.prepare()).toBeNull()
  let running = runner.run()
  const agentsReady = ledger === undefined ? ready.promise : Promise.all([ready.promise, capacityArmed.promise])
  await Promise.race([agentsReady, running.then((result) => { throw new Error(`Workflow ended before both agents opened: ${JSON.stringify(result)}`) })])
  if (openingCut) expect(await openingCut).toBe(true)
  const address = async (key: string) => {
    const result = await resolveWorkflowDeliveryAddress(store, "session", [key])
    if (!result.ok) throw new Error(result.refusal)
    return result.address
  }
  const attempts = [...new Set([...counts.keys(), ...parks.keys()])]
  for (const id of attempts) { if (!parks.has(id)) parks.set(id, Promise.withResolvers<void>()); resumed.set(id, Promise.withResolvers<string>()); completed.set(id, Promise.withResolvers<void>()) }
  /** What the service does with the run once its exit cut the agents. */
  const endRun = async (): Promise<void> => {
    await runner.abort("exit")
    await running
    await runner.dispose()
  }
  /** The orderly exit of the service, as its supervisor makes it. */
  const stop = async (): Promise<void> => {
    ledger?.close()
    await runner.interruptForExit()
    await endRun()
  }
  /** The next start of the service, which re-enters the run. */
  const start = async (wake: WorkflowWake): Promise<void> => {
    for (const id of attempts) { parks.set(id, Promise.withResolvers<void>()); resumed.set(id, Promise.withResolvers<string>()) }
    runner = makeRunner(wake, "operator_resume")
    expect(await runner.prepare()).toBeNull()
    running = runner.run()
  }
  const reopen = async (wake: WorkflowWake, runtimeAttempts: readonly string[] = []): Promise<void> => {
    await start(wake)
    const reopened = await Promise.all(attempts.map((id) => Promise.race([
      resumed.get(id)!.promise.then(() => "running"),
      parks.get(id)!.promise.then(() => "parked"),
      running.then((result) => { throw new Error(`Workflow ended before ${id} opened: ${JSON.stringify(result)}`) }),
    ])))
    expect(reopened).toEqual(attempts.map((id) => runtimeAttempts.includes(id) ? "running" : "parked"))
  }
  return {
    endRun, stop, start, reopen, unwinds,
    failed, opened, backgrounds, manager, localStore: runtime.runSync(LocalEventStoreService), get runner() { return runner }, get running() { return running }, store, root, counts, interrupted, shownInterrupts, shownRows, aggregate, address, attempts, parks, resumed, finishes, completed, allInterrupted: allInterrupted.promise,
    capacityAttempt,
    control: liveWorkflowControl(runtime.runSync(EventReaderService), "session")!,
    async pair() {
      const queue = (await loadQueueSnapshotFromReader(store, "session"))!
      const id = (key: string) => queue.attempts.find(({ definitionId }) => definitionId === key)!.id
      return { first: id("a"), second: id("b") }
    },
    async member(attemptId: string) { return (await workflowMembershipReader(store).attempt("session", attemptId))! },
    async message(sessionId: string, input: ChatInputLike = { text: "Continue this agent only." }) {
      return deliverSessionInput({ manager, projectionReader: store, eventWriter: store }, sessionId, input)
    },
    /** The turn ends and the person's messages of an agent's saved conversation, in order. */
    async saved(member: { sessionId: string; conversationId: string }): Promise<string[]> {
      const tree = (await tryOpenConversationTree({ store, writer: store, ...member }))!
      try {
        return (await tree.getBranch()).flatMap((entry) => {
          const end = turnEndOfEntry(entry)
          if (end) return [end.reason === "paused" ? `interrupted by ${end.pausedBy}` : end.reason]
          return entry.kind === "message" && entry.message.kind === "user" && entry.message.origin === "human" ? [JSON.stringify(entry.message.content)] : []
        })
      } finally { tree.dispose() }
    },
    async recordEnd(member: { sessionId: string; conversationId: string }, end: TurnEnd) {
      const tree = (await tryOpenConversationTree({ store, writer: store, ...member }))!
      try { await appendTurnEnd(tree, end) } finally { tree.dispose() }
    },
    deactivateMember: (sessionId: string) => manager.updateLifecycleState(sessionId, "inactive"),
    setHandBackEnabled(enabled: boolean) { handBackEnabled = enabled },
    onOpen(hook: ModuleExecutionEnvironments["open"]) { open = hook },
    waitOnWork(attemptId: string) { waits.add(attemptId); finishes.get(attemptId)!.resolve() },
    onRequest(hook: (attemptId: string) => void) { onRequest = hook },
    onAttach(hook: (memberSessionId: string) => Promise<void>) { onAttach = hook },
    async restart(wake: WorkflowWake, runtimeAttempts: readonly string[] = [], beforeRestart?: () => Promise<void>) {
      await stop()
      await beforeRestart?.()
      await reopen(wake, runtimeAttempts)
    },
    async dispose() {
      await runner.abort("runtime")
      await running
      await runner.dispose()
      unsubscribe()
      ledger?.dispose()
      await runtime.dispose()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

