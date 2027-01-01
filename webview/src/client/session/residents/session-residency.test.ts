import { activeModelOf } from "./active-model.js"
import { shownOf } from "../../../../../src/protocol/runtime/reading.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"
import { createMemo, createRoot } from "solid-js"

import type { MutationEvidenceReader } from "../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { recordedQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { createWorkspace } from "../client-workspace.js"
import { agentRow, BODY_BYTES, blockIds, evidenceFiles, evidenceManifest, residentConnection, text } from "./resident-connection-fixture.js"

/** A page keeps its recently shown sessions resident: a return shows what
 *  it kept at once and reads nothing, and the page holds the root chat of
 *  each resident session (PI-REMOTE-008). */

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve) })
/** Model large payloads at the accounting seam. The real reader still owns
 * publications, retained metadata, and release. */
function modelEvidenceBytes(reader: MutationEvidenceReader, bytes: number): void {
  const held = Object.getOwnPropertyDescriptor(reader, "heldBytes")?.get
  assert.ok(held)
  Object.defineProperty(reader, "heldBytes", { get: () => held.call(reader) === 0 ? 0 : bytes })
}

test("a switch reads only session data and a return shows hidden output and the kept seat without a read", async () => {
  const fake = residentConnection(2)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    assert.equal(session.sessionId, "chat-0")
    const beforeSwitch = fake.reads.length
    await session.select("chat-1")
    await settle()
    const reads = fake.readsSince(beforeSwitch)
    const workspace = new Set(["moduleSnapshot", "configSnapshot", "authStatusSnapshot", "snapshot", "commandCatalog"])
    assert.deepEqual(reads.filter((read) => workspace.has(read)), [])
    assert.deepEqual(reads.filter((read) => read.startsWith("authStatusSnapshot")), ["authStatusSnapshot chat-1"])
    assert.equal(reads.filter((read) => read.startsWith("roleSnapshot")).length, 1, "one seat read names the model and the panel's seat")

    fake.append("chat-0", text("chat-0-2"))
    const from = fake.reads.length
    const claims = fake.claims().length

    void session.select("chat-0")
    assert.equal(session.transcript?.status, "ready")
    assert.deepEqual(blockIds(session), ["chat-0-1", "chat-0-2"])
    assert.deepEqual(activeModelOf(shownOf(session.seat)), { model: "model-a", effort: "high" })
    await settle()
    assert.deepEqual(fake.readsSince(from), [])
    assert.equal(fake.claims().length, claims, "the runner of a resident session is already held")
  } finally { session.workspace.dispose() }
})

test("a return to a resident whose recovery failed keeps its window and memory on screen and reads it again", async () => {
  const fake = residentConnection(2)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    const transcript = session.transcript
    const memory = session.workspace.memory("chat-0")
    assert.ok(transcript !== undefined && memory !== undefined)
    fake.failWindows("chat-0", 4)
    jest.useFakeTimers()
    const recovering = transcript.refresh()
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await settle()
      jest.advanceTimersByTime(4_000)
    }
    await recovering
    jest.useRealTimers()
    assert.equal(transcript.status, "recovery-failed")
    await session.select("chat-1")
    await settle()
    const release = fake.holdWindow("chat-0")
    const from = fake.reads.length

    void session.select("chat-0")
    await settle()
    assert.deepEqual(fake.readsSince(from).filter((read) => read.startsWith("outputWindow")), ["outputWindow chat-0"])
    assert.equal(session.transcript, transcript, "the resident stays")
    assert.equal(session.workspace.memory("chat-0"), memory)
    assert.deepEqual(blockIds(session), ["chat-0-1"])
    release()
    await settle()
    assert.equal(transcript.status, "ready")
    assert.deepEqual(blockIds(session), ["chat-0-1"])
  } finally { jest.useRealTimers(); session.workspace.dispose() }
})

test("a session's agents list takes its own row patches and none of another followed session", async () => {
  const fake = residentConnection(1)
  const session = createWorkspace({ connection: fake.connection }).openView()
  const rows = [agentRow("working", "running"), agentRow("done", "completed")]
  try {
    await settle()
    assert.deepEqual(session.backgroundIndex, { status: "ready", rows })
    // The first reads of other parts can still start later, so only the reads of the list count.
    const listReads = () => fake.readsSince(0).filter((read) => read.startsWith("sessionBackgroundWork"))
    assert.deepEqual(listReads(), ["sessionBackgroundWork chat-0"])

    // Another client follows the subagent, and the runtime broadcasts its index.
    fake.backgroundPatched("child", 1, { kind: "background.row.updated", row: agentRow("working", "interrupted") })
    fake.backgroundPatched("child", 2, { kind: "background.row.removed", rowId: "done" })
    await settle()
    assert.deepEqual(session.backgroundIndex, { status: "ready", rows })
    fake.backgroundPatched("child", 3, { kind: "runtime.invalidate", reason: "overflow" })
    await settle()
    assert.deepEqual(session.backgroundIndex, { status: "ready", rows })
    assert.deepEqual(listReads(), ["sessionBackgroundWork chat-0"])

    fake.backgroundPatched("chat-0", 11, { kind: "background.row.updated", row: agentRow("working", "failed") })
    await settle()
    assert.deepEqual(session.backgroundIndex, { status: "ready", rows: [agentRow("working", "failed"), agentRow("done", "completed")] })
    assert.deepEqual(listReads(), ["sessionBackgroundWork chat-0"])
  } finally { session.workspace.dispose() }
})

test("a resident counts live watch lines until its own header shows them", async () => {
  const fake = residentConnection(2)
  const session = createWorkspace({ connection: fake.connection }).openView()
  const watch = { kind: "event" as const, processId: "process", description: "watch logs" }
  try {
    await settle()
    await session.select("chat-1")
    await settle()
    const hidden = session.workspace.memory("chat-0")?.watches
    const shown = session.workspace.memory("chat-1")?.watches
    const from = fake.reads.length
    fake.append("chat-0", {
      kind: "tool", id: "call", name: "bash", action: "shell_exec", status: "completed", timestamp: 0,
      presentation: { name: "Bash", detail: "watch logs" }, watchCommand: { processId: "process", lineCount: 10 },
    })
    createRoot(dispose => {
      try {
        const first = createMemo(() => hidden?.first())
        fake.append("chat-0", { kind: "system", id: "legacy", timestamp: 1, message: "older notice", watch })
        assert.equal(first(), undefined)
        fake.append("chat-0", { kind: "system", id: "lines", timestamp: 2, message: "a\nb", watch: { ...watch, toolUseId: "call", lineCount: 12 } })
        assert.deepEqual(first(), { toolUseId: "call", newLines: 2 })
        assert.equal(shown?.first(), undefined)
        void session.select("chat-0")
        assert.equal(session.workspace.memory("chat-0")?.watches, hidden)
        assert.deepEqual(blockIds(session), ["chat-0-1", "call", "legacy", "lines"])
        fake.append("chat-0", { kind: "system", id: "next", timestamp: 3, message: "c", watch: { ...watch, toolUseId: "call", lineCount: 13 } })
        shown?.seen("call", 13)
        assert.equal(first()?.newLines, 3)
        hidden?.seen("call", 12)
        assert.equal(first()?.newLines, 1)
        hidden?.seen("call", 13)
        assert.equal(first(), undefined)
      } finally { dispose() }
    })
    await settle()
    assert.equal(await session.openAround("chat-0", "lines"), "tool:call", "a linked search hit opens the command")
    assert.equal(await session.openAround("chat-0", "system:lines", "block"), "tool:call", "an exact hit also opens the command")
    assert.equal(session.workspace.memory("chat-0")?.watchHit?.message, "a\nb")
    assert.equal(await session.openAround("chat-0", "legacy"), "system:legacy", "an unlinked notice still has its own row")
    assert.equal(session.workspace.memory("chat-0")?.watchHit, undefined)
    assert.deepEqual(fake.readsSince(from), [])
  } finally { session.workspace.dispose() }
})

test("the page holds the root chat of each of its eight most recently shown sessions and releases only the one that leaves", async () => {
  const fake = residentConnection(10)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    for (let index = 1; index <= 8; index += 1) {
      await session.select(`chat-${index}`)
      await settle()
    }
    assert.deepEqual(fake.claims(), [
      ...Array.from({ length: 8 }, (_, index) => `session.activate chat-${index}`),
      "session.release chat-0",
      "session.activate chat-8",
    ])
    // A return must read its transcript again.
    const from = fake.reads.length
    await session.select("chat-0")
    await settle()
    assert.ok(fake.readsSince(from).includes("outputWindow chat-0"))
    assert.ok(fake.claims().includes("session.release chat-1"))
  } finally { session.workspace.dispose() }
})

test("after a lane break only the shown session reads and activates, and a dormant resident shown later paints its kept window, activates, and then reads", async () => {
  const fake = residentConnection(2)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    await session.select("chat-1")
    await settle()
    fake.breakLane()
    await settle()
    const from = fake.reads.length
    const claimsFrom = fake.claims().length
    const release = fake.holdWindow("chat-1")
    fake.openLane()
    await settle()
    assert.deepEqual(fake.readsSince(from).filter((read) => read.startsWith("outputWindow")), ["outputWindow chat-1"])
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-1"])
    release()
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-1"], "a dormant resident holds no runner")
    assert.deepEqual(fake.readsSince(from).filter((read) => read.startsWith("sessionDetailSnapshot")), ["sessionDetailSnapshot chat-1"], "a dormant resident reads no detail")

    fake.append("chat-0", text("chat-0-2"))
    void session.select("chat-0")
    assert.deepEqual(blockIds(session), ["chat-0-1"], "a dormant resident paints what it kept")
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-1", "session.activate chat-0"])
    await settle()
    assert.deepEqual(fake.readsSince(from).filter((read) => read.startsWith("outputWindow")), ["outputWindow chat-1", "outputWindow chat-0"])
    assert.deepEqual(blockIds(session), ["chat-0-1", "chat-0-2"])
    assert.ok(!fake.claims().includes("session.release chat-1"), "a resident hidden on an open lane keeps its runner")
  } finally { session.workspace.dispose() }
})

test("a message the runtime adopts while its session is hidden leaves the page's local entries", async () => {
  const fake = residentConnection(2)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    await session.send("also update docs")
    const [entry] = session.localSubmissions
    assert.ok(entry)
    await session.select("chat-1")
    await settle()
    fake.append("chat-0", { kind: "userMessage", id: "message", content: "also update docs", timestamp: 0, pending: false, injected: false, submissionIds: [entry.id] })
    await session.select("chat-0")
    assert.deepEqual(session.localSubmissions, [])
  } finally { session.workspace.dispose() }
})

test("a hidden resident whose chat is closed elsewhere keeps what it held and its hold on the lane, is not opened again on the next lane, and opens again when shown; one deleted elsewhere leaves and is released", async () => {
  const fake = residentConnection(3)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    for (const id of ["chat-0", "chat-1"]) session.workspace.drafts.edit(id, { text: `draft for ${id}` })
    await session.select("chat-1")
    await session.select("chat-2")
    await settle()
    // An executor recovery pauses every live chat, and a close elsewhere
    // looks the same in the catalog; neither may drop what the page kept.
    fake.paused("chat-0")
    fake.removedElsewhere("chat-1")
    await settle()
    assert.deepEqual(fake.claims().filter((claim) => claim.startsWith("session.release")), ["session.release chat-1"])
    assert.equal(session.workspace.drafts.read("chat-0").text, "draft for chat-0")
    assert.equal(session.workspace.drafts.holds("chat-1"), false)
    assert.equal(session.workspace.memory("chat-1"), undefined)
    fake.breakLane()
    const claimsFrom = fake.claims().length
    fake.openLane()
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-2"], "a chat closed elsewhere is not opened again behind the person")
    await session.select("chat-0")
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-2", "session.activate chat-0"])
    assert.equal(session.workspace.drafts.read("chat-0").text, "draft for chat-0")
  } finally { session.workspace.dispose() }
})

test("on an open lane, a hidden resident closed elsewhere stays closed until it is shown, and showing it opens it again", async () => {
  const fake = residentConnection(3)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    await session.select("chat-1")
    await session.select("chat-2")
    await settle()
    const claimsFrom = fake.claims().length
    fake.paused("chat-0")
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), [], "a hidden resident is not opened again behind the person")

    await session.select("chat-0")
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-0"])
    await session.select("chat-1")
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-0"], "a return to a live resident asks for nothing")
  } finally { session.workspace.dispose() }
})

test("a dormant subagent resident stays resident across a lane break, and a return paints what it kept and holds its root again", async () => {
  const fake = residentConnection(2)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    await session.select("child")
    await settle()
    assert.deepEqual(blockIds(session), ["child-1"])
    await session.select("chat-1")
    await settle()
    fake.breakLane()
    const claimsFrom = fake.claims().length
    fake.openLane()
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-1"])

    void session.select("child")
    assert.equal(session.transcript?.status, "ready")
    assert.deepEqual(blockIds(session), ["child-1"], "a dormant subagent paints what it kept")
    await settle()
    assert.deepEqual(fake.claims().slice(claimsFrom), ["session.activate chat-1", "session.activate chat-0"])
  } finally { session.workspace.dispose() }
})

test("opened bodies past the residents' budget leave the least recently shown hidden session first, and the shown one keeps its own", async () => {
  const fake = residentConnection(3)
  const session = createWorkspace({ connection: fake.connection }).openView()
  const opened = (blockId: string) => session.transcript?.view.bodies[blockId] !== undefined
  try {
    await settle()
    for (const id of ["chat-0", "chat-1", "chat-2"]) {
      await session.select(id)
      await settle()
      await session.transcript?.hydrateBody(`${id}-1`)
      assert.ok(opened(`${id}-1`))
    }
    await session.select("chat-1")
    assert.ok(opened("chat-1-1"))
    await session.select("chat-0")
    assert.equal(opened("chat-0-1"), false, "the oldest hidden session dropped its body")
  } finally { session.workspace.dispose() }
})

test("evidence publications share the body budget and evict the oldest hidden resident even with small bodies", async () => {
  const fake = residentConnection(3, 16)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    const held = []
    for (const id of ["chat-0", "chat-1", "chat-2"]) {
      await session.select(id)
      await settle()
      const transcript = session.transcript!
      await transcript.hydrateBody(`${id}-1`)
      const reader = transcript.mutationEvidence
      modelEvidenceBytes(reader, 6 * 1024 * 1024)
      const handle = reader.open(`${id}-1`, evidenceManifest)
      await handle.loadFiles()
      held.push({ transcript, handle })
    }
    assert.deepEqual(held[0]!.handle.files.files, [], "the oldest hidden evidence was released")
    assert.deepEqual(held[0]!.transcript.view.bodies, {}, "the same owner releases ordinary bodies")
    assert.equal(held[0]!.transcript.mutationEvidence.heldBytes, 0)
    for (const resident of held.slice(1)) {
      assert.deepEqual(resident.handle.files.files, evidenceFiles)
      assert.equal(Object.keys(resident.transcript.view.bodies).length, 1)
    }
    await session.select("chat-0")
    assert.equal(session.transcript, held[0]!.transcript, "body trimming does not evict the session")
  } finally { session.workspace.dispose() }
})

test("a shown session keeps oversized evidence while a hidden evidence publication is released", async () => {
  const fake = residentConnection(2, 16)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    const hidden = session.transcript!
    await session.select("chat-1")
    await settle()
    const shown = session.transcript!
    modelEvidenceBytes(shown.mutationEvidence, 20 * 1024 * 1024)
    const visibleFiles = shown.mutationEvidence.open("chat-1-1", evidenceManifest)
    await visibleFiles.loadFiles()
    assert.deepEqual(visibleFiles.files.files, evidenceFiles)
    const hiddenFiles = hidden.mutationEvidence.open("chat-0-1", evidenceManifest)
    await hiddenFiles.loadFiles()
    assert.deepEqual(hiddenFiles.files.files, [])
    assert.equal(hidden.mutationEvidence.heldBytes, 0)
    assert.deepEqual(visibleFiles.files.files, evidenceFiles)
    assert.equal(session.transcript, shown)
  } finally { session.workspace.dispose() }
})

test("an ordinary body publication accounts for hidden evidence in the shared budget", async () => {
  const fake = residentConnection(2, 1024)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    const hidden = session.transcript!
    modelEvidenceBytes(hidden.mutationEvidence, 16 * 1024 * 1024 - 512)
    const files = hidden.mutationEvidence.open("chat-0-1", evidenceManifest)
    await files.loadFiles()
    assert.deepEqual(files.files.files, evidenceFiles)
    await session.select("chat-1")
    await settle()
    const shown = session.transcript!
    await shown.hydrateBody("chat-1-1")
    assert.deepEqual(files.files.files, [])
    assert.equal(hidden.mutationEvidence.heldBytes, 0)
    assert.ok(shown.view.bodies["chat-1-1"])
  } finally { session.workspace.dispose() }
})

test("a client that pages both ways reads each chat it opens around the place kept for it, also after eviction", async () => {
  const fake = residentConnection(10)
  const anchors: string[] = []
  const query = recordedQuery((request) => {
    if (request.type !== "outputWindow") return
    const { anchor } = request.request.range
    anchors.push(`${request.sessionId} ${anchor.kind}${anchor.kind === "atIndex" ? ` ${anchor.blockIndex}` : ""}`)
  }, fake.connection.query)
  const places = new Map([["chat-1", 40]])
  const session = createWorkspace({ connection: { ...fake.connection, query }, initialBlockIndex: (id) => places.get(id) }).openView()
  try {
    await settle()
    await session.select("chat-1")
    await settle()
    assert.deepEqual(anchors, ["chat-0 tail", "chat-1 atIndex 40"])
    // The reader moves on in the chat, then eight others take its place.
    places.set("chat-1", 25)
    for (let other = 2; other < 10; other += 1) await session.select(`chat-${other}`)
    await settle()
    assert.equal(session.workspace.memory("chat-1"), undefined)
    anchors.length = 0
    await session.select("chat-1")
    await settle()
    assert.deepEqual(anchors, ["chat-1 atIndex 25"])
    await session.select("chat-9")
    await session.select("chat-1")
    await settle()
    assert.deepEqual(anchors, ["chat-1 atIndex 25"], "a resident chat shows what it kept")
  } finally { session.workspace.dispose() }
})
test("only the shown chat reads its history ahead, the chat shown next takes over, and what it held pages back with no read", async () => {
  const fake = residentConnection(2, BODY_BYTES, true)
  const session = createWorkspace({ connection: fake.connection }).openView()
  try {
    await settle()
    await session.select("chat-1")
    await session.select("chat-0")
    await settle()
    const ranges = (from: number) => fake.readsSince(from).filter((read) => read.startsWith("outputRange"))
    const from = fake.reads.length
    session.readAhead(true)
    await settle()
    assert.deepEqual(ranges(from), ["outputRange chat-0"], "the hidden resident reads nothing")
    await session.select("chat-1")
    await settle()
    assert.deepEqual(ranges(from), ["outputRange chat-0", "outputRange chat-1"], "the chat shown next reads ahead in its place")
    session.readAhead(false)
    await session.select("chat-0")
    await session.select("chat-1")
    await settle()
    assert.equal(session.transcript?.view.hasBefore, true)
    const paged = fake.reads.length
    assert.equal(await session.loadOlder(), true)
    assert.deepEqual(ranges(paged), [], "what it held stays, so paging back reads nothing")
  } finally { session.workspace.dispose() }
})
