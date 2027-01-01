import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { countStateRequests } from "../../../helpers/state-requests.js"
import { OutputProjector } from "../../../../src/infra/substrate/output/projector/output-projector.js"
import { createOutputProjection } from "../../../../src/orchestration/app-service/projections/output/output-projection.js"
import { projectFrontendOutputBlock } from "../../../../src/orchestration/app-service/projections/output/frontend-output-blocks.js"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { TreeBlockProjection } from "../../../../src/orchestration/session/conversation/transcript/conversation-block-projection.js"
import type { MessageEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { createSessionToolSummaryReader } from "../../../../src/orchestration/session/runtime-facts/module-tool-history.js"
import { quietOutputCollaborators } from "../../../helpers/output-projection-deps.js"
import { fakeOutputStore, sink, deltas, upsertChange } from "./_output-projection-fixtures.js"
import type { AgentGroupBlock, AnyBlock } from "../../../../src/infra/substrate/events/output-blocks.js"
import { asAsyncEventReadSurface, type EventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache.js"
import { buildSubagentCompleted } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { childRunCreated } from "../../../helpers/subagent-runs.js"

/** A canonical absolute directory on every host; a bare `/scratch` is not one on Windows. */
const SCRATCH = resolve("/scratch")

const directory = temporaryDirectories()

function fixture() {
  const messages: MessageEntry[] = []
  const message = (value: MessageEntry["message"]) => messages.push({ kind: "message", id: `e${messages.length}`, parentId: null, timestamp: new Date(10).toISOString(), message: value })
  const events = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(directory("fw-resumed-dispatch-"))))
  const append = (sessionId: string, type: string, version: number, payload: EventStoreAppend["payload"], actor = "flywheel") => events.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: 10, actor, type, version, payload })
  const call = (toolUseId: string, toolName: string, input: { readonly [key: string]: string }) => {
    if (toolName !== "read") message({ kind: "assistant", content: [{ type: "tool_use", id: toolUseId, name: toolName, input }] })
    append(toolName === "read" ? "child" : "chat-long", "tool.input.completed", 2, {
      toolUseId, providerCallId: toolUseId, providerToolName: toolName, modelRequestId: "request-1", toolName, input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: toolName === "subagent",
    }, "agent")
  }
  const run = (childRunId: string) => events.append({ ...childRunCreated({ childSessionId: "child", childRunId, parentSessionId: "chat-long", parentToolCallId: "dispatch" }), aggregateId: "session:child", sessionId: "child", timestamp: 10 })
  const settle = (childRunId: string, outcome: { readonly status: "failed" | "completed" | "partial" | "stopped"; readonly content: string }) => events.append({
    ...buildSubagentCompleted({ childRunId, durationMs: 25, isError: outcome.status === "failed" || outcome.status === "stopped", ...outcome }), aggregateId: "session:child", sessionId: "child", timestamp: 10,
  })
  const { reader: local, take } = countStateRequests(asAsyncEventReadSurface(events))
  const cache = createTranscriptProjectionCache({ reader: local, projectionReader: local, sessionStore: { get: () => undefined }, projectRoot: SCRATCH })
  const answer = (toolUseId: string) => {
    append("chat-long", "tool.result.recorded", 3, { toolUseId, outcome: "ok", contentPreview: "Child continues." })
    message({ kind: "toolResult", toolUseId, content: [{ type: "text", text: "Child continues." }] })
  }
  return { events, append, call, run, settle, cache, answer, messages, take }
}

test.each(["live", "reopened"] as const)("a %s Resume follows the child through its last call and Stop, just as history does", async placement => {
  const { events, append, call, run, settle, cache, answer, messages, take } = fixture()
  const builder = new OutputProjector({ executionCwd: SCRATCH })
  const output = fakeOutputStore([])
  const { shipped, patches } = sink()
  const projection = createOutputProjection({ ...quietOutputCollaborators(), sessionStore: output.store, shipped, onStored: events.onStored, projector: cache.projector, cutCard: cache.cutCard })
  const shown: FrontendOutputBlock[] = []
  const flush = async () => {
    await projection.flush("chat-long")
    for (const delta of deltas(patches.splice(0), "chat-long")) {
      for (const change of delta.blocks) if (change.kind === "upsert") shown[change.index] = change.block
      expect(shown.filter(row => row.kind === "agentGroup" && row.status === "active").length).toBeLessThanOrEqual(1)
    }
  }
  const history = async () => {
    const reader = createSessionToolSummaryReader(asAsyncEventReadSurface(events), "chat-long")
    try {
      const fold = new TreeBlockProjection({ executionCwd: SCRATCH, toolSummaries: (await reader.replay()).summaries })
      for (const entry of messages) fold.add(entry)
      return fold.snapshot()
    } finally { reader.dispose() }
  }
  const compare = async () => {
    await flush()
    const rows = await history()
    const project = cache.projector("chat-long")
    expect(shown).toEqual((await Promise.all(rows.map(project))).map(projectFrontendOutputBlock))
  }
  try {
    call("dispatch", "subagent", { persona: "explorer", description: "Locate it" })
    append("chat-long", "session.child.linked", 1, { childSessionId: "child", lastUpdated: new Date(10).toISOString() })
    run("first")
    answer("dispatch")
    call("previous", "read", { path: "old.ts" })
    builder.apply({ type: "tool-use", name: "subagent", toolUseId: "dispatch", input: { persona: "explorer", description: "Locate it" }, timestamp: 10 })
    builder.apply({ type: "agent-dispatched", toolUseId: "dispatch", timestamp: 10 })
    const dispatch = builder.getBlocks()[0]!
    output.rewrite([dispatch])
    await compare()
    settle("first", { status: "partial", content: "So far" })
    await compare()
    expect(shown[0]).toMatchObject({ status: "partial" })
    call("resume", "process", { action: "resume", process_id: "child" })
    builder.apply({ type: "tool-use", name: "process", toolUseId: "resume", input: { action: "resume", process_id: "child" }, timestamp: 10 })
    const resume = builder.getBlocks()[1]!
    output.changeBlocks([dispatch, resume], [upsertChange(1, resume)])
    await flush()
    run("second")
    await flush()
    expect(shown.filter(row => row.kind === "agentGroup" && row.status === "active")).toHaveLength(1)
    answer("resume")
    if (placement === "reopened") output.rewrite(await history())
    await compare()
    expect(shown[1]).toMatchObject({ id: "resume", kind: "agentGroup", description: "Locate it", status: "active", activity: { detail: "old.ts" } })
    const counts: number[] = []
    for (const path of ["next.ts", "more.ts", "last.ts"]) {
      take()
      call(path, "read", { path })
      await flush()
      counts.push(take().length)
      await compare()
      expect(shown[1]).toMatchObject({ activity: { detail: path } })
    }
    expect(new Set(counts).size).toBe(1)
    settle("second", { status: "stopped", content: "Stopped" })
    await compare()
    expect(shown).toMatchObject([{ status: "interrupted" }, { status: "stopped", toolUseId: "dispatch" }])
  } finally {
    builder.dispose()
    projection.dispose()
    await cache.dispose()
    events.close()
  }
})

// A transcript read states the dispatch as the transcript assigned it. The
// row of a live parent holds what its builder last saw. Both state the same.
test.each([
  ["the parent resumes in the same run", "parent", "run-1"],
  ["the parent resumes as a new run", "parent", "run-2"],
  ["a person resumes in the same run", "person", "run-1"],
  ["a person resumes as a new run", "person", "run-2"],
] as const)("the line of a dispatch that %s yields to a parent Resume but follows a person's Resume", async (_name, by, runId) => {
  const { events, append, call, run, settle, cache } = fixture()
  call("dispatch", "subagent", { persona: "explorer", description: "Locate it" })
  append("chat-long", "session.child.linked", 1, { childSessionId: "child", lastUpdated: "2026-01-01T00:00:00.000Z" })
  run("run-1")
  if (runId === "run-1") append("child", "subagent.paused", 1, { childRunId: "run-1", pausedBy: "person" })
  else settle("run-1", { status: "failed", content: "Provider refused" })
  if (by === "parent") call("resume", "process", { action: "resume", process_id: "child" })
  if (runId === "run-1") append("child", "subagent.resumed", 2, { childRunId: "run-1", authorizationId: "explicit:dispatch", continuation: 1 })
  else run("run-2")
  if (by === "parent") append("chat-long", "tool.result.recorded", 3, { toolUseId: "resume", outcome: "ok", contentPreview: JSON.stringify({ status: "resumed", session_id: "child", id: runId }) })

  const card = { kind: "agentGroup", containerKind: "subagent", id: "dispatch", toolUseId: "dispatch", label: "Explorer", description: "Locate it", children: [], totalToolCount: 0, timestamp: 1, linkUri: "flywheel://session/child" } satisfies Partial<AgentGroupBlock>
  const failure = { title: "Subagent failed", message: "Provider refused", guidance: "" }
  const history: AnyBlock = runId === "run-1" ? { ...card, status: "interrupted", interruption: "resumed" } : { ...card, status: "error", failure }
  const live: AnyBlock = runId === "run-1" ? { ...card, status: "paused", pausedBy: "agent" } : { ...card, status: "error", failure }
  const running: AnyBlock = { ...card, status: "active" }
  const superseded = { status: "interrupted", interruption: "resumed" }
  try {
    for (const status of ["active", "completed"] as const) {
      if (status === "completed") settle(runId, { status, content: "done" })
      for (const row of [history, live, running]) {
        const shown = await cache.projector("chat-long")(row)
        expect(shown).toMatchObject(by === "person" ? { status } : superseded)
        for (const other of by === "person" ? ["interruption", "failure", "pausedBy"] : ["activity", "activeStartedAt", "pausedBy", "summary"]) expect(shown).not.toHaveProperty(other)
      }
    }
  } finally {
    await cache.dispose()
    events.close()
  }
})
