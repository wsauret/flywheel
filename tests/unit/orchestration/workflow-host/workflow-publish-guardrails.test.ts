import { describe, expect, it } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish.js"
import { makeWorkflowDeps } from "./_workflow-controller-fixtures.js"
import { WorkflowStructureRejectedError } from "../../../../src/workflows/vm/graph/structural-admission.js"
import { nonEmpty } from "../../../helpers/non-empty.js"
import type { WorkflowDefinition } from "../../../../src/workflows/schema/workflow-schema.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"

const LINEAR_WORKFLOW = loadedWorkflow({
  id: "linear-guardrails",
  name: "Linear guardrails",
  phases: ["prepare", "work", "review"].map((phase) => ({ phase, brief: `Do the ${phase} task.`, writes: [] })),
})

/** Never created: persona resolution under it sees no `.flywheel/agents`. */
const PROJECT_CWD = join(tmpdir(), "flywheel-launch-guardrails-none")

async function prepareLaunch(workflow: WorkflowDefinition, deps = makeWorkflowDeps()) {
  const prepared = await prepareWorkflowLaunch({
    authProfileId: "default",
    workflow,
    description: "guardrail resolution",
    deps: { ...deps, captureRuntimeConfig: () => ({ ...deps.captureRuntimeConfig(), workflow: { max_attempts: 4 } }) },
    projectRoot: PROJECT_CWD,
    definitionRevision: deps.definitions.captureRevision(),
  })
  const initialized = prepared.workflowFacts.find(({ type }) => type === "workflow.control.initialized")
  if (initialized?.type !== "workflow.control.initialized") throw new Error("launch published no control fact")
  const { guardrails } = initialized.payload.control
  if (!("maxAttempts" in guardrails)) throw new Error("launch published control of a version before phases")
  return { guardrails, worstCaseAttempts: prepared.worstCaseAttempts }
}

describe("workflow launch guardrails", () => {

  it("uses configured and default guardrails unless the workflow overrides them, and caps retry attempts", async () => {
    const base = LINEAR_WORKFLOW
    // Three phases, and four more tries of the last: seven attempts at most.
    const last = base.phases.at(-1)
    if (last === undefined || "repeat" in last) throw new Error("linear workflow does not end with a phase")
    const retried = { ...base, id: "retried", name: "Retried", phases: nonEmpty([...base.phases.slice(0, -1), { ...last, retry: { max: 5, stuck: false } }]) }
    const declared = { ...retried, guardrails: { max_attempts: 200, max_inserts: 120 } }
    const deps = makeWorkflowDeps()
    expect(await prepareLaunch(retried, deps)).toMatchObject({
      guardrails: { maxAttempts: 4, maxMutationsPerAttempt: 3, maxInserts: 20 }, worstCaseAttempts: 4,
    })
    expect(await prepareLaunch(declared, deps)).toMatchObject({
      guardrails: { maxAttempts: 200, maxMutationsPerAttempt: 3, maxInserts: 120 }, worstCaseAttempts: 7,
    })
  })

  it("rejects a workflow whose required phases exceed its declared attempt limit", async () => {
    const launch = prepareLaunch({ ...LINEAR_WORKFLOW, guardrails: { max_attempts: 1 } })
    await expect(launch).rejects.toBeInstanceOf(WorkflowStructureRejectedError)
    await expect(launch).rejects.toMatchObject({ findings: [{ name: "attempt_limit_overrun" }] })
  })
})
