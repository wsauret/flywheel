import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { resolveEventStoreDbFile } from "../../../src/infra/platform/files/paths.js"
import { chatTurnEndOf, CONTINUATION_MESSAGES, turnEndOfEntry } from "../../../src/orchestration/session/conversation/turn-end-record.js"
import { temporaryDirectories } from "../../helpers/directories.js"
import { recoverProject } from "../../helpers/project-recovery.js"
import { createChat, openProject, openTree, receipts, runTurn, type Chat, type Cut, type Mode, type Schedule } from "./_tool-crash.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"

const directory = temporaryDirectories()
const schedules: readonly [Mode, Schedule, readonly Cut[]][] = [
  ["ordinary", "saved", ["request", "input", "assistant", "before-A", "receipt-A", "checkpoint", "display", "history"]],
  ["ordinary", "stream", ["request", "input", "before-A", "receipt-A", "checkpoint", "assistant", "display", "history"]],
  ["nested", "saved", ["request", "input", "assistant", "before-A", "receipt-A", "result-A", "before-B", "receipt-B", "result-B", "checkpoint", "display", "history"]],
  ["nested", "stream", ["request", "input", "before-A", "receipt-A", "result-A", "before-B", "receipt-B", "result-B", "checkpoint", "assistant", "display", "history"]],
  ["nested", "split", ["request", "input", "before-A", "receipt-A", "result-A", "assistant", "before-B", "receipt-B", "result-B", "checkpoint", "display", "history"]],
]

/** Capture the committed SQLite image through an independent reader, not the
 *  writer's pending state. A real kill at each cut must recover identically. */
async function capture(mode: Mode, schedule: Schedule) {
  const project = openProject(directory("capture-"))
  const reader = new Database(project.db, { readonly: true })
  const images = new Map<Cut, { db: Buffer; rows: string[] }>()
  try {
    const chat = await createChat(project)
    await runTurn(project, chat, mode, schedule, phase => {
      assert.ok(!images.has(phase))
      images.set(phase, { db: reader.serialize(), rows: receipts(project.receipts) })
    })
    return { chat, images }
  } finally {
    reader.close()
    project.store.close()
  }
}

async function crash(mode: Mode, schedule: Schedule, cut: Cut, intent: "drop" | "start" = "start") {
  const root = directory("kill-")
  let ready: Chat | undefined
  const child = Bun.spawn([process.execPath, "--env-file=.env.test", "--conditions=browser", join(import.meta.dir, "_tool-crash.ts"), root, mode, schedule, cut, intent], {
    env: { HOME: join(root, "home"), TMPDIR: root, PATH: process.env.PATH }, stdin: "ignore", stdout: "inherit", stderr: "inherit", windowsHide: true,
    ipc(message: { chat: Chat; phase: Cut }, handle) {
      if (message.phase !== cut) return
      ready = message.chat
      handle.kill("SIGKILL")
    },
  })
  const guard = setTimeout(() => child.kill("SIGKILL"), 15_000)
  try {
    expect(await child.exited).not.toBe(0)
    assert.ok(ready, `The child never reached ${cut}`)
    if (process.platform !== "win32") expect(child.signalCode).toBe("SIGKILL")
    return { root, chat: ready }
  } finally { clearTimeout(guard) }
}

async function inspect(project: ReturnType<typeof openProject>, chat: Chat) {
  const { sessionId } = chat
  const facts = project.store.read({ sessionId })
  const requests = facts.filter(fact => fact.type === "model.requested").map(fact => fact.payload.requestId)
  const inputs = facts.filter(fact => fact.type === "tool.input.completed").map(({ payload }) => {
    expect(requests).toContain(payload.modelRequestId)
    return [payload.toolUseId, payload.toolName, payload.parentToolUseId]
  })
  const results = facts.filter(fact => fact.type === "tool.result.recorded").map(({ payload }) => [payload.toolUseId, payload.outcome, payload.parentToolUseId])
  const holds = project.store.readInFlight(sessionId, "finalized-tool-result").length
  const tree = await openTree(project, chat)
  try {
    const branch = await tree.getBranch()
    const records = branch.flatMap(entry => entry.kind === "message" && turnEndOfEntry(entry)?.reason === "crash" ? [String(entry.message.content)] : [])
    return { inputs, results, holds, records, requests: requests.length, end: chatTurnEndOf(branch), kinds: branch.flatMap(entry => entry.kind === "message" ? [entry.message.kind] : []) }
  } finally { tree.dispose() }
}

async function resume(root: string, chat: Chat, mode: Mode, repeat = false) {
  const project = openProject(root)
  const initial = receipts(project.receipts)
  const { sessionId } = chat
  const before = await inspect(project, chat)
  let after
  try {
    expect(await recoverProject(project)).toEqual({ sessionIds: [sessionId], degraded: [] })
    expect((await project.manager.read(sessionId))?.lifecycleState).toBe("inactive")
    after = await inspect(project, chat)
    expect(after.end).toMatchObject({ recorded: true, end: { reason: "crash" } })
    expect(after.records).toHaveLength(1)
    expect(after.holds).toBe(0)
    expect(after.inputs).toEqual(before.inputs)
    expect(after.requests).toBe(1)
    expect(receipts(project.receipts)).toEqual(initial)
  } finally { project.store.close() }
  const reopened = openProject(root)
  try {
    expect(await recoverProject(reopened)).toEqual({ sessionIds: [], degraded: [] })
    expect(await inspect(reopened, chat)).toEqual(after)
    await reopened.manager.updateLifecycleState(sessionId, "active")
    const requests = await runTurn(reopened, chat, mode, "saved", () => {}, repeat ? "repeat" : "resume")
    expect(requests).toHaveLength(repeat ? 2 : 1)
    const wire = requests[0]
    assert.ok(wire)
    expect(wire.filter(message => message.kind === "user").map(message => message.content)).toEqual(["Submit once.", ...after.records, CONTINUATION_MESSAGES.resumed])
    const final = await inspect(reopened, chat)
    expect(final.records).toEqual(after.records)
    expect(final.end).toBeUndefined()
    if (!repeat) {
      expect(final.inputs).toEqual(after.inputs)
      expect(final.results).toEqual(after.results)
    }
    return { before, after, wire, initial, final: receipts(project.receipts) }
  } finally { reopened.store.close() }
}

/** Only the submitted operations and the cut decide what the external service
 *  received. Flywheel cannot know whether a call with no result ran. */
function checkReceipts(rows: string[], mode: Mode, reached: ReadonlySet<Cut>) {
  const operations = rows.map(row => row.split(":")[0])
  assert.equal(new Set(operations).size, rows.length, "duplicate external action")
  const expected = []
  if (reached.has("receipt-A")) expected.push(mode === "ordinary" ? "A:call" : "A:call#1")
  if (reached.has("receipt-B")) expected.push("B:call#2")
  assert.deepEqual(rows, expected, "lost or unexpected external action")
}

function checkRecovery(outcome: Awaited<ReturnType<typeof resume>>, mode: Mode, reached: ReadonlySet<Cut>) {
  const { before, after, wire, initial, final } = outcome
  checkReceipts(initial, mode, reached)
  checkReceipts(final, mode, reached)
  const saved = reached.has("assistant")
  const finished = reached.has("checkpoint")
  const name = mode === "ordinary" ? "submit" : "code"
  expect(before.holds).toBe(Number(finished && !reached.has("history")))
  expect(before.kinds).toEqual(["user", ...(saved ? ["assistant" as const] : []), ...(reached.has("history") ? ["toolResult" as const] : [])])
  const expectedInputs = reached.has("input") ? [["call", name, undefined]] : []
  const expectedResults = reached.has("input") ? [["call", finished ? "ok" : "interrupted", undefined]] : []
  const notice = after.records[0] ?? ""
  const reported = notice.match(/Tools that finished: ([^.]+)\./)?.[1]?.split(", ") ?? []
  const uncertain = notice.match(/may not have run: ([^.]+)\./)?.[1]?.split(", ") ?? []
  if (mode === "nested") {
    for (const [item, id] of [["A", "call#1"], ["B", "call#2"]] as const) {
      if (!reached.has(`before-${item}`)) continue
      const known = reached.has(`result-${item}`)
      expectedInputs.push([id, "submit", "call"])
      expectedResults.push([id, known ? "ok" : "interrupted", "call"])
      if (!finished) expect(known ? reported : uncertain).toContain(`submit [${id}]`)
      expect(known ? uncertain : reported).not.toContain(`submit [${id}]`)
    }
  }
  expect(before.inputs).toEqual(expectedInputs)
  expect(before.results.toSorted()).toEqual(expectedResults.filter(([id, status]) => id === "call" ? reached.has("display") : status === "ok").toSorted())
  expect(after.results.toSorted()).toEqual(expectedResults.toSorted())
  const visible = wire.filter(message => message.kind === "toolResult")
  expect(visible).toHaveLength(Number(saved))
  if (saved) {
    const result = visible[0]
    assert.ok(result)
    expect(result.toolUseId).toBe("call")
    expect(Boolean(result.interrupted)).toBe(!finished)
    expect(Boolean(result.isError)).toBe(!finished)
    if (finished) for (const row of initial) expect(JSON.stringify(result.content)).toContain(`accepted:${row[0]}`)
  } else if (reached.has("input")) {
    expect(finished ? reported : uncertain).toContain(name)
  }
}

for (const [mode, schedule, phases] of schedules) test(`${mode} tool crash, ${schedule}: snapshot replay matches process death`, async () => {
  const captured = await capture(mode, schedule)
  expect([...captured.images.keys()]).toEqual([...phases])
  // Common prefixes and fully settled tails need only one kill.
  const cuts = phases.filter(cut => {
    if (schedule === "split") return ["assistant", "before-B", "receipt-B", "result-B"].includes(cut)
    return schedule === "saved" || !["request", "input", "display", "history"].includes(cut)
  })
  // Amortize cold process starts without launching the whole matrix at once.
  // Join every child even on failure before the case releases its directories.
  for (let i = 0; i < cuts.length; i += 3) {
    const batch = cuts.slice(i, i + 3)
    const children = await Promise.allSettled(batch.map(cut => crash(mode, schedule, cut)))
    for (const [index, outcome] of children.entries()) {
      const cut = batch[index]
      assert.ok(cut)
      if (outcome.status === "rejected") throw new Error(`Crash at ${cut} failed`, { cause: outcome.reason })
      const image = captured.images.get(cut)
      assert.ok(image)
      const root = directory("replay-")
      const db = resolveEventStoreDbFile(projectStateDir(join(root, "project")))
      mkdirSync(dirname(db), { recursive: true })
      writeFileSync(db, image.db)
      if (image.rows.length) writeFileSync(join(root, "receipts"), image.rows.join("\n") + "\n")
      const replayed = await resume(root, captured.chat, mode)
      checkRecovery(replayed, mode, new Set(phases.slice(0, phases.indexOf(cut) + 1)))
      expect(await resume(outcome.value.root, outcome.value.chat, mode), cut).toEqual(replayed)
    }
  }
}, 60_000)

for (const mode of ["ordinary", "nested"] as const) {
  test(`${mode} receipt check detects a lost action and an explicit replay with a fresh call ID`, async () => {
    const reached = new Set<Cut>(["receipt-A", "receipt-B"])
    if (mode === "ordinary") reached.delete("receipt-B")
    const dropped = await crash(mode, "saved", "history", "drop")
    const loss = await resume(dropped.root, dropped.chat, mode)
    expect(() => checkReceipts(loss.final, mode, reached)).toThrow("lost or unexpected external action")
    const saved = await crash(mode, "saved", "history")
    const duplicate = await resume(saved.root, saved.chat, mode, true)
    expect(() => checkReceipts(duplicate.final, mode, reached)).toThrow("duplicate external action")
  }, 45_000)
}
