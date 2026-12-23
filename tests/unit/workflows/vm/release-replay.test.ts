import { describe, expect, it } from "bun:test"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js"
import { loadQueueFromEvents } from "../../../../src/workflows/vm/recovery/workflow-view.js"
import { workflowTree } from "../../../../src/workflows/vm/view/view-tree.js"
import histories from "./golden/release-histories.json"

// Complete workflow histories that the source of each release wrote when it
// ran canonical scenarios and a run over a list. A chat of v0.1.0 or later
// keeps its workflows, and replay proves the recorded bytes, so no later build
// can record these again. The releases cover each control version and
// proposal encoding before the current ones.
const RELEASES = [
  // A failed agent of an item fails the run only from encoding 14.
  { release: "v0.1.0", root: 12, encoding: 13, failedItem: "completed" },
  { release: "v0.1.2", root: 12, encoding: 14, failedItem: "failed" },
  { release: "v0.1.5", root: 13, encoding: 15, failedItem: "failed" },
] as const

const RUNS = [
  { run: "evaluation-retry-succeeds", attempts: ["work failed", "work completed"] },
  { run: "operator-shutdown-resume", attempts: ["one completed", "two completed"] },
  { run: "crash-after-committed-start", attempts: ["one completed", "two completed"] },
  { run: "mapped-failed-item", attempts: ["plan completed", "implement completed", "review failed", "implement completed", "review completed", "tail completed"] },
] as const

describe.each(RELEASES)("workflow histories of $release", ({ release, root, encoding, failedItem }) => {
  it.each(RUNS)("replays $run strictly and shows the view that it recorded", ({ run, attempts }) => {
    const facts: readonly StoredFact[] = histories[release][run]
    expect(facts.find(({ type }) => type === "workflow.control.initialized")?.version).toBe(root)
    expect(new Set(facts.filter(({ type }) => type === "workflow.control.committed").map(({ version }) => version))).toEqual(new Set([encoding]))

    const control = replayWorkflowControl(facts)
    const view = loadQueueFromEvents(facts)
    expect(control.status).toBe(run === "mapped-failed-item" ? failedItem : "completed")
    expect<string | undefined>(view?.status).toBe(control.status)
    expect(view?.attempts.map(({ definitionId, status }) => `${definitionId} ${status}`)).toEqual([...attempts])
    expect(view?.tree).toEqual(workflowTree(control))
  })
})
