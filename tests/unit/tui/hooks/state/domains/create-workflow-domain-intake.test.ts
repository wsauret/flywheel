import { describe, expect, spyOn, test } from "bun:test"
import { createMemo, createRenderEffect, createRoot, createSignal } from "solid-js"
import type { AttachedRuntimeClient, FrontendEvent } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { hold, IDLE, type Held } from "../../../../../../src/protocol/runtime/reading.js"
import { MODULE_DOMAIN_BINDINGS } from "../../../../../../src/protocol/client/modules/module-domain.js"
import { workflowViewCursor } from "../../../../../../src/protocol/modules/workflows.js"
import { RuntimeLaneLost } from "../../../../../../src/protocol/client/runtime/connection-failures.js"
import { createRuntimeUiPatchSequencer } from "../../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { createWorkflowDomainIntake } from "../../../../../../src/tui/hooks/state/domains/create-workflow-domain-intake.js"
import type { FrontendWorkflowView, LoadedWorkflowView } from "../../../../../../src/protocol/session/workflow-view-protocol-types.js"
import { fakeLanes, LANE_BREAK } from "../../../../../helpers/fake-lanes.js"
import { brokenReadingRule, shownOfHeld, type DrivenReading, type ReadingRuntime, type Scope } from "../../../../../helpers/reading-orders.js"
import { plainAgentTree } from "../../../../../helpers/workflow-view.js"
import { runtimeQuery } from "../../../../../helpers/runtime-dispatch.js"

function view(state: LoadedWorkflowView["state"]): LoadedWorkflowView {
  return { attempts: [], attemptsStatus: "loaded", state, tree: plainAgentTree([]) }
}
/** Counts how often a reader of `read` runs. The reader starts in this call. */
function countRuns(read: () => void): () => number {
  let runs = 0
  createRoot(() => createRenderEffect(() => { read(); runs++ }))
  return () => runs
}
/** A fake runtime; `failFirst` rejects the first read with that error. */
function runtime(failFirst?: Error) {
  const sequencer = createRuntimeUiPatchSequencer()
  const views = new Map<string, FrontendWorkflowView>()
  const reads: string[] = []
  let failure = failFirst
  let listener: ((event: FrontendEvent) => void) | undefined
  const lanes = fakeLanes()
  const client = {
    query: runtimeQuery({ workflowViewSnapshot: async (request) => {
      reads.push(request.workflowId)
      if (failure) { const error = failure; failure = undefined; throw error }
      return { snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: workflowViewCursor(request.workflowId) }), view: views.get(request.workflowId) ?? null }
    } }),
    subscribe(next: (event: FrontendEvent) => void) { listener = next; return () => { listener = undefined } },
    onLane: lanes.onLane,
  } satisfies Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
  return { client, views, reads, lanes, emit: (event: FrontendEvent) => listener?.(event),
    publish(workflowId: string, next: FrontendWorkflowView, miss = false) {
      views.set(workflowId, next)
      const patch = sequencer.publish({ cursor: workflowViewCursor(workflowId), payload: { kind: "workflow_view.updated", workflowView: next } })
      if (!miss) listener?.({ type: "patch", patch })
    },
  }
}

/** The plan that a workflow surface holds while the person moves between two workflows. */
function plan({ client, read }: ReadingRuntime): DrivenReading {
  return createRoot((dispose) => {
    const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, { ...client, query: runtimeQuery({
      workflowViewSnapshot: ({ workflowId }) => read(workflowId === "A" ? "A" : "B", ({ n, text }) => ({ snapshotPosition: n, view: { ...view("running"), name: text } })),
    }) })
    const [chosen, setChosen] = createSignal<Scope>("A")
    const held = createMemo<Held<FrontendWorkflowView | null>>((last) => hold(last, chosen(), cache.reading(chosen())), IDLE)
    let shown: { release(): void } | undefined
    return {
      choose(id) { shown?.release(); shown = cache.retain(id); setChosen(id) },
      retry: () => cache.refresh(chosen()),
      shown: () => shownOfHeld(held(), (value) => value?.attemptsStatus === "loaded" ? value.name ?? "" : ""),
      dispose,
    }
  })
}

describe("workflow domain intake", () => {
  test("a plan keeps the rules of a reading in every short order of events", async () => {
    expect(await brokenReadingRule(plan)).toBeUndefined()
  })
  test("holds independent aggregate cursors, repairs a gap, and keeps a released workflow current without another read", async () => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        f.views.set("a", view("running")); f.views.set("b", view("paused"))
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        const a = cache.retain("a")
        cache.retain("b")
        await Bun.sleep(0)
        expect(cache.view("a")).toEqual(view("running"))
        expect(cache.view("b")).toEqual(view("paused"))
        f.publish("a", view("paused"), true)
        f.publish("a", view("completed"))
        await Bun.sleep(0)
        expect(cache.view("a")).toEqual(view("completed"))
        expect(cache.view("b")).toEqual(view("paused"))
        a.release()
        const reads = [...f.reads]
        f.publish("a", view("failed"))
        expect(cache.view("a")).toEqual(view("failed"))
        cache.retain("a")
        expect(cache.view("a")).toEqual(view("failed"))
        await Bun.sleep(0)
        expect(f.reads).toEqual(reads)
      } finally { dispose() }
    })
  })
  test("an aggregate with no view is read once while held, without inventing a session", async () => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        const discovery = cache.retain("pending")
        const viewer = cache.retain("pending")
        await Bun.sleep(0)
        expect(cache.view("pending")).toBeUndefined()
        expect(f.reads).toEqual(["pending"])
        viewer.release()
        f.publish("pending", view("completed"))
        await Bun.sleep(0)
        expect(cache.view("pending")).toEqual(view("completed"))
        discovery.release()
      } finally { dispose() }
    })
  })
  test("a held workflow whose first read is lost with its lane reads again on the next lane and takes later patches", async () => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime(new RuntimeLaneLost(new Error("lane dropped")))
        f.views.set("a", view("running"))
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        cache.retain("a")
        await Bun.sleep(0)
        f.emit(LANE_BREAK); f.lanes.end(); f.lanes.open()
        await Bun.sleep(0)
        expect(cache.view("a")).toEqual(view("running"))
        expect(f.reads).toEqual(["a", "a"])
        f.publish("a", view("completed"))
        await Bun.sleep(0)
        expect(cache.view("a")).toEqual(view("completed"))
      } finally { dispose() }
    })
  })
  test.each(["patch", "lane"] as const)("history that the runtime cannot read keeps the last view and gives the reason, by %s, until a view or a refresh answers", async (path) => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        const broken = { attemptsStatus: "failed", reason: "Its saved progress cannot be read." } as const
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        f.views.set("a", view("running")); f.views.set("cold", broken)
        cache.retain("a"); cache.retain("cold")
        expect(cache.reading("a")).toEqual({ kind: "reading" })
        await Bun.sleep(0)
        const held = cache.view("a")
        expect(cache.reading("cold")).toEqual({ kind: "failed", cause: broken.reason })
        f.publish("a", broken, path === "lane")
        if (path === "lane") { f.emit(LANE_BREAK); f.lanes.end(); f.lanes.open(); await Bun.sleep(0) }
        expect(cache.reading("a")).toEqual({ kind: "ready", value: view("running"), newer: { kind: "failed", cause: broken.reason } })
        expect(cache.view("a")).toBe(held)
        f.views.set("a", view("running"))
        cache.refresh("a")
        expect(cache.reading("a")).toMatchObject({ newer: { kind: "reading" } })
        await Bun.sleep(0)
        expect(cache.reading("a")).toEqual({ kind: "ready", value: view("running") })
        expect(cache.view("a")).toBe(held)
        f.publish("cold", view("paused"))
        expect(cache.reading("cold")).toEqual({ kind: "ready", value: view("paused") })
      } finally { dispose() }
    })
  })
  test("a value reaches a reader that ran before the workflow was first held", async () => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        f.views.set("a", view("running"))
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        let seen: FrontendWorkflowView | undefined
        const runs = countRuns(() => { seen = cache.view("a") })
        expect([runs(), seen]).toEqual([1, undefined])
        cache.retain("a")
        await Bun.sleep(0)
        expect([runs(), seen]).toEqual([2, view("running")])
      } finally { dispose() }
    })
  })
  test.each([3, 30])("one patch costs no read and wakes one workflow's readers with %i workflows kept", async (count) => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        const ids = Array.from({ length: count }, (_, index) => `w${index}`)
        const binding = MODULE_DOMAIN_BINDINGS.workflow_view
        using fold = spyOn(binding, "payloadView")
        const cache = createWorkflowDomainIntake(binding, f.client)
        for (const id of ids) { f.views.set(id, view("running")); cache.retain(id).release() }
        await Bun.sleep(0)
        const readers = ids.map((id) => countRuns(() => cache.view(id)))
        const before = { reads: f.reads.length, runs: readers.map((runs) => runs()) }
        for (const state of ["paused", "running", "completed"] as const) f.publish("w0", view(state))
        expect(cache.view("w0")).toEqual(view("completed"))
        expect({ folds: fold.mock.calls.length, reads: f.reads.length - before.reads, wakes: readers.map((runs, index) => runs() - before.runs[index]!) })
          .toEqual({ folds: 3, reads: 0, wakes: ids.map((_, index) => index === 0 ? 3 : 0) })
      } finally { dispose() }
    })
  })
  test("a prepared workflow is read once and stays current until a card holds it", async () => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        f.views.set("a", view("running"))
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        cache.prepare("a")
        cache.prepare("a")
        await Bun.sleep(0)
        f.publish("a", view("paused"))
        cache.prepare("a")
        cache.retain("a")
        expect(cache.view("a")).toEqual(view("paused"))
        await Bun.sleep(0)
        expect(f.reads).toEqual(["a"])
      } finally { dispose() }
    })
  })
  // The runtime states a lost position either as a new lane or as an overflow.
  test.each(["lane", "overflow"] as const)("after a lost position (%s) a shown workflow reads at once, a named one when it is prepared, and any other keeps its value until a card holds it", async (loss) => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        for (const id of ["kept", "named", "shown"]) f.views.set(id, view("running"))
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        cache.retain("kept").release()
        cache.prepare("named")
        cache.retain("shown")
        await Bun.sleep(0)
        f.reads.length = 0
        for (const id of ["kept", "named", "shown"]) f.publish(id, view("paused"), true)
        if (loss === "lane") { f.emit(LANE_BREAK); f.lanes.end(); f.lanes.open() }
        else f.emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "runtime" }, position: 100, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "overflow" } } })
        await Bun.sleep(0)
        expect(f.reads).toEqual(["shown"])
        expect(["shown", "named", "kept"].map((id) => cache.view(id))).toEqual([view("paused"), view("running"), view("running")])
        cache.prepare("named")
        await Bun.sleep(0)
        expect(f.reads).toEqual(["shown", "named"])
        expect(cache.view("named")).toEqual(view("paused"))
        // A patch over the lost position proves nothing about what it followed.
        f.publish("kept", view("completed"))
        expect(cache.view("kept")).toEqual(view("running"))
        cache.retain("kept")
        expect(cache.view("kept")).toEqual(view("running"))
        await Bun.sleep(0)
        expect(cache.view("kept")).toEqual(view("completed"))
        expect(f.reads).toEqual(["shown", "named", "kept"])
      } finally { dispose() }
    })
  })
  test("drops the least recently used of more than 32 workflows that nothing shows, and never a shown one", async () => {
    await createRoot(async (dispose) => {
      try {
        const f = runtime()
        const ids = Array.from({ length: 32 }, (_, index) => `w${index}`)
        for (const id of ["shown", "extra", ...ids]) f.views.set(id, view("running"))
        const cache = createWorkflowDomainIntake(MODULE_DOMAIN_BINDINGS.workflow_view, f.client)
        const shown = cache.retain("shown")
        for (const id of ids) cache.prepare(id)
        await Bun.sleep(0)
        expect([...ids, "shown"].filter((id) => cache.view(id) === undefined)).toEqual([])
        cache.prepare("w0")
        cache.prepare("extra")
        await Bun.sleep(0)
        expect([...ids, "shown", "extra"].filter((id) => cache.view(id) === undefined)).toEqual(["w1"])
        shown.release()
        expect([...ids, "shown", "extra"].filter((id) => cache.view(id) === undefined)).toEqual(["w1", "w2"])
      } finally { dispose() }
    })
  })
})
