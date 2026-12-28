import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, type EventStoreAppend, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { attachProjectionFoldCache, openProjectionFoldCache, type ProjectionFoldCache } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createSubagentRunsByToolUseIdCursorReader } from "../../../../../src/orchestration/modules/subagents/history/subagent-history.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"

const directory = temporaryDirectories()
const opened: { close(): void | Promise<void> }[] = []
afterEach(async () => {
  for (const owned of opened.splice(0).toReversed()) await owned.close()
})

const parent = "parent"
const child = "child"
function fact(sessionId: string, type: string, payload: EventStoreAppend["payload"], actor = "flywheel", version = type === "tool.result.recorded" ? 3 : 1): EventStoreAppend {
  return { aggregateId: `session:${sessionId}`, sessionId, type, version, actor, timestamp: 10, payload }
}
const toolInput = (toolUseId: string, toolName: string, input: { readonly [key: string]: unknown }) => fact(parent, "tool.input.completed", {
  toolUseId, providerCallId: toolUseId, providerToolName: toolName, modelRequestId: "request-1", toolName, input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
}, "agent", 2)
const toolResult = (toolUseId: string, contentPreview?: string) => fact(parent, "tool.result.recorded", { toolUseId, outcome: "ok", ...(contentPreview ? { contentPreview } : {}) })
const runCreated = (childRunId: string, childSessionId = child, parentToolCallId = "dispatch") => fact(childSessionId, "child_run.created", {
  childSessionId, childRunId, conversationId: "child-conversation", parentSessionId: parent, parentConversationId: "parent-conversation", parentToolCallId,
  persona: { name: "explorer", kind: "persona" },
  capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: "grant" },
  admittedModuleIds: [], skillsRevision: 1, model: "test-model", tools: ["read"], executionCwd: "/scratch", budget: { maxTurns: 3, maxTokens: 1000 }, parentDepth: 0, description: "Read history",
}, "flywheel", 4)
const runFailed = (childRunId: string, childSessionId = child) => fact(childSessionId, "subagent.completed", { publications: [], childRunId, status: "failed", isError: true, durationMs: 10, totalTokens: 20, toolUses: 1, resultBytes: 1, resultSha256: "sha", resultPreview: "r" }, "flywheel", 6)

/** `cache`, and a wait until every fold that it was asked to save is written. */
function observedCache(cache: ProjectionFoldCache) {
  const unwritten = new Set<string>()
  return {
    cache: {
      ...cache,
      slot(role, key, version) {
        const slot = cache.slot(role, key, version)
        return {
          ...slot,
          folded(facts, foldMs, save) {
            unwritten.add(key)
            slot.folded(facts, foldMs, save)
          },
          async save(fold) {
            const written = await slot.save(fold)
            if (written) unwritten.delete(key)
            return written
          },
        }
      },
    } satisfies ProjectionFoldCache,
    async saved() {
      while (unwritten.size > 0) await Bun.sleep(1)
    },
  }
}

const linked = (childSessionId: string) => fact(parent, "session.child.linked", { childSessionId, lastUpdated: "2026-01-01T00:00:00.000Z" })

/** A parent with `settledCalls` ordinary settled tool calls, `settledChildren`
 *  linked children whose one run failed, one more linked child that failed,
 *  and one Resume of it that started a second run. Each process opens its own
 *  reader and the fold cache that the processes share, and reports the facts
 *  its first catch-up of the parent's runs read. */
async function reopenCost(settledCalls: number, settledChildren: number) {
  const root = directory("subagent-resume-calls-")
  const store: LocalSqliteEventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  opened.push(store)
  store.appendBatch(Array.from({ length: settledCalls }, (_, index) => [toolInput(`read-${index}`, "read", { path: "a" }), toolResult(`read-${index}`)]).flat())
  store.appendBatch(Array.from({ length: settledChildren }, (_, index) => [linked(`settled-${index}`), runCreated(`settled-run-${index}`, `settled-${index}`, `settled-dispatch-${index}`), runFailed(`settled-run-${index}`, `settled-${index}`)]).flat())
  store.appendBatch([
    linked(child),
    runCreated("run-1"), runFailed("run-1"),
    toolInput("resume", "process", { action: "resume", process_id: child }),
    runCreated("run-2"),
    toolResult("resume", JSON.stringify({ status: "resumed", session_id: child, id: "run-2" })),
    runFailed("run-2"),
  ])
  const foldsPath = join(root, "folds.sqlite")
  async function openProcess(build: string, savesPages: boolean) {
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const pagesSaved = Promise.withResolvers<void>()
    const { cache, saved } = observedCache(openProjectionFoldCache(foldsPath, build, {
      afterFacts: 1, quietMs: 0, onPageSave: (key) => { if (key === `subagent-parent-runs:${parent}`) pagesSaved.resolve() },
    }))
    opened.push(cache)
    attachProjectionFoldCache([counter.reader], cache, "executor")
    const catchUp = await createSubagentRunsByToolUseIdCursorReader(counter.reader, parent).replay()
    await saved()
    if (savesPages) await pagesSaved.promise
    return { facts: factsRead(counter.take()), resumed: catchUp.runs.resumesOf("run-2"), runs: catchUp.runs.callRunIds("dispatch") }
  }
  const cold = await openProcess("build-a", true)
  return { cold, warm: await openProcess("build-a", false), nextBuild: await openProcess("build-b", false) }
}

test("a reopened chat finds its Resume of a linked child from the saved folds, without reading its settled tool calls or its children's runs", async () => {
  const small = await reopenCost(2_000, 10)
  const large = await reopenCost(6_400, 60)
  for (const { cold, warm, nextBuild } of [small, large]) {
    for (const opening of [cold, warm, nextBuild]) {
      expect(opening.resumed).toEqual([{ toolUseId: "resume", sameRun: false }])
      expect(opening.runs).toEqual(["run-1", "run-2"])
    }
  }
  // Nothing of the tool history, the links, or the children's runs.
  for (const { warm, nextBuild } of [small, large]) expect({ warm: warm.facts, nextBuild: nextBuild.facts }).toEqual({ warm: 0, nextBuild: 0 })
})
