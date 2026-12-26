import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { buildMutationDiffEvidence } from "../../../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js"
import { buildMutationEvidence, buildMutationFileEvidence, type MutationEvidence } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { MUTATION_EVIDENCE_BUDGET } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence-schema.js"
import { readSessionContentRange } from "../../../../../../src/infra/substrate/session-content.js"
import { asAsyncEventReadSurface, CorruptEventRowError, type StoredFact } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { getSessionFileEdits } from "../../../../../../src/orchestration/session/metadata/catalog/session-file-edits.js"
import { buildSessionChildLinkedFact, buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { inMemoryEventReader } from "../../../../../helpers/in-memory-event-reader.js"
import { countStateRequests, factsRead } from "../../../../../helpers/state-requests.js"
import { edit, fixture, row } from "../../_session-change-fixtures.js"

type Stage = ReturnType<typeof fixture>["stage"]
/** The result of one tool call, whose evidence retains a patch for each path. */
async function tool(position: number, toolUseId: string, paths: readonly string[], stage: Stage) {
  const files = paths.map(path => ({ path, change: "modified" as const, unifiedDiff: `PATCH ${path}` }))
  return result(position, toolUseId, await buildMutationDiffEvidence({ version: 1, files, omissions: [] }, toolUseId, stage))
}
function result(position: number, toolUseId: string, mutationEvidence: MutationEvidence | { readonly broken: true }) {
  return row(position, "tool.result.recorded", { toolUseId, outcome: "ok", details: { mutationEvidence } }, 3)
}
const patchText = (retained: Awaited<ReturnType<Awaited<ReturnType<typeof getSessionFileEdits>>["retainedPatch"]>>) =>
  retained.kind === "patch" ? retained.unifiedDiff : undefined

test("the runtime mutation_diff artifact wins over the tool diff, which still serves a change without one", async () => {
  const data = fixture([edit(1, "/root/a", "x", "RUNTIME")])
  const evidence = await buildMutationFileEvidence({
    mutationId: "m-1", path: "/root/a", before: { kind: "text", text: "x" }, after: { kind: "text", text: "RUNTIME" },
  }, data.stage)
  data.rows.push(row(2, "file.artifact.recorded", {
    mutationId: "m-1", artifactId: "art-2", ownerKind: "tool_call", ownerId: "tool-1", artifactKind: "mutation_diff", path: "/root/a", evidence,
  }, 4), await tool(3, "tool-1", ["/root/a"], data.stage),
  edit(4, "/root/b", "x", "y"), await tool(5, "tool-4", ["/root/b", "/root/z"], data.stage), edit(6, "/root/c", "x", "y"))
  const edits = await getSessionFileEdits(data.projectionReader, "s")
  const change = (path: string) => edits.files().find(file => file.path === path)!.changes[0]!
  expect(patchText(await edits.retainedPatch(change("/root/a")))).toContain("+RUNTIME")
  expect(patchText(await edits.retainedPatch(change("/root/b")))).toBe("PATCH /root/b")
  expect(await edits.retainedPatch(change("/root/c"))).toEqual({ kind: "unretained" })
  expect(data.reader.toolContent.resolve).not.toHaveBeenCalled()
})

test("settled per-file evidence survives a missing final result and reads only that file", async () => {
  const nodes = new Map<string, unknown>()
  const evidence = await buildMutationFileEvidence({
    mutationId: "m-1", path: "/root/a", before: { kind: "text", text: "before\n" },
    after: { kind: "text", text: "after\n" },
  }, async rows => { for (const node of rows) nodes.set(node.sha256, node.node) })
  if (!evidence) throw new Error("Expected changed file evidence")
  const data = fixture([edit(1, "/root/a", "x", "y"), row(2, "file.artifact.recorded", {
    mutationId: "m-1", artifactId: "art-2", ownerKind: "tool_call", ownerId: "tool-1",
    artifactKind: "mutation_diff", path: "/root/a", evidence,
  }, 4)])
  data.projectionReader.readSessionContentRange = async (_session, reference, offset, length) =>
    readSessionContentRange(reference, offset, length, async hash => nodes.get(hash) ?? null)
  const edits = await getSessionFileEdits(data.projectionReader, "s")
  const change = edits.files()[0]!.changes[0]!
  data.queries.length = 0
  expect(patchText(await edits.retainedPatch(change))).toContain("-before\n+after")
  expect(data.queries).toEqual([{ sessionId: "s", positions: [2], types: ["file.artifact.recorded"] }])
  nodes.clear()
  expect(await edits.retainedPatch(change)).toEqual({ kind: "unretained" })
})

test.each([
  ["omitted", async (stage: Stage) => result(2, "tool-1", await buildMutationEvidence([{ kind: "omitted", path: "/root/a", displayPath: "a", reason: "sensitive" }], stage)), "sensitive"],
  ["multi-target", (stage: Stage) => tool(2, "tool-1", ["/root/a", "/root/a"], stage), "unretained"],
  ["foreign path", (stage: Stage) => tool(2, "tool-1", ["/root/other"], stage), "unretained"],
  ["undecodable", async () => result(2, "tool-1", { broken: true }), "unretained"],
] as const)("%s tool evidence keeps the change unretained without a history gap", async (_name, evidence, kind) => {
  const data = fixture([edit(1, "/root/a", "x", "y")])
  data.rows.push(await evidence(data.stage))
  const edits = await getSessionFileEdits(data.projectionReader, "s")
  expect(await edits.retainedPatch(edits.files()[0]!.changes[0]!)).toEqual({ kind })
  expect(edits.unknownFileMutationGaps()).toBe(0)
})

test("a malformed per-file settlement cannot fall back to an older tool summary", async () => {
  const data = fixture([edit(1, "/root/a", "x", "y")])
  data.rows.push(await tool(2, "tool-1", ["/root/a"], data.stage),
    row(3, "file.artifact.recorded", { mutationId: "m-1", artifactKind: "mutation_diff", evidence: { broken: true } }, 4))
  const edits = await getSessionFileEdits(data.projectionReader, "s")
  expect(await edits.retainedPatch(edits.files()[0]!.changes[0]!)).toEqual({ kind: "unretained" })
})

test("a corrupt file row is an unknown gap and a later readable row still folds", async () => {
  const data = fixture([edit(2, "/root/a", null, "a")])
  const read = data.reader.readTolerant
  data.reader.readTolerant = query => {
    const rows = read(query)
    if (query?.types?.includes("file.changed") && (query.afterPosition ?? 0) < 1) {
      rows.unshift(new CorruptEventRowError({ aggregateId: "session:s", seq: 1, type: "file.changed", version: 4, timestamp: 1, actor: "flywheel", sessionId: "s", eventId: "bad-json", position: 1, rawPayload: "SECRET" }, "bad JSON"))
    }
    return rows
  }
  const edits = await getSessionFileEdits(data.projectionReader, "s")
  expect(edits.unknownFileMutationGaps()).toBe(1)
  expect(edits.files().map(file => file.path)).toEqual(["/root/a"])
})

test("exposes each landing with whether it accounts for every file, also when it published none or its list is cut", async () => {
  const data = fixture([])
  const landing = async (position: number, outcome: "landed" | "conflict", entries: Parameters<typeof buildMutationEvidence>[0]) => {
    data.rows.push(row(position, "file.landing.recorded", { landingId: `l-${position}`, base: "base", conversationId: "c", sessionIds: ["s", "child"], outcome, mutationEvidence: await buildMutationEvidence(entries, data.stage) }))
  }
  const applied = async (path: string) => ({ kind: "applied" as const, file: (await buildMutationFileEvidence({ mutationId: `m-${path}`, path, before: { kind: "absent" }, after: { kind: "text", text: "x" } }, data.stage))! })
  const held = { kind: "not_applied" as const, path: "a", reason: "held" }
  await landing(1, "landed", [held])
  await landing(2, "conflict", [await applied("/root/b"), held])
  await landing(3, "landed", await Promise.all(Array.from({ length: MUTATION_EVIDENCE_BUDGET.files + 1 }, (_, index) => applied(`/root/many-${index}`))))
  const edits = await getSessionFileEdits(data.projectionReader, "s")
  const landings = edits.landings()
  const common = { base: "base", conversationId: "c", sessionIds: ["s", "child"] }
  expect(landings).toEqual([
    { ...common, position: 1, accountsForAll: true, notApplied: [held] },
    { ...common, position: 2, accountsForAll: false, notApplied: [held] },
    { ...common, position: 3, accountsForAll: false, notApplied: [] },
  ])
  expect(edits.files().find(file => file.path === "/root/b")!.changes[0]!.landing).toBe(landings[1]!)
  expect(edits.unknownFileMutationGaps()).toBe(1)
})

/** A store where `root` launched `children` subagents, and it and each child recorded `history` edits. */
function launchedTree(children: number, history: number) {
  const events: StoredFact[] = []
  const append = (sessionId: string, fact: Pick<StoredFact, "type" | "version" | "actor" | "payload">) => {
    const position = events.length + 1
    events.push({ ...fact, position, id: `fact-${position}`, seq: position, aggregateId: `session:${sessionId}`, sessionId, timestamp: position })
  }
  const now = "2026-01-01T00:00:00.000Z"
  const change = (sessionId: string, path: string) => {
    const { type, version, actor, payload } = edit(events.length + 1, path, null, sessionId)
    append(sessionId, { type, version, actor, payload })
  }
  for (let step = 0; step < history; step++) change("root", `/root/root-${step}`)
  for (let index = 0; index < children; index++) {
    const sessionId = `child-${index}`
    append(sessionId, buildSessionCreatedFact({ kind: "subagent", command: "subagent", label: sessionId, conversationId: `${sessionId}-c`, createdAt: now, lastUpdated: now, lifecycleState: "inactive", executionCwd: resolve("/root"), launchedFrom: { parentSessionId: "root", conversationId: "root-c", toolUseId: `launch-${sessionId}` } }))
    append("root", buildSessionChildLinkedFact(sessionId, now))
    for (let step = 0; step < history; step++) change(sessionId, `/root/${index}-${step}`)
  }
  return { events, change }
}

test("a session's fold holds only its own edits, and a change costs reads that grow with neither its launched sessions nor history", async () => {
  const costs = async (children: number, history: number) => {
    const tree = launchedTree(children, history)
    const counter = countStateRequests(asAsyncEventReadSurface(inMemoryEventReader(tree.events)))
    expect((await getSessionFileEdits(counter.reader, "root")).files().map(file => file.path)).toEqual(Array.from({ length: history }, (_, step) => `/root/root-${step}`))
    expect((await getSessionFileEdits(counter.reader, "child-0")).files().map(file => file.path)).toEqual(Array.from({ length: history }, (_, step) => `/root/0-${step}`))
    counter.take()
    const steps: [number, number][] = []
    const step = async () => {
      const edits = await getSessionFileEdits(counter.reader, "root")
      const requests = counter.take()
      steps.push([requests.length, factsRead(requests)])
      return edits.files().length
    }
    expect(await step()).toBe(history)
    tree.change("child-0", "/root/child-new")
    expect(await step()).toBe(history)
    for (let change = 0; change < 3; change++) {
      tree.change("root", `/root/new-${change}`)
      expect(await step()).toBe(history + change + 1)
    }
    return steps
  }
  const few = await costs(3, 1)
  expect(await costs(80, 20)).toEqual(few)
  expect(few.map(([, facts]) => facts)).toEqual([0, 0, 1, 1, 1])
})
