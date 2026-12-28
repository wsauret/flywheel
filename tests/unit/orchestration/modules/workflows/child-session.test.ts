import { expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { composeModuleHosts } from "../../../../../src/infra/definitions/modules/retained-operation-hosts.js"
import { workflowWorkState } from "../../../../../src/orchestration/modules/workflows/child-session.js"
import type { WorkflowRunRecord } from "../../../../../src/orchestration/session/metadata/workflow-run-record.js"
import { createMemoryStore, initialFacts, recordProposal, testHost } from "../../../workflows/vm/host-test-support.js"
import { projectFolders } from "../../../../helpers/directories.js"

// Builds before 2026-12-08 aborted a completed run at a runtime stop, which
// turned its queue back to paused. Its recorded completion keeps it final.
test("a completed workflow that an older runtime aborted afterward reads as settled in the parent's process status", async () => {
  const store = createMemoryStore(initialFacts())
  const host = testHost(store, {
    attemptRunner: {
      run: async (input) => ({ kind: "success", attemptId: input.attemptId, conversationId: "conversation-1", handoff: { summary: "done" }, reassessment: null }),
    },
  })
  expect((await host.run()).kind).toBe("completed")
  await host.dispose()
  await recordProposal(store, { type: "ABORT", reason: "Workflow paused because the runtime stopped" })

  const reader = asAsyncEventReadSurface(store)
  const run: WorkflowRunRecord = {
    workflowDefinitionId: "workflow", label: "Workflow", createdAt: "2026-12-01T00:00:00.000Z", lastUpdated: "2026-12-01T00:00:00.000Z", roleAssignments: { defaults: {}, overrides: {} },
    launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", workflowDefinitionId: "workflow", toolUseId: "launch" },
  }
  expect(await workflowWorkState({
    workflowId: "session", run, ...projectFolders("/scratch"), reader, projectionReader: reader, writer: store,
    hosts: composeModuleHosts([]), modules: composeModuleServices([]), deliverNotification: async () => false,
  })).toBe("settled")
})
