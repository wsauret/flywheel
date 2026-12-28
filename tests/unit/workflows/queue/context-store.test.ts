import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { rmSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createWorkflowContextStore } from "../../../../src/workflows/context-bundle/context-store"
import { buildContextAccumulatedFact, buildContextInputAddedFact, buildContextInputSeededFact, type WorkflowContextFact } from "../../../../src/workflows/context-bundle/context-facts"
import type { AccumulatorState } from "../../../../src/workflows/context-bundle/context"
import { makeQueueStores } from "./_persistence-fixtures.js"
import { initializedWorkflowRoot } from "../../../helpers/workflow-root-fixtures.js"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { planStoredAttachment } from "../../../../src/infra/substrate/stored-images.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workflow-context-store-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function appendWorkflowFacts(
  store: ReturnType<typeof createSqliteEventStore>,
  sessionId: string,
  facts: readonly WorkflowContextFact[],
): void {
  store.append({
    aggregateId: `workflow:${sessionId}`,
    type: "workflow.control.initialized",
    version: initializedWorkflowRoot.version,
    timestamp: 1,
    actor: "flywheel",
    sessionId,
    payload: initializedWorkflowRoot.payload,
  })
  for (const [index, fact] of facts.entries()) {
    store.append({
      aggregateId: `workflow:${sessionId}`,
      ...fact,
      timestamp: index + 2,
      sessionId,
    })
  }
}

describe("createWorkflowContextStore", () => {
  test("loads accumulated handoffs and declared artifacts from the workflow aggregate", async () => {
    const sessionId = "session-context"
    const stores = makeQueueStores(root, sessionId)
    const projectionReader = asAsyncEventReadSurface(stores.store)
    const incremental = createWorkflowContextStore({ sessionId, reader: projectionReader })
    const state: AccumulatorState = {
      entries: [{
        entryId: "step-1",
        agentName: "Plan",
        definitionId: "spec-create",
        workflowDefinitionId: "wf",
        recipientAttemptId: null,
        writes: [{ id: "plan", lifetime: "transient" }],
        handoff: { summary: "do it" },
        timestamp: 123,
      }],
      artifacts: {
        plan: {
          id: "plan",
          origin: "workflow_agent",
          writerEntryId: "step-1",
          writerAgentName: "Plan",
          writerDefinitionId: "spec-create",
          workflowDefinitionId: "wf",
          contract: { id: "plan", lifetime: "transient" },
          value: { summary: "do it" },
          timestamp: 123,
        },
        "user-request": {
          id: "user-request",
          origin: "workflow_input",
          workflowDefinitionId: "wf",
          value: "exact request",
          timestamp: 2,
        },
      },
      addenda: [],
    }

    const accumulated = state.entries[0]
    if (!accumulated) throw new Error("Context fixture requires one entry")
    appendWorkflowFacts(stores.store, sessionId, [
      buildContextInputSeededFact("wf", "exact request"),
      buildContextAccumulatedFact(accumulated),
    ])
    await incremental.applyStoredFact(stores.store.read({ aggregateId: `workflow:${sessionId}` }))
    const cold = createWorkflowContextStore({ sessionId, reader: projectionReader })
    expect(await incremental.loadState()).toEqual(state)
    expect(await cold.loadState()).toEqual(await incremental.loadState())
    expect(await cold.getContext()).toMatchObject({ request: { original: "exact request" } })
    cold.dispose()
    incremental.dispose()
    stores.writer.dispose()
    stores.store.close()

    const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
    const types = eventStore.read({ aggregateId: `workflow:${sessionId}` }).map((event) => event.type)
    eventStore.close()
    expect(types).toEqual(["workflow.control.initialized", "context.input.seeded", "context.accumulated"])
  })

  // The run keeps its own copy of the launch images, which every agent reads (PI-INTERACTION-193).
  test("gives the request the launch images of a seed that holds them inline or by reference, and none to a seed of the previous shape", async () => {
    const attachments = [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=".repeat(40_000) }]
    const stored = attachments.map(planStoredAttachment)
    const seeds: Array<[string, WorkflowContextFact]> = [
      // A launch before images were stored as references recorded version 4.
      ["inline", { type: "context.input.seeded", version: 4, actor: "flywheel", payload: { workflowDefinitionId: "wf", userRequest: "exact request", inheritedIntent: "Keep intent.", attachments: [attachments[0]!] } }],
      ["with-images", buildContextInputSeededFact("wf", "exact request", null, "Keep intent.", stored.map(({ stored: reference }) => reference))],
      // A launch before images recorded version 3.
      ["previous", { type: "context.input.seeded", version: 3, actor: "flywheel", payload: { workflowDefinitionId: "wf", userRequest: "exact request", inheritedIntent: "Keep intent." } }],
    ]
    const stores = makeQueueStores(root, "session-images")
    for (const { nodes } of stored) stores.store.stageSessionContentNodes("with-images", nodes)
    const requests = []
    for (const [sessionId, seed] of seeds) {
      appendWorkflowFacts(stores.store, sessionId, [seed])
      const context = createWorkflowContextStore({ sessionId, reader: asAsyncEventReadSurface(stores.store) })
      requests.push((await context.getContext()).request)
      context.dispose()
    }
    stores.writer.dispose()
    stores.store.close()
    expect(seeds[1]?.[1].version).toBe(5)
    expect(JSON.stringify(seeds[1]?.[1].payload).length).toBeLessThan(1024)
    expect(requests).toEqual([
      { original: "exact request", inheritedIntent: "Keep intent.", attachments, addenda: [] },
      { original: "exact request", inheritedIntent: "Keep intent.", attachments, addenda: [] },
      { original: "exact request", inheritedIntent: "Keep intent.", addenda: [] },
    ])
  })

  // The person's words reach every agent of the run, and a run that an earlier build launched reads as it did (PI-AGENT-187).
  test("gives the request the person's words that its seed holds, with and without images, and none to a seed of an earlier version", async () => {
    const attachment = { marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }
    const stored = planStoredAttachment(attachment)
    const seeds: readonly (readonly [string, WorkflowContextFact])[] = [
      ["words", buildContextInputSeededFact("wf", "exact request", null, undefined, [], "Fix login.")],
      ["words-and-images", buildContextInputSeededFact("wf", "exact request", { ticket: 7 }, "Keep intent.", [stored.stored], "Fix login.")],
      ["none", buildContextInputSeededFact("wf", "exact request", null, "Keep intent.")],
    ]
    const stores = makeQueueStores(root, "session-words")
    stores.store.stageSessionContentNodes("words-and-images", stored.nodes)
    const requests = []
    for (const [sessionId, seed] of seeds) {
      appendWorkflowFacts(stores.store, sessionId, [seed])
      const context = createWorkflowContextStore({ sessionId, reader: asAsyncEventReadSurface(stores.store) })
      requests.push((await context.getContext()).request)
      context.dispose()
    }
    stores.writer.dispose()
    stores.store.close()
    expect(seeds.map(([, { version }]) => version)).toEqual([6, 6, 3])
    expect(requests).toEqual([
      { original: "exact request", personWords: "Fix login.", addenda: [] },
      { original: "exact request", input: { ticket: 7 }, inheritedIntent: "Keep intent.", personWords: "Fix login.", attachments: [attachment], addenda: [] },
      { original: "exact request", inheritedIntent: "Keep intent.", addenda: [] },
    ])
  })

  // A message to the workflow keeps its attachments for every agent that its address reaches (PI-INTERACTION-193).
  test("gives the request the attachments of an addressed message, and a stored message of the previous shape its count", async () => {
    const attachments = [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }] as const
    const stored = planStoredAttachment(attachments[0])
    const withImages = buildContextInputAddedFact({ key: "msg-1", source: { kind: "person" }, text: "Use this.", attachments: [stored.stored], addressedTo: [{ _tag: "workflow" }] })
    // A build before attachments in records recorded version 4 with a count only.
    const previous: WorkflowContextFact = { type: "step_context.input.added", version: 4, actor: "flywheel", payload: { key: "msg-0", source: { kind: "person" }, text: "Earlier.", attachmentCount: 1, addressedTo: [{ _tag: "workflow" }] } }
    expect(withImages.version).toBe(6)
    const stores = makeQueueStores(root, "session-addressed-images")
    stores.store.stageSessionContentNodes("session-addressed-images", stored.nodes)
    appendWorkflowFacts(stores.store, "session-addressed-images", [buildContextInputSeededFact("wf", "exact request"), previous, withImages])
    const context = createWorkflowContextStore({ sessionId: "session-addressed-images", reader: asAsyncEventReadSurface(stores.store) })
    const request = (await context.getContext()).request
    context.dispose()
    stores.writer.dispose()
    stores.store.close()
    expect(request?.addenda).toEqual([
      { key: "msg-0", source: { kind: "person" }, text: "Earlier.", attachmentCount: 1, addressedTo: [{ _tag: "workflow" }] },
      { key: "msg-1", source: { kind: "person" }, text: "Use this.", attachments, addressedTo: [{ _tag: "workflow" }] },
    ])
  })

})