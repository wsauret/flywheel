import { expect, setDefaultTimeout, test } from "bun:test"
import { applyPatch, parsePatch } from "diff"
import { buildMutationDiffEvidence } from "../../../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js"
import { buildMutationDiff } from "../../../../../../src/infra/substrate/file-mutations/mutation-diff.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import type { GitAiAttributionService } from "../../../../../../src/orchestration/agent-runtime/git-ai-attribution-service.js"
import type { LandingRecordTarget } from "../../../../../../src/orchestration/modules/cloud-agents/landing/landing-record.js"
import { createConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { parseFileMutationFact } from "../../../../../../src/orchestration/session/file-mutations/file-mutation-facts.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { buildArtifactContext } from "../../../../../../src/orchestration/workflow-host/attempt/artifact-context.js"
import { projectFolders } from "../../../../../helpers/directories.js"
import { landingHarness, landingRecorder, LINES, withLine } from "./_landing-harness.js"

/** Work that lands again because its first landing left no record, up to the text that a later workflow agent reads. */

setDefaultTimeout(60_000)
const project = landingHarness()
type Project = Awaited<ReturnType<typeof project>>

/** A workflow agent on a machine. Its tool edits `lines.txt`, and a plain shell command writes `shell.txt`. */
async function workflowAgent(home: Project) {
  const recorder = landingRecorder(home)
  const { store, writer } = recorder
  const timestamp = "2026-01-01T00:00:00.000Z"
  store.append(buildSessionMetadataAppend("a", buildSessionCreatedFact({
    kind: "workflow-agent", command: "workflow-agent", conversationId: "conversation", label: "step", lifecycleState: "inactive", lastUpdated: timestamp,
    launchedFrom: { parentSessionId: "chat", toolUseId: "launch" }, workflowMembership: { kind: "attempt", workflowId: "workflow", attemptId: "attempt" },
  })))
  const reader = asAsyncEventReadSurface(store)
  const tree = await createConversationTree({ conversationId: "conversation", sessionId: "a", store: reader, writer: asAsyncEventWriter(store) })
  await tree.appendMessages([{ kind: "assistant", content: [{ type: "tool_use", id: "tool", name: "edit", input: {} }] }])
  tree.dispose()

  const machine = await home.machine("a")
  const edited = withLine(2, "TOOL")
  machine.write("lines.txt", edited)
  const digest = (text: string) => ({ bytes: Buffer.byteLength(text), sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"), preview: "" })
  const access = { kind: "posix" as const, mode: 0o644 }
  await writer.record(parseFileMutationFact({
    type: "file.changed", version: 4, actor: "flywheel",
    payload: {
      mutationId: "edit", operationId: "tool", origin: { kind: "tool_call", toolUseId: "tool" }, path: home.at("lines.txt"), displayPath: "lines.txt",
      changeKind: "modified", before: digest(LINES), after: digest(edited), beforeAccess: access, afterAccess: access,
    },
  }))
  const diff = buildMutationDiff([{ path: "lines.txt", before: { kind: "text", text: LINES }, after: { kind: "text", text: edited } }])
  const mutationEvidence = await buildMutationDiffEvidence(diff, "tool", nodes => writer.stageSessionContentNodes(nodes))
  await writer.record({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "tool", outcome: "ok", details: { mutationEvidence } } })
  machine.write("shell.txt", "SHELL\n")

  let refusals = 0
  const record: LandingRecordTarget = {
    ...recorder.record,
    writer: { stageSessionContentNodes: nodes => writer.stageSessionContentNodes(nodes), record: async fact => refusals-- > 0 ? null : writer.record(fact) },
  }
  return {
    ...recorder, machine, record,
    /** The store refuses the next record, and takes the ones after it. */
    refuseOne: () => { refusals = 1 },
    /** What a later agent reads of this one's work: the diff of each file, in order, and the reasons for edits that did not land. */
    async laterAgentReads() {
      const { fileEdits } = await buildArtifactContext([{ agentName: "Step", conversationIds: ["conversation"], handoffs: [] }], { executionCwd: home.root, ...projectFolders(home.root), reader, workflowId: "workflow" }, new AbortController().signal)
      const patches = parsePatch(fileEdits?.split("```diff\n")[1]?.split("\n```")[0] ?? "")
      return {
        changes: patches.map(patch => [patch.newFileName, patch.hunks.flatMap(({ lines }) => lines.filter(line => /^[+-]/.test(line)))]),
        patches, notApplied: fileEdits?.match(/^# not applied: .*$/gm) ?? [],
      }
    },
    recordedTypes: () => store.read({ sessionId: "a" }).map(({ type }) => type).filter(type => type.startsWith("file.")),
  }
}

const TOOL = ["b/lines.txt", ["-line 2", "+TOOL"]]
const SHELL = ["b/shell.txt", ["+SHELL"]]
const refs = async (home: Project, gitDir: string) => Object.fromEntries((await home.git(`--git-dir=${gitDir}`, "for-each-ref", "--format=%(refname:lstrip=3) %(objectname)", "refs/flywheel/a")).split("\n").map(row => row.split(" ")))
const privateGitDir = async (home: Project) => `${home.stateRoot}/${[...new Bun.Glob("*.git").scanSync({ cwd: home.stateRoot, onlyFiles: false })][0]}`

test("work that a stop cut off before its record tells a later agent the same as work that landed once", async () => {
  const home = await project()
  using agent = await workflowAgent(home)
  home.write("lines.txt", withLine(11, "person"))
  const work = { directory: home.root, agent: "a", ...await agent.machine.capture() }
  await home.landings.land(work)
  const before = home.snapshot()

  const credited: unknown[] = []
  const service: GitAiAttributionService = {
    status: () => ({ kind: "available" }), subscribe: () => () => {}, checkAvailability: async () => ({ kind: "available" }),
    direct: operation => { credited.push(operation) }, readyForCommit: async () => {}, dispose: async () => {},
  }
  const again = { ...work, record: agent.record, attribution: { model: "model", conversationId: "conversation", service } }
  expect(await home.restart().land(again)).toMatchObject({ kind: "landed", published: [], base: work.work, evidence: { applied: 2, notApplied: 0 } })
  expect(home.snapshot()).toEqual(before)
  expect(credited).toEqual([])
  expect(agent.recordedTypes()).toEqual(["file.changed", "file.landing.recorded"])
  const read = await agent.laterAgentReads()
  // The person's line is no change of the agent.
  expect([read.changes, read.notApplied]).toEqual([[TOOL, SHELL], []])

  // A stop after the record, and before the caller kept the answer.
  expect(await home.restart().land(again)).toMatchObject({ kind: "landed", published: [], evidence: { applied: 2 } })
  expect((await agent.laterAgentReads()).changes).toEqual([TOOL, SHELL])
})

test("a landing whose record the store refused keeps the agent's base, and the same work lands again with its record", async () => {
  const home = await project()
  using agent = await workflowAgent(home)
  const work = { directory: home.root, agent: "a", ...await agent.machine.capture(), record: agent.record }
  agent.refuseOne()
  const refused = await home.landings.land(work)
  expect(refused).toMatchObject({ kind: "landed", base: work.base, unrecorded: expect.any(String) })
  expect([...refused.published].sort()).toEqual(["lines.txt", "shell.txt"])
  const gitDir = await privateGitDir(home)
  expect(await refs(home, gitDir)).toEqual({ base: work.base, work: work.work })

  const before = home.snapshot()
  expect(await home.landings.land(work)).toMatchObject({ kind: "landed", published: [], base: work.work, evidence: { applied: 2, notApplied: 0 } })
  expect(home.snapshot()).toEqual(before)
  expect(await refs(home, gitDir)).toEqual({ base: work.work })
  expect((await agent.laterAgentReads()).changes).toEqual([TOOL, SHELL])
})

test("a second landing states a deletion and a binary file as held, and an ignored file and one in a nested repository as not applied", async () => {
  const home = await project({ setup: files => { files.write("gone.txt", "gone\n") } })
  home.write("nested/inside.txt", "person\n")
  await home.git("init", "-q", "nested")
  using recorder = landingRecorder(home)
  const machine = await home.machine("a")
  machine.remove("gone.txt")
  machine.write("binary", new Uint8Array([0xff, 1]))
  machine.write("notes.tmp", "agent\n")
  machine.write("nested/inside.txt", "agent\n")
  home.write(".gitignore", "*.tmp\n")
  const work = { directory: home.root, agent: "a", ...await machine.capture() }
  await home.landings.land(work)
  const landing = await home.restart().land({ ...work, record: recorder.record })
  expect(landing).toMatchObject({ kind: "landed", published: [], evidence: { applied: 2, removed: 1, added: 1, notApplied: 2 } })
  const [recorded] = await recorder.landings()
  expect(recorded?.notApplied.map(({ path, reason }) => [path, reason]).toSorted()).toEqual([["nested/inside.txt", "it is in a nested repository"], ["notes.tmp", "the project ignores it"]])
})

test("later work after a refused record brings the record of all work since the last recorded landing", async () => {
  const home = await project()
  using agent = await workflowAgent(home)
  agent.refuseOne()
  expect(await agent.machine.land({ record: agent.record })).toMatchObject({ kind: "landed", unrecorded: expect.any(String) })
  // Another line of a file that the project holds in part, and one more file.
  const final = withLine(7, "LATER", agent.machine.text("lines.txt"))
  agent.machine.write("lines.txt", final)
  agent.machine.write("more.txt", "MORE\n")
  const landing = await agent.machine.land({ record: agent.record })
  expect(landing).toMatchObject({ kind: "landed", evidence: { applied: 3, notApplied: 0 } })
  expect([...landing.published].sort()).toEqual(["lines.txt", "more.txt"])
  const { changes, patches } = await agent.laterAgentReads()
  expect(changes.toSorted()).toEqual([["b/lines.txt", ["-line 2", "+TOOL", "-line 7", "+LATER"]], ["b/more.txt", ["+MORE"]], SHELL])
  expect(applyPatch(LINES, patches.find(({ newFileName }) => newFileName === "b/lines.txt")!)).toBe(final)
})

test("a conflict whose published files have no record is no new base, and the next one records them", async () => {
  let written = false
  const home = await project({ beforeLaunch: command => {
    if (written || !command.includes("--batch=%(objectsize)")) return
    written = true
    home.write("lines.txt", withLine(2, "person"))
  } })
  using agent = await workflowAgent(home)
  const work = { directory: home.root, agent: "a", ...await agent.machine.capture(), record: agent.record }
  agent.refuseOne()
  expect(await home.landings.land(work)).toMatchObject({ kind: "failed", reason: expect.stringContaining("record"), published: ["shell.txt"], unrecorded: expect.any(String), kept: { commit: work.work } })
  expect(await refs(home, await privateGitDir(home))).toEqual({ base: work.base, work: work.work })

  const conflict = await agent.machine.land({ record: agent.record })
  expect(conflict).toMatchObject({ kind: "conflict", conflicts: [{ path: "lines.txt" }], published: [], evidence: { applied: 1, notApplied: 1 } })
  if (conflict.kind !== "conflict") throw new Error("unreachable")
  await agent.machine.merge(conflict)
  agent.machine.write("lines.txt", withLine(2, "BOTH"))
  expect(await agent.machine.land({ record: agent.record })).toMatchObject({ kind: "landed", published: ["lines.txt"] })
  expect((await agent.laterAgentReads()).changes).toEqual([SHELL, ["b/lines.txt", ["-person", "+BOTH"]]])
})