import { afterEach, describe, it, expect } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view"
import { queueFactsForState } from "../../../../src/workflows/view/view-diff"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { prepareWorkflowLaunch } from "../../../../src/orchestration/workflow-host/lifecycle/publish"
import { createConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { createMockWorkflowHosts } from "./_workflow-host-fixtures"
import type { WorkflowView } from "../../../../src/workflows/view/types.js"
import { cleanupProjectRoots, trackProjectRoot, trackEventStore, createDeps, makeWorkflowDeps, fixtureWorkflow } from "./_workflow-controller-fixtures"
import { workflowParentBinding } from "../../../helpers/workflow-parent.js"
import type { WorkflowDeliveryAddress } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

afterEach(() => {
  cleanupProjectRoots()
})

/** One agent for each launch item and nothing after the list, so a failed
 *  item agent ends the run. */

describe("WorkflowController", () => {
  describe("resumeLaunch", () => {
    /** A launched workflow whose current step an interrupt by `by` cut, as
     *  its step conversation records it, with no runner live. */
    async function interruptedLaunch(by: "person" | "agent", mixed = false) {
      const projectRoot = mkdtempSync(join(tmpdir(), "flywheel-controller-resume-launch-"))
      trackProjectRoot(projectRoot)
      const eventReader = trackEventStore(createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot))))
      const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store: eventReader })
      const wfDeps = makeWorkflowDeps()
      const prepared = await prepareWorkflowLaunch({
        authProfileId: wfDeps.activeProfileId ?? "default",
        workflow: await fixtureWorkflow({ projectRoot }),
        description: "Interrupted launch",
        deps: wfDeps,
        projectRoot,
        definitionRevision: wfDeps.definitions.captureRevision(),
      })
      const sessionId = await manager.publishWorkflow({
        id: manager.allocateId(),
        description: prepared.description,
        workflowDefinitionId: prepared.workflowDefinitionId,
        initialRoles: prepared.initialRoles,
        facts: prepared.workflowFacts,
        launchedFrom: await workflowParentBinding(manager, { workflowDefinitionId: prepared.workflowDefinitionId }),
      })
      const initialQueue = await loadQueueSnapshotFromReader(asAsyncEventReadSurface(eventReader), sessionId)
      if (!initialQueue) throw new Error("Published workflow requires an initial queue projection")
      const [first, second, ...rest] = initialQueue.attempts
      if (!first) throw new Error("The launch requires a workflow attempt")
      const step = { ...first, status: "running" as const, lastConversationId: "conv-interrupted-step" }
      const single = { ...initialQueue, attempts: [step, ...(second ? [second] : []), ...rest], tree: { ...initialQueue.tree, nodes: initialQueue.tree.nodes.map((node) => node.kind === "agent" ? { ...node, currentAttemptId: step.id } : node) } }
      const concurrent = () => {
        if (!second) throw new Error("Concurrent fixture requires a second attempt")
        const sibling = { ...second, status: "running" as const, lastConversationId: "conv-parent-step" }
        return { ...single, attempts: [step, sibling, ...rest], tree: { nodes: [
          { id: "parallel", kind: "phase", form: "parallel", phaseId: "parallel", label: "Parallel", parentId: null, disposition: "running" },
          { id: "person-agent", kind: "agent", definitionId: "person", label: "Person agent", parentId: "parallel", disposition: "running", attempts: 1, currentAttemptId: step.id },
          { id: "parent-agent", kind: "agent", definitionId: "parent", label: "Parent agent", parentId: "parallel", disposition: "running", attempts: 1, currentAttemptId: sibling.id },
        ] } } satisfies WorkflowView
      }
      const queue = { ...(mixed ? concurrent() : single), status: "paused" as const }
      eventReader.appendBatch(queueFactsForState(initialQueue, queue).map((fact) => ({
        aggregateId: `workflow:${sessionId}`, sessionId, timestamp: Date.now(), type: fact.type, version: fact.version, actor: fact.actor, payload: fact.payload,
      })))
      const tree = await createConversationTree({ conversationId: "conv-interrupted-step", sessionId, store: asAsyncEventReadSurface(eventReader), writer: asAsyncEventWriter(eventReader) })
      await tree.appendMessage({ kind: "user", content: "worker prompt" })
      const end = interruptedTurnEnd(by)
      await tree.appendMessage({ kind: "user", content: interruptedTurnMessage(end.pausedBy, false), origin: "system" }, turnEndEntryId(end, "key"))
      tree.dispose()
      if (mixed) {
        const sibling = await createConversationTree({ conversationId: "conv-parent-step", sessionId, store: asAsyncEventReadSurface(eventReader), writer: asAsyncEventWriter(eventReader) })
        await sibling.appendMessage({ kind: "user", content: "sibling prompt" })
        const parentEnd = interruptedTurnEnd("agent")
        await sibling.appendMessage({ kind: "user", content: interruptedTurnMessage(parentEnd.pausedBy, false), origin: "system" }, turnEndEntryId(parentEnd, "parent-key"))
        sibling.dispose()
      }
      const workflowHosts = createMockWorkflowHosts()
      const starts = workflowHosts._startCalls
      const controller = createWorkflowController(createDeps({
        workflowHosts,
        manager,
        ...projectFolders(projectRoot),
        eventReader: asAsyncEventReadSurface(eventReader),
        prepareWorkflowDeps: async () => wfDeps,
      }))
      return { controller, sessionId, starts }
    }

    it("refuses the parent's resume of a step that a person interrupted, and resumes one that the parent interrupted", async () => {
      const person = await interruptedLaunch("person")
      expect(await person.controller.launchCut(person.sessionId)).toEqual({ kind: "interrupt", by: "person" })
      expect(await person.controller.resumeLaunch(person.sessionId)).toEqual({ ok: false, error: "A person interrupted this child, so only a person can continue it, with Resume or a message." })

      const agent = await interruptedLaunch("agent")
      expect(await agent.controller.launchCut(agent.sessionId)).toEqual({ kind: "interrupt", by: "agent" })
      expect(await agent.controller.resumeLaunch(agent.sessionId)).toEqual({ ok: true })
    })

    it("resumes only the parent's offline cut without authorizing a person's sibling park", async () => {
      const { controller, sessionId, starts } = await interruptedLaunch("person", true)
      const address: WorkflowDeliveryAddress = { addressedTo: [{ _tag: "agent", nodeId: "parent-agent", definitionId: "parent" }], label: "agent parent" }
      expect(await controller.launchCut(sessionId, address)).toEqual({ kind: "interrupt", by: "agent" })
      expect(await controller.resumeLaunch(sessionId)).toMatchObject({ ok: false })
      expect(starts).toHaveLength(0)
      expect(await controller.resumeLaunch(sessionId, address)).toEqual({ ok: true })
      expect(starts[0]?.wake).toEqual(address)
    })

    it("starts an offline addressed message with only its reached wake", async () => {
      const { controller, sessionId, starts } = await interruptedLaunch("person", true)
      expect(await controller.sendWorkflow(sessionId, "Continue this agent", ["parent"])).toMatchObject({ kind: "delivered" })
      expect(starts[0]?.wake).toEqual({ addressedTo: [{ _tag: "agent", nodeId: "parent-agent", definitionId: "parent" }], label: "agent parent" })
    })
  })

})
