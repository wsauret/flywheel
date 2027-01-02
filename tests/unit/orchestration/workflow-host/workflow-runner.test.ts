import { completeSave } from "../../../helpers/checkpoint-save.js"
import { afterEach, describe, expect, it, spyOn } from "bun:test"
import type { ExecutionEnvironment } from "../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import * as moduleComposition from "../../../../src/orchestration/module-contract/module-composition.js"
import type { ExecutionEnvironmentLaunch } from "../../../../src/orchestration/module-contract/module-execution-environments.js"
import { EventReaderService, EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { liveWorkflowControl, liveWorkflowControls } from "../../../../src/orchestration/session/control/live-session-control.js"
import { QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish.js"
import { createWorkflowHosts } from "../../../../src/orchestration/modules/workflows/host-collection.js"
import { workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { childSessionProjectionAttachment } from "../../../../src/orchestration/session-store/child-session-projection.js"
import type { WorkflowDeps } from "../../../../src/orchestration/agent-runtime/runner/workflow-deps.js"
import { CONFIG_DEFAULTS } from "../../../../src/orchestration/config/schema/schema.js"
import { captureRuntimeConfigRequest } from "../../../../src/orchestration/config/request-config.js"
import { readWorkflowControl } from "../../../../src/workflows/vm/recovery/recovery-fold.js"
import { createCapabilities, createDeps, fixtureWorkflow, makeWorkflowDeps, seedWorkflowRequest, until } from "./_workflow-controller-fixtures.js"
import { capabilityAccessFor } from "../../../../src/orchestration/agent-runtime/tools/types.js"
import type { ProviderStreamEvent } from "../../../../src/orchestration/agent-runtime/llm/types.js"
import { acquireSessionSummaryIndex } from "../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import { resolveSessionSummaryDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSessionStatsReader } from "../../../../src/orchestration/modules/subscription-usage/session-stats.js"
import { newTestRunner } from "../../../helpers/agent-runner"
import { refusingLauncher } from "../../../helpers/launcher-fake"
import { asModelClient } from "../agent-runtime/_model-client"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller.js"
import { readOwedWork } from "../../../../src/orchestration/session/control/owed-work.js"
import { HOSTED_WORKFLOW_IN_FLIGHT_KIND, isHostedWorkflow, putHostedWorkflow } from "../../../../src/orchestration/session/control/hosted-workflow-cell.js"
import { WHOLE_WORKFLOW } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages.js"
import { launchFacts, UNLANDED, withExecutionEnvironments, workCopyEnvironment } from "../../../helpers/work-copy.js"
import { disposeWorkflowRuns, runContext, servedHosts, workflowRun } from "./_workflow-run-fixture.js"
import { projectFolders } from "../../../helpers/directories.js"

afterEach(disposeWorkflowRuns)

function abortReasons(run: Awaited<ReturnType<typeof workflowRun>>) {
  return run.ctx.store.read({ aggregateId: "workflow:child", types: ["workflow.aborted"] }).map(({ payload }) => payload.reason)
}

describe("workflow durable completion ownership", () => {
  it("does not release a resumed run for acknowledgement of its earlier start failure", async () => {
    const run = await workflowRun("fails", true)
    try {
      await run.resumed
      expect(run.ctx.store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
      run.continueRun()
      await run.reported
      await Bun.sleep(0)
      // The parent's committed notice of the start failure does not release the resumed run.
      expect(liveWorkflowControls(run.reader).map(control => control.workflowId)).toContain("child")
      expect(run.ctx.store.read({ aggregateId: "session:parent", types: ["workflow.tool_result.corrected"] })).toHaveLength(0)
      await run.reconcile()
      await run.ended
      // The resumed agent has no worker that hands off, so the run fails.
      expect(await run.tracking.done).toMatchObject({ status: "failed" })
      expect(liveWorkflowControl(run.reader, "child")).toBeUndefined()
      expect(run.ctx.store.read({ aggregateId: "session:parent", types: ["workflow.tool_result.corrected"] })).toHaveLength(1)
      expect(run.ctx.store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    } finally {
      run.continueRun()
      await run.workflowHosts.disposeAll("runtime")
    }
  })

  it.each([
    { firstReport: "pending", revision: "advanced" },
    { firstReport: "fails", revision: "original" },
  ] as const)("keeps a zero-agent run owed until the parent acknowledges the $revision revision (first report: $firstReport)", async ({ firstReport, revision }) => {
    const run = await workflowRun(firstReport)
    try {
      await run.reported
      await Bun.sleep(0)
      expect(liveWorkflowControls(run.reader).map(control => control.workflowId)).toContain("child")
      expect(run.workflowHosts.isRunning("child")).toBe(true)
      expect(run.reports()).toBe(1)
      expect(run.ctx.store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] })).toHaveLength(0)

      if (revision === "advanced") {
        // A writer can advance the terminal revision before the parent's sweep.
        const terminal = await readWorkflowControl(run.reader, "child")
        expect(terminal.status).toBe("completed")
        await run.ctx.store.append({
          aggregateId: "workflow:child", sessionId: "child", type: "budget.process.started", version: 1, actor: "flywheel",
          timestamp: Date.now(), payload: {},
        })
        expect((await readWorkflowControl(run.reader, "child")).aggregateSeq).toBe(terminal.aggregateSeq + 1)
      }
      expect((await run.reconcile()).durableTerminalChildSessionIds).toEqual(["child"])
      await run.ended
      expect(await run.tracking.done).toMatchObject({ status: "completed" })
      expect(liveWorkflowControl(run.reader, "child")).toBeUndefined()
      expect(run.ctx.store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] })).toHaveLength(1)
      expect(run.ctx.store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    } finally {
      await run.workflowHosts.disposeAll("runtime")
    }
  })

  // The delayed report stands for a parent reconciliation that waits on
  // the parent's turn, and that turn can be the one that asks for the Stop
  // and then a Resume, which waits for the teardown.
  // Completed control is final (PI-INTERACTION-022), so the Stop ends the
  // completed wait and records no abort.
  it("records no Cancel of a completed run that waits on a delayed parent report", async () => {
    const run = await workflowRun("delayed")
    try {
      await until(() => run.reports() === 1, "the zero-agent completion report")
      expect(liveWorkflowControls(run.reader).map(control => control.workflowId)).toContain("child")
      // A completed workflow is final, so its Cancel changes nothing (PI-INTERACTION-022).
      await run.lifecycle.stopLaunch("child", "person")
      expect(run.ctx.store.read({ aggregateId: "session:parent", types: ["tool.result.recorded"] })).toEqual([])
      run.releaseReport()
      expect(await run.tracking.done).toMatchObject({ status: "completed" })
      await run.ended
      expect(liveWorkflowControl(run.reader, "child")).toBeUndefined()
      expect(abortReasons(run)).toEqual([])
      expect((await readWorkflowControl(run.reader, "child")).status).toBe("completed")
    } finally {
      run.releaseReport()
      await run.workflowHosts.disposeAll("runtime")
    }
  })

  it("joins exit disposal without aborting a completed run that still waits for parent acknowledgement", async () => {
    const run = await workflowRun("pending")
    await run.reported
    expect(liveWorkflowControls(run.reader).map(control => control.workflowId)).toContain("child")
    await run.workflowHosts.disposeAll("exit")
    expect(liveWorkflowControl(run.reader, "child")).toBeUndefined()
    expect(abortReasons(run)).toEqual([])
    expect((await readWorkflowControl(run.reader, "child")).status).toBe("completed")
  })
})

describe("a Cancel of a workflow whose agent has work that cannot land", () => {
  /** A running workflow whose one agent streams until its runner aborts it, in the environment that `open` answers. */
  async function streamingRun(answer: (launch: ExecutionEnvironmentLaunch) => ExecutionEnvironment | undefined) {
    const workflow = loadedWorkflow({ id: "work", name: "Work", phases: [{ phase: "work", brief: "Do the work.", name: "Work", writes: [], needs_this_computer: true }] }, { layer: "session" })
    const base = makeWorkflowDeps()
    const opened: ExecutionEnvironmentLaunch[] = []
    const modules = withExecutionEnvironments(base.moduleSelection(), async (launch) => { opened.push(launch); return answer(launch) })
    const streaming = Promise.withResolvers<void>()
    const workflowDeps: WorkflowDeps = {
      ...base,
      moduleSelection: () => modules,
      createAgent(options) {
        if (options.purpose.kind !== "workflow-agent") return base.createAgent(options)
        return newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "" }, async () => asModelClient({
          accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
          async *streamWithTools({ signal }) {
            yield { kind: "text_delta", text: "working", blockKey: "text" }
            streaming.resolve()
            await new Promise<void>((resolve) => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }) })
          },
        }), undefined, base.captureProviderConnection)
      },
    }
    const run = await workflowRun("pending", false, "Work", { workflow, workflowDeps })
    await streaming.promise
    const conversation = (sessionId: string) => JSON.stringify(run.ctx.store.read({ sessionId }).filter(({ aggregateId }) => aggregateId.startsWith("conversation:")).map(({ payload }) => payload))
    return { ...run, modules, opened, conversation }
  }

  it.each(["person", "agent"] as const)("by the %s ends the environment for good and tells the parent the files and the kept copy after the teardown", async (stoppedBy) => {
    const copy = workCopyEnvironment({ land: () => UNLANDED })
    const run = await streamingRun(() => copy.environment)
    await run.lifecycle.stopLaunch("child", stoppedBy)
    // The Cancel is the call's result before the teardown ends.
    expect(await run.tracking.done).toMatchObject({ status: stoppedBy === "person" ? "stopped" : "cancelled" })
    await run.ended
    await until(() => run.conversation("parent").includes("refs/kept/1"), "the parent's notice of the work that did not land")
    expect(copy.log).toEqual(["land end", "release settled"])
    expect(run.conversation("parent")).toContain("src/a.ts still conflicts")
    expect(run.ctx.store.readInFlight("parent", QUEUED_BACKGROUND_NOTIFICATION_IN_FLIGHT_KIND)).toEqual([])
    expect(abortReasons(run)).toHaveLength(1)
  })

  it.each([
    ["an exit", false, ["release handed_over"]],
    ["a person's Interrupt and an exit", true, ["land pause", "release paused"]],
  ] as const)("after %s lands the work that the agent's environment keeps, with the facts of its launch, and tells the parent", async (_case, interrupted, before) => {
    const copy = workCopyEnvironment({ land: () => UNLANDED })
    const run = await streamingRun(() => copy.environment)
    const runner = run.workflowHosts.get("child")!
    if (interrupted) expect(await runner.interrupt("person")).toBe(true)
    await runner.interruptForExit()
    await run.workflowHosts.disposeAll("exit")
    expect(copy.log).toEqual([...before])

    using _installed = spyOn(moduleComposition, "composeFirstPartyModules").mockReturnValue(run.modules)
    await run.lifecycle.stopLaunch("child", "person")
    await until(() => run.conversation("parent").includes("refs/kept/1"), "the parent's notice of the work that did not land")
    expect(copy.log).toEqual([...before, "land end", "release settled"])
    const [first, again] = run.opened.map(launchFacts)
    expect(first).toMatchObject({ needsThisComputer: true, executionCwd: run.ctx.baseDir })
    expect(again).toEqual({ ...first!, continued: true, settles: true })
    expect(run.conversation("parent")).toContain("src/a.ts still conflicts")
    await until(() => run.conversation(first!.sessionId).includes("refs/kept/1"), "the entry in the agent's own conversation")
    expect(run.workflowHosts.isRunning("child")).toBe(false)
  })

  it("after an exit says nothing about an agent that has no environment of its own", async () => {
    const run = await streamingRun(() => undefined)
    await run.workflowHosts.get("child")!.interruptForExit()
    await run.workflowHosts.disposeAll("exit")
    using _installed = spyOn(moduleComposition, "composeFirstPartyModules").mockReturnValue(run.modules)
    const reports = run.reports()
    await run.lifecycle.stopLaunch("child", "person")
    await until(() => run.opened.length === 2, "the open that lands")
    await Bun.sleep(5)
    expect(run.conversation("parent")).not.toContain("is not in the project")
    // The Cancel's own sweep, and none after a teardown that left nothing.
    expect(run.reports()).toBe(reports + 1)
  })
})

describe("continuing a served workflow after exit", () => {
  it.each(["no cut", "whole-run Interrupt", "Cancel"] as const)("%s decides whether the run continues with its existing retry limit", async (cut) => {
    const workflow = loadedWorkflow({
      id: "work", name: "Work",
      phases: [{ phase: "work", brief: "Do the work.", writes: [], retry: { max: 2, stuck: false } }],
    }, { layer: "session" })
    const base = makeWorkflowDeps()
    const attempts: string[] = []
    let retryStreaming = false
    const workflowDeps: WorkflowDeps = {
      ...base,
      createAgent(options) {
        if (options.purpose.kind !== "workflow-agent") return base.createAgent(options)
        attempts.push(options.purpose.workflowAttemptId)
        const parkOnExit = attempts.length === 2
        return newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "" }, async () => asModelClient({
          accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
          async *streamWithTools({ signal }) {
            yield { kind: "text_delta", text: "No handoff.", blockKey: "text" }
            if (!parkOnExit) {
              yield { kind: "done", stopReason: "end_turn" }
              return
            }
            retryStreaming = true
            await new Promise<void>((resolve) => {
              if (signal?.aborted) resolve()
              else signal?.addEventListener("abort", () => resolve(), { once: true })
            })
          },
        }), undefined, base.captureProviderConnection)
      },
    }
    const { ctx, reader, workflowHosts, lifecycle, reconcile } = await workflowRun("pending", false, "Work", { workflow, workflowDeps })
    await until(() => retryStreaming, "the retry's model stream")
    const [first, retry] = attempts
    if (!first || !retry) throw new Error("The workflow did not start both attempts")
    expect(retry).not.toBe(first)
    const runner = workflowHosts.get("child")!
    if (cut === "whole-run Interrupt") expect(await runner.interrupt("person")).toBe(true)
    await runner.interruptForExit()
    await workflowHosts.disposeAll("exit")

    expect((await readWorkflowControl(reader, "child")).status).toBe("paused")
    if (cut === "whole-run Interrupt") {
      expect(await workflowRunReader(reader).readCut("child")).toMatchObject({ by: "person" })
    } else {
      expect(await readOwedWork(reader, "child")).toEqual({ kind: "workflow", workflowId: "child" })
    }
    if (cut === "Cancel") await lifecycle.stopLaunch("child", "person")
    if (cut !== "no cut") {
      expect(await readOwedWork(reader, "child")).toBeUndefined()
      expect(attempts).toHaveLength(2)
      return
    }

    const successorHosts = servedHosts(ctx, reader)
    const successor = createWorkflowController(createDeps({
      ...ctx, workflowHosts: successorHosts, ...projectFolders(ctx.baseDir), executionCwd: ctx.baseDir,
      eventReader: reader, projectionReader: reader, eventWriter: ctx.store,
      prepareWorkflowDeps: async () => workflowDeps,
      reconcileChildSessionCompletions: reconcile,
    }))
    expect(await successor.resumeWorkflow("child", WHOLE_WORKFLOW, { wake: "exit" })).toEqual({ kind: "resumed", sessionId: "child" })
    await until(() => !successorHosts.isRunning("child"), "the resumed retry's failure and host teardown")
    expect((await readWorkflowControl(reader, "child")).status).toBe("failed")
    expect(attempts).toEqual([first, retry, retry])
    expect(ctx.store.read({ aggregateId: "workflow:child", types: ["attempt.retry_inserted"] })).toHaveLength(1)
  })
})

describe("served workflow host ownership on state failure", () => {
  it.each(["exit", "person", "earlier exit"] as const)("settles a preparation overtaken by %s without starting the run", async (cause) => {
    const ctx = runContext()
    const reader = ctx.runtime.runSync(EventReaderService)
    const id = "preparing-workflow"
    const deps = createDeps({ manager: ctx.manager, ...projectFolders(ctx.baseDir), eventReader: reader, projectionReader: reader, eventWriter: ctx.store })
    await seedWorkflowRequest(deps, id, "Check a waiting preparation.")
    const workflow = await fixtureWorkflow(deps)
    const workflowDeps = makeWorkflowDeps()
    const collection = servedHosts(ctx, reader)
    const preparing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    if (cause === "earlier exit") await putHostedWorkflow(ctx.store, id)
    const options = {
      sessionId: id, workflow, description: "Check a waiting preparation.", startMode: "launch" as const,
      ...projectFolders(ctx.baseDir), executionCwd: ctx.baseDir, manager: ctx.manager,
      workflowDeps: { ...workflowDeps, definitionRevision: workflowDeps.definitions.captureRevision() },
      async onPrepared() {
        preparing.resolve()
        await release.promise
        if (cause === "earlier exit") throw new Error("Preparation refused")
      },
    }
    const starting = collection.start(options)
    let closing: Promise<void> | undefined
    try {
      await Promise.race([preparing.promise, starting.then(() => { throw new Error("Run started before preparation was held") })])
      closing = cause === "earlier exit" ? undefined : collection.remove(id, cause)
      release.resolve()
      await expect(starting).rejects.toThrow(cause === "earlier exit" ? "Preparation refused" : "released during preparation")
      await closing
      expect(collection.allIds()).toEqual([])
      expect(await readOwedWork(reader, id)).toEqual(cause === "person" ? undefined : { kind: "workflow", workflowId: id })
      if (cause === "person") {
        await collection.start({
          ...options, startMode: "operator_resume", wake: "exit",
          onPrepared: () => { throw new Error("A stale exit wake prepared a host") },
        })
        expect(await readOwedWork(reader, id)).toBeUndefined()
      }
    } finally {
      release.resolve()
      await Promise.allSettled([starting, closing])
    }
  })

  it.each(["hosted read", "preparation drop", "settlement drop"] as const)("releases the host after a refused %s", async (failure) => {
    const ctx = runContext()
    const reader = ctx.runtime.runSync(EventReaderService)
    const workflow = loadedWorkflow({
      id: "empty-list", name: "Empty list",
      input: { fields: { items: { type: "list", description: "Targets", max: 1, unique: "id", of: { type: "object", fields: { id: { type: "string", description: "Target" } } } } } },
      phases: [{ phase: "work", over: "input.items", brief: "Do the work.", writes: [] }],
    })
    const deps = makeWorkflowDeps()
    const definitionRevision = deps.definitions.captureRevision()
    const prepared = await prepareWorkflowLaunch({
      workflow, description: "No targets", deps, authProfileId: "default", projectRoot: ctx.baseDir, definitionRevision, input: { items: [] },
    })
    const parentSessionId = await ctx.manager.createChat({ name: "Parent" })
    const parent = await ctx.manager.read(parentSessionId)
    if (parent?.kind !== "chat") throw new Error("missing parent")
    const id = await ctx.manager.publishWorkflow({
      id: "child", ...prepared, summary: workflow.name, facts: prepared.workflowFacts,
      launchedFrom: { parentSessionId, conversationId: parent.conversationId, toolUseId: "launch" },
    })
    const dropping = Promise.withResolvers<void>()
    const refuseDrop = Promise.withResolvers<void>()
    const error = new Error("state Worker refused the hosted cell request")
    const writer = ctx.runtime.runSync(EventStoreWriterService)
    let refusedRead = false
    const collection = createWorkflowHosts({
      runtime: ctx.runtime, served: true, attachChildProjection: childSessionProjectionAttachment(ctx.sessionStore),
      projectionReader: {
        ...reader,
        async readInFlight(sessionId, kind) {
          if (kind === HOSTED_WORKFLOW_IN_FLIGHT_KIND && failure === "hosted read" && !refusedRead) {
            refusedRead = true
            throw error
          }
          return reader.readInFlight(sessionId, kind)
        },
      },
      writer: {
        ...writer,
        async dropInFlight(...args) {
          if (failure === "hosted read") return writer.dropInFlight(...args)
          dropping.resolve()
          await refuseDrop.promise
          throw error
        },
      },
    })
    const options = {
      sessionId: id, workflow, description: prepared.description, startMode: "launch" as const,
      ...projectFolders(ctx.baseDir), executionCwd: ctx.baseDir, manager: ctx.manager,
      workflowDeps: { ...deps, definitionRevision },
      onPrepared: () => { if (failure === "preparation drop") throw new Error("start refused") },
    }
    try {
      const starting = collection.start(options)
      if (failure === "hosted read") {
        await expect(starting).rejects.toThrow(error)
        expect(collection.allIds()).toEqual([])
        expect(await isHostedWorkflow(reader, id)).toBe(false)
        expect(await collection.start(options)).toBe(id)
        return
      }
      if (failure === "preparation drop") {
        await dropping.promise
        const aborting = collection.abort(id, "person")
        refuseDrop.resolve()
        await expect(starting).rejects.toThrow(error)
        expect(collection.allIds()).toEqual([])
        expect(await aborting).toBe(true)
      } else {
        expect(await starting).toBe(id)
        await dropping.promise
        refuseDrop.resolve()
        await Bun.sleep(0)
        expect(collection.allIds()).toEqual([])
      }
      expect(await isHostedWorkflow(reader, id)).toBe(true)
      await collection.disposeAll("runtime")
    } finally {
      refuseDrop.resolve()
      // A failed assertion can leave a live runner or reveal a leaked
      // reservation that has no runner and cannot be joined.
      if (collection.isRunning(id)) await collection.disposeAll("runtime").catch(() => {})
    }
  })
})

// The subagents table belongs to the subagents module, so the kernel config type does not declare it; a returned
// value, unlike an inline literal, is not checked for excess properties.
function configWith(disabled_types: readonly string[]) {
  return { ...CONFIG_DEFAULTS, subagents: { disabled_types } }
}

describe("workflow agents and agent types", () => {
  // The run is published with every agent type on; the live configuration turns the reviewer type off before the
  // host starts the agent, as a person's change after launch admission does.
  it("never starts an agent as a persona whose type was turned off after launch", async () => {
    const workflow = loadedWorkflow({
      id: "review", name: "Review", phases: [{ phase: "review", persona: "reviewer-code-quality", brief: "Review the change.", writes: [] }],
    })
    const base = makeWorkflowDeps()
    let disabled: readonly string[] = []
    let built = 0
    const workflowDeps = {
      ...base,
      captureRuntimeConfig: () => captureRuntimeConfigRequest({ revision: 0, config: configWith(disabled), warnings: [], diagnostics: [], sourceIdentity: "test", status: { kind: "valid" } }, "default"),
      createAgent: (options: Parameters<typeof base.createAgent>[0]) => { built += 1; return base.createAgent(options) },
    }
    const run = await workflowRun("pending", false, "Review", { workflow, workflowDeps, beforeStart: () => { disabled = ["reviewer"] } })
    try {
      await run.reported
      await run.reconcile()
      await run.ended
      expect(await run.tracking.done).toMatchObject({ status: "failed" })
      expect(JSON.stringify(run.ctx.store.read({ aggregateId: "workflow:child" }).map(({ payload }) => payload))).toContain("agent type reviewer is turned off. Remove it from subagents.disabled_types in flywheel.toml to turn it on")
      expect(built).toBe(0)
    } finally {
      await run.workflowHosts.disposeAll("runtime")
    }
  })
})

describe("a workflow agent's learning", () => {
  // The run admits every module, learning included, under a capability boundary, and the live configuration
  // keeps the default review interval of 10 model calls, which the agent passes before its handoff.
  it("starts no learning review for an agent that completes after more model calls than the review interval", async () => {
    const workflow = loadedWorkflow({
      id: "work", name: "Work", phases: [{ phase: "work", brief: "Do the work.", writes: [] }],
    })
    const base = makeWorkflowDeps()
    const purposes: string[] = []
    let requests = 0
    const respond = (): ProviderStreamEvent[] => requests <= 10
      ? [{ kind: "tool_use", toolCall: { id: `read-${requests}`, name: "read", input: { file_path: "missing.txt" } } }, { kind: "done", stopReason: "tool_use" }]
      : [{ kind: "tool_use", toolCall: { id: "handoff-1", name: "handoff", input: { summary: "done" } } }, { kind: "done", stopReason: "tool_use" }]
    const workflowDeps: WorkflowDeps = {
      ...base,
      capabilityAccess: capabilityAccessFor(createCapabilities()),
      createAgent: (options) => {
        purposes.push(options.purpose.kind)
        if (options.purpose.kind !== "workflow-agent") return base.createAgent(options)
        return newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "" }, async () => asModelClient({
          accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
          async *streamWithTools() { requests += 1; yield* respond() },
        }), undefined, base.captureProviderConnection)
      },
    }
    const run = await workflowRun("pending", false, "Work", { workflow, workflowDeps })
    try {
      await run.reported
      await run.reconcile()
      await run.ended
      expect(await run.tracking.done).toMatchObject({ status: "completed" })
    } finally {
      // Disposal joins every background job of the run, as a review that outlived its agent once was.
      await run.workflowHosts.disposeAll("runtime")
    }
    expect(requests).toBe(11)
    expect(purposes).toEqual(["workflow-agent"])
    expect(run.ctx.store.read({ types: ["skill.review.completed"] })).toEqual([])
  })
})

/** A one-agent run whose agent calls one tool in each request, then hands off; the messages of each request it sent,
 *  serialized. `usages` holds the usage that each request before the handoff reports. A request whose messages end in
 *  the checkpoint instruction saves the checkpoint, and every other one reads a file. */
async function agentRequests(config: Parameters<typeof captureRuntimeConfigRequest>[0]["config"], usages: readonly { readonly inputTokens: number; readonly outputTokens: number }[]) {
  const workflow = loadedWorkflow({
    id: "work", name: "Work", phases: [{ phase: "work", brief: "Do the work.", writes: [] }],
  })
  const base = makeWorkflowDeps()
  const requests: string[] = []
  const respond = (last: string): ProviderStreamEvent[] => {
    const usage = usages[requests.length - 1]
    if (usage) return [
      ...last.includes("context_window_reminder")
        ? completeSave("Reading.", `save-${requests.length}`)
        : [{ kind: "tool_use" as const, toolCall: { id: `read-${requests.length}`, name: "read", input: { file_path: `missing-${requests.length}.txt` } } }],
      { kind: "usage", final: true, ...usage, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0 },
      { kind: "done", stopReason: "tool_use" },
    ]
    return [{ kind: "tool_use", toolCall: { id: "handoff-1", name: "handoff", input: { summary: "done" } } }, { kind: "done", stopReason: "tool_use" }]
  }
  const captureRuntimeConfig = () => captureRuntimeConfigRequest({ revision: 0, config, warnings: [], diagnostics: [], sourceIdentity: "test", status: { kind: "valid" } }, "default")
  const workflowDeps: WorkflowDeps = {
    ...base,
    captureRuntimeConfig,
    createAgent: (options) => newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "" }, async () => asModelClient({
      accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools(stream) { requests.push(JSON.stringify(stream.messages)); yield* respond(JSON.stringify(stream.messages.at(-1))) },
    }), undefined, async (...args) => ({ ...await base.captureProviderConnection(...args), runtimeConfig: captureRuntimeConfig() })), // Each request runs under the config that its provider capture carries.
  }
  const run = await workflowRun("pending", false, "Work", { workflow, workflowDeps })
  try {
    await run.reported
    await run.reconcile()
    await run.ended
    expect(await run.tracking.done).toMatchObject({ status: "completed" })
  } finally {
    await run.workflowHosts.disposeAll("runtime")
  }
  return { requests, run }
}

describe("a workflow agent's batch notices", () => {
  it("warns a workflow agent once in each context before its reset, and never opens the fresh context with the warning", async () => {
    // The agent's session measures the context of each request as the request starts, from the usage that the
    // provider reported for the one before it. The context resets at 50,000 of the window's 100,000 tokens.
    const at = (inputTokens: number) => ({ inputTokens, outputTokens: 10 })
    const { requests } = await agentRequests({ ...CONFIG_DEFAULTS, proactive_compaction_threshold: 50_000 }, [
      at(35_000), at(36_000), at(60_000), // Read, read above the mark, read past the reset size.
      at(45_000), // Save the checkpoint. The provider counts less than the estimate that started the save.
      at(35_000), at(36_000), at(37_000), // Read in the fresh context.
    ])
    expect(requests).toHaveLength(8)
    const notices = requests.map((messages) => messages.split("<context_pressure_notice>").length - 1)
    expect(notices).toEqual([0, 0, 1, 1, 0, 0, 1, 1])
    expect(requests[2]).toMatch(/Your context holds about 35,000 tokens and resets at about 50,000\..* to a file in your scratchpad directory/)
    expect(requests[3]).toContain("context_window_reminder")
    expect(requests[4]).toContain("A fresh context window has started")
  })

  it("reports the member totals against a workflow token budget of 1,000, and the remaining attempts that the gate reads", async () => {
    const budget = { max_invocations: 3, max_tokens: 1_000, max_wall_clock_minutes: 0 }
    const { requests, run } = await agentRequests({ ...CONFIG_DEFAULTS, budget }, [{ inputTokens: 800, outputTokens: 100 }])
    // The gate counts the attempts that the workflow's own aggregate records.
    const attempts = run.ctx.store.read({ aggregateId: "workflow:child", types: ["budget.invocation.recorded"] }).length
    expect(attempts).toBe(1)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain("Workflow budget running low: 2 attempts and 100 tokens remain.")
  })
})

describe("workflow naming", () => {
  it("names a run by its launch summary and generates no title", async () => {
    const run = await workflowRun("pending", false, "Empty sweep")
    try {
      await run.reported
      expect(await workflowRunReader(run.reader).read("child")).toMatchObject({ label: "Empty sweep", shortLabel: "Empty sweep", name: "Empty sweep" })
      expect(run.names).toEqual([])
    } finally {
      await run.workflowHosts.disposeAll("runtime")
    }
  })

  it("generates a title for a run whose launch gave no summary", async () => {
    const run = await workflowRun("pending")
    try {
      await run.reported
      expect(await workflowRunReader(run.reader).read("child")).toMatchObject({ label: "No targets", name: "No targets" })
      expect(run.names[0]).toEqual({ label: "No targets", shortLabel: "No Targets" })
    } finally {
      await run.workflowHosts.disposeAll("runtime")
    }
  })

  it("records a run's title request in the workflow and charges it there, and the launching chat's Stats count it", async () => {
    const base = makeWorkflowDeps()
    const titled = Promise.withResolvers<void>()
    const workflowDeps: WorkflowDeps = {
      ...base,
      createAgent: (options) => {
        const agent = newTestRunner({
          ...options, agentRegistry: new Map(), agentsMd: "", runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher },
          usageProfile: {
            profileId: "default", authorityIncarnation: "test",
            acquireAuthority: async (profileId) => ({ profileId, authorityIncarnation: "test", append: async () => ({ kind: "appended" as const }), release: async () => {} }),
          },
        }, async () => asModelClient({
          accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
          accessProviderCandidate: { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }, credentialLineage: "00000000-0000-4000-8000-000000000002",
          priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
          async *streamWithTools() {
            yield { kind: "text_delta", text: "TITLE: Empty target sweep\nSHORT: Sweep", blockKey: "title" }
            yield { kind: "usage", final: true, inputTokens: 40, outputTokens: 8, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0 }
            yield { kind: "done", stopReason: "end_turn" }
          },
        }), undefined, base.captureProviderConnection)
        if (options.purpose.kind === "session-title") void agent.done.then(() => { titled.resolve() })
        return agent
      },
    }
    const run = await workflowRun("pending", false, undefined, { workflowDeps })
    try {
      await run.reported
      await titled.promise
      await until(() => run.names.length === 2, "the generated title")
      expect(run.names[1]).toEqual({ label: "Empty target sweep", shortLabel: "Sweep" })
      const recorded = (aggregateId: string) => run.ctx.store.read({ aggregateId, types: ["prompt.assembled", "model.usage.measured"] }).map(({ type, payload }) => [type, payload.requestPurpose])
      expect(recorded("workflow:child")).toEqual([["prompt.assembled", "session-title"], ["model.usage.measured", "session-title"]])
      expect(recorded("session:child")).toEqual([])
      const summary = acquireSessionSummaryIndex(resolveSessionSummaryDbFile(projectFolders(run.ctx.baseDir).stateDir), run.reader)
      try {
        await summary.replay()
        expect(await createSessionStatsReader(() => summary)("parent")).toMatchObject({
          descendantCount: 0, totals: { attempts: 1, tokens: { input: 40, output: 8 } }, ownRequests: [{ purpose: "session-title", attempts: 1 }],
        })
      } finally {
        await summary.dispose()
      }
      // The facts of the title stand between the run's control facts, and the run still replays as completed.
      expect((await readWorkflowControl(run.reader, "child")).status).toBe("completed")
    } finally {
      await run.workflowHosts.disposeAll("runtime")
    }
  })
})
