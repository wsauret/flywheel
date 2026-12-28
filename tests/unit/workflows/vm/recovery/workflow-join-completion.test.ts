import { describe, expect, it } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { readAdvancingCompletionEvidence, readTerminalHandoff, readWorkflowCompletionEvidence, workflowCompletionContent, workflowCompletionContents } from "../../../../../src/workflows/vm/recovery/workflow-completion.js"
import { loadQueueFromEvents } from "../../../../../src/workflows/vm/recovery/workflow-view.js"
import { loadedWorkflow } from "../../../../helpers/workflow-files.js"
import { createMemoryStore, initialFacts, testHost } from "../host-test-support.js"

describe("workflow completion with joins", () => {
  // Reconciliation compares the stored words byte for byte, so the parent's cap on a join is part of them.
  it("names each join result that the parent's 64 KB cannot hold", async () => {
    const workflow = loadedWorkflow({
      id: "large-join", name: "Large join",
      phases: [
        { phase: "find", name: "find", brief: "Run find.", writes: [], output: { fields: { items: { type: "list", max: 3, unique: "id", of: { type: "object", fields: { id: { type: "string" } } } } } } },
        { phase: "review", over: "find.items", name: "review", brief: "Run review.", writes: [], join: { reducer: "collect" } },
      ],
    })
    const store = createMemoryStore(initialFacts(workflow))
    const host = testHost(store, {
      workflow,
      attemptRunner: { run: async (input, active) => ({
        kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, reassessment: null,
        handoff: input.definitionId === "find" ? { summary: "Found", items: [{ id: "a" }, { id: "b" }, { id: "c" }] } : { summary: "x".repeat(30_000) },
      }) },
    })
    try {
      expect((await host.run()).kind).toBe("completed")
      const handoff = await readTerminalHandoff(asAsyncEventReadSurface(store), "session")
      expect(handoff?.unexpandedReferences).toEqual(["large-join:node:2:item:3:phase:1:attempt:1"])
      const evidence = await readWorkflowCompletionEvidence(asAsyncEventReadSurface(store), "session")
      const final = workflowCompletionContent({ ...evidence, completion: "final", status: "completed", label: "Review", sessionId: "session" })
      expect(final).toContain("## join of review: completed")
      expect(final.match(/x{30000}/gu)).toHaveLength(2)
      expect(final).toContain("did not fit the 65536-byte limit of this message: large-join:node:2:item:3:phase:1:attempt:1")
      expect(final).not.toContain("Found")
      expect(final).not.toContain("## review, item")
    } finally {
      await host.dispose()
    }
  })

  it("references only exact, unique rows of the same phase that survive the budget", async () => {
    const findings = { type: "list", max: 3, of: { type: "object", fields: { id: { type: "string" }, detail: { type: "string" } } } }
    const workflow = loadedWorkflow({
      id: "named", name: "Named",
      phases: [{
        phase: "pair", brief: "Review.", agents: ["security", "perf"], output: { fields: { findings } },
        join: { reducer: "dedupe", with: { items: "findings", by: "id" } },
      }],
    })
    const store = createMemoryStore(initialFacts(workflow))
    const host = testHost(store, {
      workflow,
      attemptRunner: { run: async (input, active) => ({
        kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, reassessment: null,
        handoff: {
          summary: input.definitionId,
          findings: ["both", input.definitionId].map((id) => ({ id, detail: `${input.definitionId} ${id}: ${"測".repeat(100)}` })),
        },
      }) },
    })
    try {
      expect((await host.run()).kind).toBe("completed")
      const evidence = await readWorkflowCompletionEvidence(asAsyncEventReadSurface(store), "session")
      const [security, perf, join] = evidence.results
      if (!security || !perf || !join) throw new Error("Missing named join")
      const input = { status: "completed" as const, label: "Review", sessionId: "session", ...evidence }
      const message = workflowCompletionContent(input)
      expect(message.match(/perf both:/gu)).toHaveLength(1)
      expect(message).toContain('Branch "perf": "perf", field "findings", rows 1 to 2.')
      expect(message).toContain('Branch "security": "security", field "findings", rows 2 to 2.')
      expect(message).toContain('"key":"both","branch":"security","reason":')
      expect(join.content?.kept).toHaveLength(3)
      const final = workflowCompletionContent({ ...input, completion: "final" })
      expect(final).toContain("## join of pair: completed")
      expect(final).toContain('"id":"both","detail":"perf both:')
      expect(final).not.toContain("## perf:")
      expect(final).not.toContain('Branch "perf":')
      const disputed = workflowCompletionContent({
        ...input, results: [security, { ...perf, issues: [{ path: "findings", message: "unverified" }] }, join],
      })
      expect(disputed).toContain("findings: unverified")
      expect(disputed).not.toContain('Branch "perf":')
      // Two fields contain the exact same rows. A different field, or a
      // source that did not fit, is not evidence for a reference.
      for (const change of [
        { other: perf.content?.findings },
        { findings: [{ id: "both", detail: "different" }] },
        { summary: "測".repeat(22_000) },
      ]) {
        const rendered = workflowCompletionContent({ ...input, results: [security, { ...perf, content: { ...perf.content, ...change } }, join] })
        expect(rendered.split("## join of pair:")[1]).toContain('"id":"both","detail":"perf both:')
        expect(rendered).not.toContain('Branch "perf":')
        if ("summary" in change) {
          expect(rendered).not.toContain("## perf: completed")
          expect(rendered).toContain("named:node:1:node:2:attempt:1")
        }
      }
      // Current handoffs stay visible even when the newly reported join
      // cannot fit beside them. The join's own id locates its saved rows.
      const oversized = workflowCompletionContent({ ...input, results: [security, perf, { ...join, content: { items: [{ info: "測".repeat(21_780) }] } }] })
      expect(oversized).toContain("## security: completed")
      expect(oversized).toContain("## perf: completed")
      expect(oversized).not.toContain("## join of pair:")
      expect(oversized).toContain("join of pair (named:node:1:join)")
      expect(oversized).toContain("--type context.accumulated -n 0 --json")
      const limited = workflowCompletionContent({ ...input, completion: "final", results: [security, perf, { ...join, content: { summary: "測".repeat(22_000) } }] })
      expect(limited).toContain("65536-byte limit")
      expect(limited).toContain("named:node:1:join")
      expect(limited).not.toContain("### Summary")
      expect(limited).toContain("--type context.accumulated")
      const missing = workflowCompletionContent({ ...input, completion: "final", results: [security, perf, { label: join.label, status: "completed" }] })
      expect(missing).toContain("join of pair: completed, with no recorded handoff")
      expect(missing).not.toContain("### Summary")
      const pending = { nodes: evidence.tree.nodes.map((node) => node.kind === "phase" && node.join
        ? { ...node, join: { ...node.join, state: "pending" as const } } : node) }
      const queue = loadQueueFromEvents(store.events)
      if (!queue) throw new Error("Expected the completed workflow queue")
      expect((await readAdvancingCompletionEvidence(asAsyncEventReadSurface(store), "session", null, { ...queue, tree: pending })).results).toEqual([security, perf])
    } finally {
      await host.dispose()
    }
  })

  it("fits source rows that only become visible when the join refers to them", async () => {
    const list = { type: "list", max: 2, unique: "id", of: { type: "object", fields: { id: { type: "string" } } } }
    const workflow = loadedWorkflow({
      id: "large-list", name: "Large list",
      phases: [
        { phase: "source", name: "source", brief: "Run source.", writes: [], output: { fields: { items: list } } },
        { phase: "review", name: "review", brief: "Run review.", writes: [], over: "source.items", label: "id", output: { fields: { findings: list } },
          join: { reducer: "dedupe", with: { items: "findings", by: "id" } } },
      ],
    })
    const store = createMemoryStore(initialFacts(workflow))
    const host = testHost(store, {
      workflow,
      attemptRunner: { run: async (input, active) => ({
        kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, reassessment: null,
        handoff: input.definitionId === "source"
          ? { summary: "Two items", items: [{ id: "a" }, { id: "b" }] }
          : { summary: "Reviewed", findings: [{ id: input.attemptId + "測".repeat(6_000) }] },
      }) },
    })
    try {
      expect((await host.run()).kind).toBe("completed")
      const evidence = await readWorkflowCompletionEvidence(asAsyncEventReadSurface(store), "session")
      const { current, previous } = workflowCompletionContents({ status: "completed", label: "List", sessionId: "session", ...evidence })
      expect(previous.includes("did not fit")).toBeTrue()
      expect(current.includes("did not fit")).toBeFalse()
      for (const key of ["a", "b"]) {
        expect(current).toContain(`## review, item ${key}: completed`)
        expect(current).toContain(`Branch "${key}": "review, item ${key}", field "findings", rows 1 to 1.`)
      }
      expect(Buffer.byteLength(current)).toBeLessThan(65_536)
    } finally {
      await host.dispose()
    }
  })
})
