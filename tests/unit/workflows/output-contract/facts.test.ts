import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { buildHandoffValidatedFact, buildHandoffWrittenFact } from "../../../../src/workflows/output-contract/facts.js"
import { handoffRecords } from "../../../helpers/handoff-records.js"
import { renderAgentOutput } from "../../../../src/workflows/output-contract/render.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

let tmpDir = ""

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  tmpDir = ""
})

function makeTmpDir(): string {
  tmpDir = mkdtempSync(join(tmpdir(), "handoff-facts-test-"))
  return tmpDir
}

describe("step output facts", () => {
  it("replays each attempt with its own payload and validation issues", async () => {
    const sessionId = "handoff-replay"
    const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTmpDir())))
    const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(eventStore) })
    const plan = { attemptId: "s1", agentName: "Plan", definitionId: "spec-create", workflowDefinitionId: "plan-implement" }
    const work = { attemptId: "s2", agentName: "Work", definitionId: "implement", workflowDefinitionId: "plan-implement" }
    try {
      await writer.record(buildHandoffWrittenFact({ ...plan, content: { summary: "done", phases: ["build"] } }))
      await writer.record(buildHandoffValidatedFact({ ...plan, status: "passed", issues: [] }))
      await writer.record(buildHandoffWrittenFact({ ...work, content: { summary: "missing artifact" } }))
      await writer.record(buildHandoffValidatedFact({ ...work, status: "failed", issues: [{ path: "artifact", message: "missing file" }] }))

      const events = eventStore.read({ aggregateId: `session:${sessionId}` })
      expect(events.map(({ type }) => type)).toEqual(["handoff.written", "handoff.validated", "handoff.written", "handoff.validated"])
      const records = handoffRecords(events)
      expect(records).toMatchObject([
        { ...plan, content: { summary: "done", phases: ["build"] }, validationStatus: "passed", validationIssues: [] },
        { ...work, content: { summary: "missing artifact" }, validationStatus: "failed", validationIssues: [{ path: "artifact", message: "missing file" }] },
      ])
      expect(records[0]?.sha256).toMatch(/^[a-f0-9]{64}$/)
    } finally {
      writer.dispose()
      eventStore.close()
    }
  })

  it("replays a cited command run that a step wrote when it still sent the exit code, and renders it unchanged", async () => {
    const baseDir = makeTmpDir()
    const sessionId = "handoff-copied-exit-code"
    const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
    const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(eventStore) })
    // The record shape before the runtime filled exitCode: the model copied it, the boundary checked it.
    const content = { summary: "Fixed.", commands_run: [{ toolUseId: "toolu_1", exitCode: 1, observation: "2 failures", command: "bun test" }] }
    await writer.record(buildHandoffWrittenFact({ attemptId: "s1", agentName: "Fix", definitionId: "debug.fix", workflowDefinitionId: "debug", content }))

    const [record] = handoffRecords(eventStore.read({ aggregateId: `session:${sessionId}` }))
    expect(record?.content).toEqual(content)
    expect(renderAgentOutput(record?.content ?? {}, {})).toContain("- `bun test` (exit 1): 2 failures")

    writer.dispose()
    eventStore.close()
  })
})
