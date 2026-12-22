import { afterEach, beforeEach, expect, it, spyOn } from "bun:test"
import { EventReaderService, EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { createWorkflowHosts } from "../../../../src/orchestration/modules/workflows/host-collection.js"
import * as runnerModule from "../../../../src/orchestration/workflow-host/execution/runner.js"
import type { WorkflowRunner, WorkflowResult } from "../../../../src/orchestration/workflow-host/runner-types.js"
import { createSessionStoreTestContext } from "./_session-store-fixtures.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { makeWorkflowDeps } from "../workflow-host/_workflow-controller-fixtures.js"
import { plainAgentTree } from "../../../helpers/workflow-view.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { isHostedWorkflow } from "../../../../src/orchestration/session/control/hosted-workflow-cell.js"

const dirs = temporaryDirectories()
let context: ReturnType<typeof createSessionStoreTestContext>
let hosts: ReturnType<typeof createWorkflowHosts>
let factory: ReturnType<typeof spyOn<typeof runnerModule, "createWorkflowRunner">>
let calls: string[]
let done: PromiseWithResolvers<WorkflowResult>
let hostedBeforePrepare: boolean | undefined
let disposing: PromiseWithResolvers<void>
let disposeWait: Promise<void> | undefined
let disposeError: Error | undefined

beforeEach(() => {
  context = createSessionStoreTestContext()
  calls = []
  done = Promise.withResolvers<WorkflowResult>()
  disposing = Promise.withResolvers<void>()
  disposeWait = undefined
  disposeError = undefined
  hostedBeforePrepare = undefined
  const runner: WorkflowRunner = {
    sessionId: "workflow",
    prepare: async () => {
      hostedBeforePrepare = await isHostedWorkflow(context.runtime.runSync(EventReaderService), "workflow")
      return null
    },
    run: () => done.promise,
    readQueue: async () => ({ attempts: [], tree: plainAgentTree([]), cursor: 0, status: "running", mutationLog: [] }),
    abort: async (cause) => { calls.push(`abort:${cause}`); done.resolve({ completed: false, attemptsCompleted: 0, attemptsTotal: 0, cost: 0, tokens: 0 }) },
    dispose: async () => {
      calls.push("dispose"); disposing.resolve(); await disposeWait
      // oxlint-disable-next-line no-throw-literal -- boundary: preserve the fixture's Error identity for disposal failure assertions.
      if (disposeError) throw disposeError
    },
    resume: async () => true,
    continueCapacity: () => new Set(),
    interrupt: async () => false,
    interruption: () => undefined,
    cut: async () => undefined,
    handBack: async () => ({ kind: "not_parked" }),
    continueHeldMessages: async () => {},
    interruptForExit: async () => {},
    stepModuleRuntimes: async () => undefined,
    stepBackgroundTasks: () => undefined,
    releaseForegroundBash: () => false,
    transferForegroundForReplacement: async () => {},
    terminateBackgroundWork: (id) => { calls.push(`terminate:${id}`) },
    compact: async () => false,
    applyProjectionEvent: () => {},
    recallQueuedMessage: async () => null,
  }
  factory = spyOn(runnerModule, "createWorkflowRunner").mockImplementation(() => runner)
  hosts = createWorkflowHosts({
    runtime: context.runtime,
    projectionReader: context.runtime.runSync(EventReaderService),
    writer: context.runtime.runSync(EventStoreWriterService),
    served: true,
    attachChildProjection: async () => { throw new Error("No agent starts in a collection lifecycle test") },
  })
})

afterEach(async () => {
  await hosts.disposeAll("runtime").catch(() => {})
  factory.mockRestore()
  await context.cleanup()
})

function options() {
  const root = dirs("workflow-host-lifecycle-")
  const reader = context.runtime.runSync(EventReaderService)
  const deps = makeWorkflowDeps()
  return {
    sessionId: "workflow", description: "Workflow", startMode: "launch" as const,
    projectRoot: root, executionCwd: root,
    manager: createSessionManager({ projectRoot: root, executionCwd: root, projectionReader: reader, writer: context.runtime.runSync(EventStoreWriterService) }),
    workflow: loadedWorkflow({ id: "test", name: "Test", phases: [{ phase: "work", name: "Work", brief: "Do work.", writes: [] }] }),
    workflowDeps: { ...deps, definitionRevision: deps.definitions.captureRevision() },
    recall: async () => ({ hits: [] }),
  }
}

it("claims one host for concurrent start and resume and rejects another start while live", async () => {
  const input = options()
  const result = await Promise.allSettled([hosts.start(input), hosts.start({ ...input, startMode: "operator_resume" })])
  expect(result.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"])
  expect(hosts.isRunning(input.sessionId)).toBe(true)
  await expect(hosts.start(input)).rejects.toThrow("already has a live or draining host")
  expect(factory).toHaveBeenCalledTimes(1)
})

it("disposes a prepared host before rejecting a publication failure", async () => {
  const release = Promise.withResolvers<void>()
  disposeWait = release.promise
  let rejected = false
  const starting = hosts.start({ ...options(), onPrepared: () => { throw new Error("publication rejected") } })
  starting.catch(() => { rejected = true })
  try {
    await disposing.promise
    expect(hosts.get("workflow")).toBeUndefined()
    await expect(hosts.start(options())).rejects.toThrow("already has a live or draining host")
    expect(rejected).toBe(false)
  } finally {
    release.resolve()
  }
  await expect(starting).rejects.toThrow("publication rejected")
  expect(hosts.isRunning("workflow")).toBe(false)
})

it("holds removal until acknowledgement and disposal both finish", async () => {
  const release = Promise.withResolvers<void>()
  disposeWait = release.promise
  const input = options()
  const reader = context.runtime.runSync(EventReaderService)
  expect(await isHostedWorkflow(reader, input.sessionId)).toBe(false)
  await hosts.start({ ...input, onRunnerDone: () => { calls.push("acknowledged") } })
  expect(hostedBeforePrepare).toBe(true)
  let settled = false
  const aborting = hosts.abort("workflow", "person").then((result) => { settled = true; return result })
  await disposing.promise
  expect(calls).toEqual(["abort:person", "acknowledged", "dispose"])
  expect(settled).toBe(false)
  release.resolve()
  expect(await aborting).toBe(true)
  expect(hosts.allIds()).toEqual([])
})

it("releases a host when disposal fails and surfaces the error", async () => {
  disposeError = new Error("runner disposal failed")
  await hosts.start(options())
  await expect(hosts.abort("workflow", "person")).rejects.toThrow("runner disposal failed")
  expect(hosts.allIds()).toEqual([])
})

it("disposes and releases a host when acknowledgement fails", async () => {
  await hosts.start({ ...options(), onRunnerDone: () => { throw new Error("acknowledgement failed") } })
  await expect(hosts.abort("workflow", "person")).rejects.toThrow("acknowledgement failed")
  expect(calls).toContain("dispose")
  expect(hosts.allIds()).toEqual([])
})

it("routes background termination to the exact aggregate host", async () => {
  await hosts.start(options())
  hosts.get("missing")?.terminateBackgroundWork("target")
  hosts.get("workflow")?.terminateBackgroundWork("target")
  expect(calls).toEqual(["terminate:target"])
})

it("drops a completed host and its hosted record only after acknowledgement and disposal", async () => {
  const release = Promise.withResolvers<void>()
  disposeWait = release.promise
  const finished = Promise.withResolvers<void>()
  hosts.onChange(() => { if (!hosts.allIds().length) finished.resolve() })
  const input = options()
  const reader = context.runtime.runSync(EventReaderService)
  await hosts.start({ ...input, onRunnerDone: () => { calls.push("acknowledged") } })
  done.resolve({ completed: true, attemptsCompleted: 1, attemptsTotal: 1, cost: 0, tokens: 0 })
  try {
    await disposing.promise
    expect(hosts.allIds()).toEqual(["workflow"])
    expect(await isHostedWorkflow(reader, input.sessionId)).toBe(true)
  } finally { release.resolve() }
  await finished.promise
  expect(calls).toEqual(["acknowledged", "dispose"])
  expect(await isHostedWorkflow(reader, input.sessionId)).toBe(false)
})

it("disposeAll cuts the host for exit, keeps its hosted record, and refuses new starts", async () => {
  const input = options()
  await hosts.start(input)
  await hosts.disposeAll("exit")
  expect(calls).toContain("abort:exit")
  expect(calls).toContain("dispose")
  expect(await isHostedWorkflow(context.runtime.runSync(EventReaderService), input.sessionId)).toBe(true)
  await expect(hosts.start(input)).rejects.toThrow("closed")
})
