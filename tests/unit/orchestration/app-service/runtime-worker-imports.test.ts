import { expect, test } from "bun:test"
import { Schema } from "effect"
import { RuntimeBackgroundRpc } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"

test("background RPCs require each folder of the project that a request needs", () => {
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
    ["RuntimeBackgroundReleaseClosedChats", {}],
  ])
  // Every other project request reads the project's store, so it names both folders.
  const both = { projectRoot: "/workspace", stateDir: "/workspace/.flywheel" }
  const oneFolder = new Map<string, Partial<typeof both>>([
    ["RuntimeBackgroundReleaseProject", { stateDir: both.stateDir }],
    ["RuntimeBackgroundReleaseClosedChats", { projectRoot: both.projectRoot }],
    ["RuntimeBackgroundSweepBreadcrumbs", { stateDir: both.stateDir }],
  ])
  // The requests of the Worker's process, which name no project.
  const processRequests = new Set(["RuntimeBackgroundShutdown", "RuntimeBackgroundPrepareToolLibraries"])
  for (const [name, rpc] of RuntimeBackgroundRpc.requests) {
    if (processRequests.has(name)) continue
    if (name === "RuntimeBackgroundDiscoverProjects") {
      const decode = Schema.decodeUnknownSync(rpc.payloadSchema)
      const account = { home: "/home", userDataRoot: "/account" }
      expect(decode(account)).toEqual(account)
      expect(() => decode({ home: account.home })).toThrow()
      expect(() => decode({ userDataRoot: account.userDataRoot })).toThrow()
      continue
    }
    if (name === "RuntimeBackgroundClosedChats") {
      // One request names every closed project, each by its entry and its root.
      const decodeClosed = Schema.decodeUnknownSync(rpc.payloadSchema)
      const project = { id: "workspace-1", projectRoot: "/workspace" }
      expect(decodeClosed({ projects: [project] })).toEqual({ projects: [project] })
      expect(() => decodeClosed({ projects: [{ id: project.id }] })).toThrow()
      expect(() => decodeClosed({ projects: [{ projectRoot: project.projectRoot }] })).toThrow()
      expect(() => decodeClosed({ projects: [{ ...project, projectRoot: "" }] })).toThrow()
      continue
    }
    const fields = inputs.get(name)
    expect(fields, name).toBeDefined()
    const decode = Schema.decodeUnknownSync(rpc.payloadSchema)
    const folders = oneFolder.get(name) ?? both
    const request = { ...fields, ...folders }
    expect<unknown>(decode(request), name).toEqual(request)
    for (const folder of Object.keys(folders)) {
      expect(() => decode({ ...request, [folder]: undefined }), `${name} without ${folder}`).toThrow()
      expect(() => decode({ ...request, [folder]: "" }), `${name} with an empty ${folder}`).toThrow()
    }
  }
})
