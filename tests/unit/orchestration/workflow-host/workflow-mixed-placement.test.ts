import { afterEach, expect, it } from "bun:test"
import type { WorkflowDeps } from "../../../../src/orchestration/agent-runtime/runner/workflow-deps.js"
import { placeAgent } from "../../../../src/orchestration/modules/cloud-agents/agents/placement.js"
import { workflowMembershipReader } from "../../../../src/orchestration/session/metadata/workflow-membership.js"
import { readWorkflowControl } from "../../../../src/workflows/vm/recovery/recovery-fold.js"
import { newTestRunner } from "../../../helpers/agent-runner.js"
import { refusingLauncher } from "../../../helpers/launcher-fake.js"
import { withExecutionEnvironments } from "../../../helpers/work-copy.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { asModelClient } from "../agent-runtime/_model-client.js"
import { makeWorkflowDeps } from "./_workflow-controller-fixtures.js"
import { disposeWorkflowRuns, workflowRun } from "./_workflow-run-fixture.js"

afterEach(disposeWorkflowRuns)

it("places the agents of one phase apart: the ordinary one on a cloud machine and only the one that needs it on the project's computer", async () => {
  const workflow = loadedWorkflow({ id: "mixed", name: "Mixed", phases: [{ phase: "check", brief: "Check the work.", agents: ["build", { agent: "uat", needs_this_computer: true }] }] })
  const base = makeWorkflowDeps()
  // The shipped placement decides and records. No machine starts, so each agent then runs here.
  const modules = withExecutionEnvironments(base.moduleSelection(), async (launch) => {
    await placeAgent({
      launch, reader: run.reader, writer: run.ctx.store, hasImage: () => true,
      project: { profile: "work", region: "us-west-2", account: "123456789012", agents: "cloud-machines", environment_files: [] },
      workTreeOf: async () => ({ top: run.ctx.baseDir, repository: run.ctx.baseDir }),
    })
    return undefined
  })
  const workflowDeps: WorkflowDeps = {
    ...base,
    moduleSelection: () => modules,
    createAgent: (options) => newTestRunner({ ...options, runtimeSurfaces: { ...options.runtimeSurfaces, launcher: refusingLauncher }, agentRegistry: new Map(), agentsMd: "" }, async () => asModelClient({
      accessProvider: "openai_api", modelFamily: "openai", model: "gpt-5.4", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
      priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
      async *streamWithTools() {
        yield { kind: "tool_use", toolCall: { id: "handoff-1", name: "handoff", input: { summary: "done" } } }
        yield { kind: "done", stopReason: "tool_use" }
      },
    }), undefined, base.captureProviderConnection),
  }
  const run = await workflowRun("pending", false, "Mixed", { workflow, workflowDeps })
  await run.reported
  await run.reconcile()
  await run.ended
  expect(await run.tracking.done).toMatchObject({ status: "completed" })
  const { attempts } = await readWorkflowControl(run.reader, "child")
  const placements = await Promise.all(attempts.map(async ({ id, definitionId }) => {
    const member = await workflowMembershipReader(run.reader).attempt("child", id)
    return [definitionId, run.ctx.store.read({ aggregateId: `session:${member?.sessionId}`, types: ["cloud_machine.placed"] }).map(({ payload }) => payload)]
  }))
  expect(Object.fromEntries(placements)).toEqual({
    build: [{ place: "cloud-machine", account: "123456789012", region: "us-west-2", workTree: run.ctx.baseDir }],
    uat: [{ place: "this-computer", because: "launch" }],
  })
})
