import { EventReaderService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventStateReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import type { AgentGroupBlock, AnyBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import { createOutputProjection } from "../../../../src/orchestration/app-service/projections/output/output-projection.js"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache.js"
import { workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { workflowCutAppend } from "../../../../src/orchestration/modules/workflows/run-facts.js"
import { createSessionStore } from "../../../../src/orchestration/session-store/store.js"
import { notifyLiveWorkChanged, onLiveWorkChanged, registerLiveWorkflowControl } from "../../../../src/orchestration/session/control/live-session-control.js"
import { workflowMembershipReader } from "../../../../src/orchestration/session/metadata/workflow-membership.js"
import { applyOutputDelta, type MutableOutputView } from "../../../../src/protocol/client/chat/transcript/transcript-delta.js"
import { usageFact } from "../../../fixtures/session-summary-history.js"
import { registerTestChildRun } from "../../../helpers/live-child-run.js"
import { quietOutputCollaborators } from "../../../helpers/output-projection-deps.js"
import { countStateRequests } from "../../../helpers/state-requests.js"
import { publishWorkerAttempt } from "../workflow-host/_workflow-host-fixtures.js"
import { batch, deltas, insertChange, sink, textBlock, upsertChange, type outputProjectionRuntime } from "./_output-projection-fixtures.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

interface Gates {
  store?: PromiseWithResolvers<void>
  row?: { readonly entered: PromiseWithResolvers<void>; readonly release: PromiseWithResolvers<void> }
}

/** The workflow's interrupt that the store does not hold yet. */
interface LiveCut { cutAt?: number | undefined }

/** A parent chat over a real store that launched the workflow `wf` and the
 *  subagent `child`, both running for 129 seconds. `gates.store` holds
 *  every store read, and `gates.row` holds the pass that projects the row
 *  beside the card, once that pass read the card. */
export async function interruptibleChildren(runtime: ReturnType<typeof outputProjectionRuntime>, root: string, agents = 1) {
  const events = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  const local = asAsyncEventReadSurface(events)
  await publishWorkerAttempt({ projectRoot: root, reader: local, writer: asAsyncEventWriter(events), workflowId: "wf", attemptId: "a0", conversationId: "conv-a0",
    ...(agents === 1 ? {} : { siblings: Array.from({ length: agents - 1 }, (_, index) => ({ attemptId: `a${index + 1}`, conversationId: `conv-a${index + 1}` })) }) })
  const members = (await workflowMembershipReader(local).list("wf")).map(({ sessionId }) => sessionId)
  const parentId = (await workflowRunReader(local).read("wf"))!.launchedFrom.parentSessionId
  const append = (sessionId: string, type: string, version: number, payload: { readonly [key: string]: unknown }) => events.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now(), actor: type === "tool.input.completed" ? "agent" : "flywheel", type, version, payload })
  const launch = { providerToolName: "workflow", modelRequestId: "request-1", inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "background", traceKind: "subagent", childHasOwnViewport: true }
  append(parentId, "tool.input.completed", 2, { ...launch, toolUseId: "worker-launch", providerCallId: "worker-launch", toolName: "workflow", input: { workflow: "worker-fixture" } })
  append(parentId, "tool.input.completed", 2, { ...launch, toolUseId: "dispatch", providerCallId: "dispatch", providerToolName: "subagent", toolName: "subagent", input: { kind: "dispatch", persona: "explorer", description: "Read files" } })
  append(parentId, "session.child.linked", 1, { childSessionId: "child", lastUpdated: new Date().toISOString() })
  append("child", "child_run.created", 4, {
    childSessionId: "child", childRunId: "dispatch", conversationId: "child-dispatch", parentSessionId: parentId, parentConversationId: "conv-parent", parentToolCallId: "dispatch",
    persona: { name: "explorer", kind: "persona" }, capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "dispatch" },
    admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd: root, budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "Read files",
  })
  const { aggregateId, sessionId: usedBy, timestamp, actor, type, version, payload } = usageFact(1, "child", "request-1")
  events.append({ aggregateId, sessionId: usedBy, timestamp, actor, type, version, payload })
  const gates: Gates = {}
  const counter = countStateRequests(local)
  const reader: AsyncEventStateReadSurface = {
    ...counter.reader,
    capturePosition: async () => { await gates.store?.promise; return counter.reader.capturePosition() },
    readSlice: async (query, tolerant) => { await gates.store?.promise; return counter.reader.readSlice(query, tolerant) },
    readPage: async (query, upper, after, tolerant, content) => { await gates.store?.promise; return counter.reader.readPage(query, upper, after, tolerant, content) },
  }
  const store = createSessionStore(runtime, runtime.runSync(EventReaderService))
  const cache = createTranscriptProjectionCache({ reader, projectionReader: reader, sessionStore: store, projectRoot: root })
  const s = sink()
  const projection = createOutputProjection({ ...quietOutputCollaborators(), sessionStore: store, shipped: s.shipped, onStored: events.onStored, onLiveWorkChanged: (listener) => onLiveWorkChanged(reader, listener), cutCard: cache.cutCard,
    projector: (sessionId) => {
      const project = cache.projector(sessionId)
      const cardRead = Promise.withResolvers<void>()
      return async (block) => {
        const { row } = gates
        const projected = await project(block)
        if (block.kind === "agentGroup") cardRead.resolve()
        else if (row) { await cardRead.promise; row.entered.resolve(); await row.release.promise }
        return projected
      }
    } })
  const live: LiveCut = {}
  const unregisterWorkflow = registerLiveWorkflowControl(reader, {
    kind: "workflow", workflowId: "wf", handBackMember: async () => false, memberHost: async () => undefined, state: async () => "running",
    get unsavedInterrupt() { return live.cutAt === undefined ? undefined : { by: "person" as const, timestamp: live.cutAt } },
    deliver: async () => ({ status: "refused", reason: "settled" }), notify: async () => false,
  })
  let unregisterChild = () => {}
  const card = (kind: "subagent" | "workflow"): AgentGroupBlock => ({ kind: "agentGroup", containerKind: kind, ...(kind === "workflow" ? { id: "worker-launch", toolUseId: "worker-launch", linkUri: "flywheel://workflow/wf" } : { id: "dispatch", toolUseId: "dispatch" }), label: "Run", description: "", children: [], totalToolCount: 0, status: "pending", timestamp: 1 })
  let shownAt = 0
  const cards = () => deltas(s.patches.slice(shownAt), parentId).flatMap(({ blocks }) => blocks).flatMap((change) => change.kind === "upsert" && change.block.kind === "agentGroup" ? [change.block] : [])
  /** Every delta since the parent opened, as a client applies them. */
  const client = () => {
    const view: MutableOutputView = { blocks: [], streamingToolText: {} }
    const index = new Map<string, number>()
    for (const delta of deltas(s.patches, parentId)) if (!applyOutputDelta(view, delta, index)) throw new Error("A client refused a delta")
    return view.blocks
  }
  const sessionsOf = (kind: "subagent" | "workflow") => kind === "workflow" ? members : ["child"]
  store.openSessionRuntime({ sessionId: parentId, conversationId: "conv-parent" })
  store.openSessionRuntime({ sessionId: "child", conversationId: "child-dispatch", kind: "subagent" })
  store.updateChatEntry("child", { tokens: 110 })
  for (const [index, sessionId] of members.entries()) store.openSessionRuntime({ sessionId, conversationId: `conv-a${index}`, kind: "workflow-agent", workflowId: "wf" })
  for (const sessionId of ["child", ...members]) store.updateChatEntry(sessionId, { runnerState: "streaming", streamingStartedAt: Date.now() - 129_000 })
  return {
    parentId, members, reader, counter, store, cache, projection, gates, live, launch: card, cards, client,
    /** Shows the running card, after which `cards` counts. */
    async show(kind: "subagent" | "workflow") {
      store.updateChatEntry(parentId, { outputBlocks: [card(kind)], visibleMessageCountSuffix: 0, outputChanges: batch([upsertChange(0, card(kind))]) })
      await projection.flush(parentId)
      const running = cards().at(-1)!
      shownAt = s.patches.length
      return running
    },
    /** Inserts a row before the card and writes the card again, so the next pass projects both. */
    writeBefore(kind: "subagent" | "workflow") {
      const blocks: AnyBlock[] = [textBlock("beside"), card(kind)]
      store.updateChatEntry(parentId, { outputBlocks: blocks, visibleMessageCountSuffix: 1, outputChanges: batch([insertChange(0, blocks[0]!), upsertChange(1, blocks[1]!)]) })
    },
    /** Cuts the child in memory, as its runner does, and saves nothing. */
    cut(kind: "subagent" | "workflow") {
      for (const sessionId of sessionsOf(kind)) store.updateChatEntry(sessionId, { runnerState: "idle", streamingStartedAt: null })
      // The fixture commits the start of the run at 10 ms.
      if (kind === "workflow") { live.cutAt = 129_010; notifyLiveWorkChanged(reader, "workflow:wf") }
      else unregisterChild = registerTestChildRun(reader, { sessionId: "child", runId: "dispatch", parentSessionId: parentId, parentConversationId: "conv-parent", parentToolCallId: "dispatch", interruptedBy: "person" })
    },
    /** Stores what the cut left, and ends the cut that still saves. */
    save(kind: "subagent" | "workflow") {
      for (const sessionId of sessionsOf(kind)) append(sessionId, "session.duration.recorded", 1, { accumulatedActiveMs: store.get(sessionId)!.accumulatedActiveMs })
      if (kind === "workflow") {
        events.append(workflowCutAppend("wf", { by: "person", timestamp: live.cutAt! }))
        live.cutAt = undefined
        notifyLiveWorkChanged(reader, "workflow:wf")
      } else {
        append("child", "subagent.paused", 1, { childRunId: "dispatch", pausedBy: "person" })
        unregisterChild()
      }
    },
    async close() {
      gates.store?.resolve()
      gates.row?.release.resolve()
      unregisterWorkflow()
      projection.dispose()
      await cache.dispose()
      events.close()
    },
  }
}
