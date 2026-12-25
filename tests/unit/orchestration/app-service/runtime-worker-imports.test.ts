import { expect, test } from "bun:test"
import { Schema } from "effect"
import { RuntimeBackgroundRpc } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"

test("background RPCs require a nonempty project root for every project request", () => {
  const inputs = new Map<string, object>([
    ["RuntimeBackgroundRecall", { conversationId: "conversation", contract: { scope: "lineage" } }],
    ["RuntimeBackgroundTranscriptSearch", { request: { query: "needle", page: 1 } }],
    ["RuntimeBackgroundChatSearch", { request: { query: "needle", exclude: [] } }],
    ["RuntimeBackgroundSessionChangeSummary", { sessionId: "session" }],
    ["RuntimeBackgroundSnapshot", {}],
    ["RuntimeBackgroundSessionSummaryImmediate", { sessionIds: ["session"] }],
    ["RuntimeBackgroundWaitForTotals", { sessionIds: ["session"], wanted: "now" }],
    ["RuntimeBackgroundSessionDetail", { sessionId: "session" }],
    ["RuntimeBackgroundModuleSnapshot", { domain: "workflow_view", sessionId: "workflow" }],
    ["RuntimeBackgroundModuleQuery", { query: { type: "context.request", sessionId: "session" } }],
    ["RuntimeBackgroundReleaseProject", {}],
    ["RuntimeBackgroundSweepBreadcrumbs", {}],
  ])
  // The requests of the Worker's process, which name no project.
  const processRequests = new Set(["RuntimeBackgroundShutdown", "RuntimeBackgroundPrepareToolLibraries"])
  for (const [name, rpc] of RuntimeBackgroundRpc.requests) {
    if (processRequests.has(name)) continue
    const fields = inputs.get(name)
    expect(fields, name).toBeDefined()
    const decode = Schema.decodeUnknownSync(rpc.payloadSchema)
    expect(decode({ ...fields, projectRoot: "/workspace" }), name).toEqual({ ...fields, projectRoot: "/workspace" })
    expect(() => decode(fields), name).toThrow()
    expect(() => decode({ ...fields, projectRoot: "" }), name).toThrow()
  }
})
