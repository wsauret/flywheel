import assert from "node:assert/strict"
import { test } from "node:test"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { buildMemoryHostFixture } from "../../../../test-support/budget-render-test-loader.js"
import { afterAll } from "bun:test"
import { createTranscriptStore } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { outputCursor, type OutputDelta } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import type { HydratedOutputBlockBody } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { fakeConnection, SESSION, settle } from "../../../../../../tests/unit/protocol/client/chat/transcript/_transcript-store-fixtures.js"
import { textContent } from "../../../../test-support/render-ownership-host-fixture.js"
import { mutationEvidenceFixture } from "../../../../../../tests/fixtures/mutation-evidence-fixture.js"

const originalObserver = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver")
/** Every observed element is in view, unless a test holds the reports back and sends them itself. */
let heldReports: (() => void)[] | undefined
Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() {
    const report = () => this.callback([{ isIntersecting: true }])
    if (heldReports) heldReports.push(report)
    else report()
  }
  disconnect() {}
} })
afterAll(() => {
  if (originalObserver) Object.defineProperty(globalThis, "IntersectionObserver", originalObserver)
  else Reflect.deleteProperty(globalThis, "IntersectionObserver")
})

async function retained(diff: Parameters<typeof mutationEvidenceFixture>[0], options?: Parameters<typeof mutationEvidenceFixture>[1]) {
  const stored = await mutationEvidenceFixture(diff, options)
  // Collapsed rows render from the previews of the metadata page.
  await stored.reader.open(command.id, stored.evidence.manifest, { previews: true }).loadFiles()
  return stored
}

const fixture: typeof import("./tool-settlement-fixture.js") = await buildMemoryHostFixture(new URL("tool-settlement-fixture.tsx", import.meta.url))

const command: FrontendToolEntry = {
  kind: "tool",
  id: "bash-1",
  name: "bash",
  action: "shell_exec",
  presentation: { name: "Bash", detail: "reshape" },
  status: "completed",
  timestamp: 1,
  exitCode: 0,
  content: "command output line",
}
const mutation = { version: 1 as const, files: [{ path: "src/a.ts", change: "modified" as const, unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = 1\n+const a = 2\n" }], omissions: [] }

const shellMutation: FrontendToolEntry = { ...command, status: "pending", declaresMutation: true }

test("Write source survives streaming settlement while patch additions stay diffs", async () => {
  for (const fileChangeKind of ["create", "patch"] as const) {
    const file = { path: "src/new.ts", change: "added" as const, unifiedDiff: "@@ -0,0 +1 @@\n+const created = true\n" }
    const entry: FrontendToolEntry = {
      ...command, name: fileChangeKind === "create" ? "write" : "apply_patch", fileChangeKind, status: "streaming",
      proposedDiff: { files: [{
        id: "file-0", path: file.path, action: "add",
        hunks: [{ id: "hunk-0", newStart: 1, omittedBefore: 0, omittedAfter: 0, lines: [{ id: "line-0", kind: "add", text: "const created = true", partial: false }] }],
      }] },
    }
    const stored = await retained({ version: 1, files: [file], omissions: [] })
    const row = fixture.mountToolRow(entry, stored.reader)
    try {
      row.open()
      for (const settled of [false, true]) {
        if (settled) row.settle({ ...entry, status: "completed", mutationEvidence: stored.evidence })
        const rendered = row.files()[0]!
        if (fileChangeKind === "create") {
          assert.match(rendered.html, /hljs-keyword/)
          assert.doesNotMatch(rendered.html, /diff-marker|diff-add/)
        } else {
          assert.match(rendered.html, /diff-marker/)
          assert.doesNotMatch(rendered.html, /hljs-keyword/)
        }
      }
    } finally {
      row.dispose(); stored.reader.dispose()
    }
  }
})

// PI-INTERACTION-062
test("a proposed file keeps its nodes when its evidence lands, and its name keeps the focus", async () => {
  const entry: FrontendToolEntry = { ...command, name: "edit", action: "file_edit", fileChangeKind: "patch", status: "pending" }
  const proposed = (path: string) => ({ id: path, path, action: "update" as const, hunks: [{ id: "h", omittedBefore: 0, omittedAfter: 0, lines: [{ id: "l", kind: "add" as const, text: "const a = 2", partial: false }] }] })
  const proposedDiff = { files: [proposed("src/a.ts"), proposed("src/refused.ts")] }
  const stored = await mutationEvidenceFixture({ ...mutation, files: [{ ...mutation.files[0]!, path: "src/0-new.ts" }, ...mutation.files] })
  const gate = Promise.withResolvers<void>()
  stored.holdFiles(gate.promise)
  const row = fixture.mountToolRow({ ...entry, proposedDiff }, stored.reader)
  const named = (path: string) => {
    const name = row.withClass("diff-file-path").find(node => node.textContent === path)
    return { name, file: name?.parent?.parent, lines: name?.parent?.parent?.children.find(node => node.properties.class === "diff") }
  }
  try {
    row.open()
    const before = named("src/a.ts")
    assert.ok(before.name && before.file && before.lines)
    before.name.focus()
    row.publish({ ...entry, status: "completed", mutationEvidence: stored.evidence }, { blockId: `tool:${entry.id}`, proposedDiff }, undefined)
    assert.match(row.text(), /Proposed changes/)
    assert.deepEqual(Object.values(named("src/a.ts")).map((node, index) => node === Object.values(before)[index]), [true, true, true], "the proposal stays while the evidence is read")
    gate.resolve()
    await stored.settle()
    assert.doesNotMatch(row.text(), /Proposed changes|src\/refused\.ts/)
    assert.match(row.text(), /src\/a\.ts.*const a = 1.*const a = 2.*src\/0-new\.ts/s)
    assert.deepEqual(Object.values(named("src/a.ts")).map((node, index) => node === Object.values(before)[index]), [true, true, true], "the landed file is the proposed one")
    assert.equal(before.name.ownerDocument.activeElement, before.name)
  } finally { row.dispose(); stored.reader.dispose() }
})

// PI-INTERACTION-142
test("a file change states its added and removed lines once it is applied, and keeps them in place when it opens", async () => {
  const change = (path: string, added: number, removed: number) => ({ path, change: "modified" as const,
    unifiedDiff: `@@ -1,${removed} +1,${added} @@\n${"-old\n".repeat(removed)}${"+new\n".repeat(added)}` })
  const edit: FrontendToolEntry = { ...command, id: "edit-1", name: "edit", action: "file_edit", fileChangeKind: "patch", status: "pending",
    presentation: { name: "Edit", detail: "src/a.ts" }, content: undefined, exitCode: undefined }
  for (const [pending, files, shown, spoken] of [
    [edit, [change("src/a.ts", 9, 3)], "+9 -3", "9 lines added, 3 removed"],
    [shellMutation, [change("src/a.ts", 1, 1)], "+1 -1", "1 line added, 1 removed"],
    [edit, [change("src/a.ts", 1200, 0), change("src/b.ts", 34, 0)], "+1,234", "1234 lines added"],
    [edit, [change("src/a.ts", 0, 3)], "-3", "3 lines removed"],
  ] as const) {
    const stored = await retained({ version: 1, files: [...files], omissions: [] })
    const row = fixture.mountToolRow(pending, stored.reader)
    try {
      const counts = () => row.withClass("changed-lines")
      assert.equal(counts().length, 0, "a running change has no counts")
      row.settle({ ...pending, status: "error", errorMessage: "refused" })
      assert.equal(counts().length, 0, "a change that did not land has no counts")
      row.settle({ ...pending, status: "completed", mutationEvidence: stored.evidence })
      const [landed] = counts()
      assert.ok(landed)
      assert.deepEqual(landed.children.filter(child => child.tag === "span").map(child => textContent(child).trim()), [shown, spoken])
      row.open()
      assert.equal(counts()[0], landed)
      // The totals miss the lines of a diff that was not kept.
      row.settle({ ...pending, status: "completed", mutationEvidence: { ...stored.evidence, omissions: 1 } })
      assert.equal(counts().length, 0)
    } finally { row.dispose(); stored.reader.dispose() }
  }
})

test("added shell files use Write source and its palette while mixed rows keep Edit and modified diffs", async () => {
  const added = { path: "src/new.ts", change: "added" as const, unifiedDiff: "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+const created = true\n" }
  for (const mixed of [false, true]) {
    const stored = await retained({ ...mutation, files: mixed ? [added, ...mutation.files] : [added] })
    const row = fixture.mountToolRow(shellMutation, stored.reader)
    try {
      row.settle({ ...shellMutation, status: "completed", mutationEvidence: stored.evidence })
      row.open()
      assert.match(row.text(), mixed ? /^▾Editnew\.ts, a\.ts/ : /^▾Writenew\.ts/)
      const [write] = row.files()
      assert.deepEqual(write!.classList, { "write-syntax": true })
      assert.match(JSON.stringify(write!.style), /--fw-write-syntax-keyword/)
      assert.match(write!.html, /hljs-keyword/)
      assert.doesNotMatch(write!.html, /diff-marker|diff-add/)
      if (mixed) {
        const [, edit] = row.files()
        assert.deepEqual(edit!.classList, { "write-syntax": false })
        assert.match(edit!.html, /diff-marker|diff-add/)
        assert.doesNotMatch(edit!.html, /hljs-keyword/)
      }
    } finally {
      row.dispose(); stored.reader.dispose()
    }
  }
})

test("a removed directory is one collapsed row that discloses the files it held", async () => {
  const deleted = (name: string) => ({ path: `scratch/dl/${name}`, change: "removed" as const, unifiedDiff: `--- a/scratch/dl/${name}\n+++ /dev/null\n@@ -1 +0,0 @@\n-held ${name}\n` })
  const stored = await retained({ ...mutation, files: [deleted("a.txt"), deleted("b.txt"), ...mutation.files] },
    { removedDirectories: [{ path: "scratch/dl", files: 2, bytes: 2048 }] })
  const row = fixture.mountToolRow(shellMutation, stored.reader)
  try {
    row.settle({ ...shellMutation, status: "completed", mutationEvidence: stored.evidence })
    row.open()
    assert.match(row.text(), /^▾Editdl\/ \(2 files\), a\.ts/)
    assert.match(row.text(), /scratch\/dl\/ \(delete, 2 files, 2 KB\) ▸/)
    assert.doesNotMatch(row.text(), /held a\.txt/)
    assert.equal(row.files().length, 1)
    row.click("scratch/dl/ (delete, 2 files, 2 KB) ▸")
    await stored.settle()
    assert.match(row.text(), /scratch\/dl\/ \(delete, 2 files, 2 KB\) ▾/)
    assert.equal(row.files().length, 3)
    assert.match(row.text(), /held a\.txt.*held b\.txt.*const a = 2/s)
  } finally {
    row.dispose(); stored.reader.dispose()
  }
})

test("a call over its evidence budget shows its kept diffs, the listed names, and how many more files changed", async () => {
  const stored = await retained([
    { path: "src/kept.ts", patch: "@@ -1 +1 @@\n-const old = 1\n+const kept = 2\n" },
    { path: "src/named.ts", omission: "call_over_budget", bytes: 2_048 },
  ], { unlisted: 60_352 })
  const row = fixture.mountToolRow(shellMutation, stored.reader)
  try {
    row.settle({ ...shellMutation, status: "completed", mutationEvidence: stored.evidence })
    assert.doesNotMatch(row.text(), /not listed/)
    row.open()
    assert.match(row.text(), /^▾Editkept\.ts, named\.ts, and 60352 more files/)
    // The header names the file and its note only gives the reason, with no other line between them.
    assert.match(row.text(), /const kept = 2.*src\/named\.tsnot shown \(over the call's diff limit, 2 KB written\)60352 of 60354 changed files not listed \(limit 1000 per call\)$/s)
  } finally {
    row.dispose(); stored.reader.dispose()
  }
})

test("a command that declares mutations is a running edit without its command while it runs, then names its files when they land, without its output", async () => {
  const stored = await retained(mutation)
  const row = fixture.mountToolRow(shellMutation, stored.reader)
  try {
    assert.match(row.text(), /^Editbash command is running…$/)
    row.settle({ ...shellMutation, status: "completed", mutationEvidence: stored.evidence })
    row.open()
    assert.match(row.text(), /^▾Edita\.ts/)
    assert.match(row.text(), /const a = 2/)
    assert.doesNotMatch(row.text(), /reshape|command output line/)
  } finally {
    row.dispose(); stored.reader.dispose()
  }
})

test("a shell mutation that changed nothing settles as its plain command and opens its settled output", () => {
  const row = fixture.mountToolRow({ ...shellMutation, status: "completed", exitCode: 1 })
  try {
    assert.match(row.text(), /^▸Bashreshapeexit 1$/)
    assert.doesNotMatch(row.text(), /command output line/)
    row.open()
    assert.match(row.text(), /^▾Bashreshapeexit 1command output line$/)
  } finally {
    row.dispose()
  }
})

test("a command that never declares mutations stays a command with its output", () => {
  const row = fixture.mountToolRow(command)
  try {
    row.open()
    assert.match(row.text(), /^▾Bashreshapecommand output line/)
    const body = row.output()
    assert.ok(body)
    row.clickBody(body)
    const content = `${"line\n".repeat(20)}last line`
    row.settle({ ...command, content })
    assert.doesNotMatch(row.text(), /last line/)
    row.clickBody(body, true)
    assert.doesNotMatch(row.text(), /last line/)
    row.clickBody(body)
    assert.equal(row.output(), body)
    assert.equal(body.innerHTML, content)
    assert.match(row.text(), /Show less/)
    row.clickBody(body)
    assert.equal(row.output(), body)
    assert.doesNotMatch(row.text(), /last line/)
    row.click("Show all")
    assert.equal(body.innerHTML, content)
    assert.equal(row.hydrationRequests(), 0)
  } finally {
    row.dispose()
  }
})

const lines = (count: number, name: string) => Array.from({ length: count }, (_, index) => `${name} ${index}`).join("\n")

for (const change of ["settles", "is read again"] as const) test(`an opened output keeps its node, its Show all and its text when the command ${change} and its text is still read`, async () => {
  const { content: _content, ...bare } = command
  const live = lines(30, "live")
  const before: FrontendToolEntry = change === "settles" ? { ...bare, status: "pending" } : { ...bare, content: live }
  const after: FrontendToolEntry = { ...bare, contentOmittedLines: 30 }
  const answer = Promise.withResolvers<HydratedOutputBlockBody>()
  const window = { startBlockIndex: 0, totalBlocks: 1 }
  const fake = fakeConnection({ body: () => answer.promise, windows: [
    { ...window, blocks: [before], streamingToolText: change === "settles" ? { [command.id]: { content: live } } : {} },
    { ...window, blocks: [after] },
  ] })
  const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
  await settle()
  const row = fixture.mountToolRow(before, undefined, id => { void store.hydrateBody(id) })
  const publish = () => {
    const [block] = store.view.blocks
    if (block?.kind === "tool") row.publish(block, store.view.bodies[block.id], store.view.streamingToolText[block.id])
  }
  store.onChange(publish)
  publish()
  try {
    row.open()
    row.click("Show all")
    const output = row.output()
    assert.ok(output)
    assert.equal(output.innerHTML, live)
    if (change === "settles") {
      const delta: OutputDelta = { visibleMessageCount: 1, blocks: [{ kind: "upsert", index: 0, blockId: blockIdentity(after), block: after }], streamingToolTextOps: [{ kind: "remove", toolUseId: command.id }] }
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: { kind: "output.delta", delta } } })
    } else await store.refresh()
    assert.equal(row.output(), output, "the text on screen stays until its replacement is read")
    assert.equal(output.innerHTML, live)
    assert.match(row.text(), /Show less/)
    assert.equal(row.heading()?.properties["aria-busy"], true, "the earlier text is not shown as the result")
    assert.equal(row.hydrationRequests(), 1)
    const result = lines(40, "result")
    answer.resolve({ blockId: blockIdentity(after), content: result })
    await settle()
    assert.equal(row.output(), output)
    assert.equal(output.innerHTML, result)
    assert.equal(row.heading()?.properties["aria-busy"], undefined)
  } finally { row.dispose(); store.dispose() }
})

for (const failed of [false, true]) test(`Show all keeps the preview of a diff while its patch is read${failed ? ", and when the read fails" : ""}`, async () => {
  const patch = `@@ -0,0 +1,45 @@\n${Array.from({ length: 45 }, (_, index) => `+line ${index}`).join("\n")}\n`
  const stored = await mutationEvidenceFixture([{ path: "src/long.ts", patch, lines: 45 }], { windowBytes: 64 * 1024 })
  await stored.reader.open(command.id, stored.evidence.manifest, { previews: true }).loadFiles()
  const row = fixture.mountToolRow({ ...command, name: "edit", action: "file_edit", fileChangeKind: "patch", mutationEvidence: stored.evidence }, stored.reader)
  const shown = () => row.files()[0]!.html.match(/diff-add/g)?.length ?? 0
  const gate = Promise.withResolvers<void>()
  try {
    row.open()
    const preview = row.files()[0]!.html
    assert.equal(shown(), 20)
    stored.holdPatches(gate.promise)
    if (failed) stored.failPatches("error")
    row.click("Show all")
    assert.equal(row.files()[0]!.html, preview, "the rows on screen stay while the patch is read")
    gate.resolve()
    await stored.settle()
    assert.equal(shown(), failed ? 20 : 45)
    if (failed) assert.match(row.text(), /Could not read the changes: Read service disconnected Retry/)
    row.click("Show less")
    assert.equal(row.files()[0]!.html, preview)
  } finally { row.dispose(); stored.reader.dispose() }
})

test("an opened row keeps one box for each image of its result while the bytes arrive", () => {
  const shot: FrontendToolEntry = { ...command, id: "shot-1", name: "capture", action: "ui_meta", presentation: { name: "Capture", detail: "" }, imageCount: 2, imageText: "[image: shot.png]\n[image: image/png]", content: "640x480" }
  const row = fixture.mountToolRow(shot)
  try {
    assert.equal(row.imageBoxes().length, 0)
    assert.equal(row.hydrationRequests(), 0)
    row.open()
    assert.equal(row.hydrationRequests(), 1)
    const boxes = row.imageBoxes()
    assert.deepEqual(boxes.map(box => box.properties["aria-label"]), ["Loading image: Image #1", "Loading image: Image #2"])
    assert.equal(row.images().length, 0)
    row.setBody({ blockId: "tool:shot-1", content: shot.content!, images: [{ mediaType: "image/png", data: "first" }] })
    const filled = row.imageBoxes()
    assert.ok(filled.length === 2 && filled.every((box, index) => box === boxes[index]), "bytes must fill the box that holds their place")
    assert.deepEqual(filled.map(box => box.properties["aria-label"]), ["View Image #1", "Image unavailable: Image #2"])
    assert.deepEqual(row.images().map(image => image.properties.src), ["data:image/png;base64,first"])
    assert.deepEqual(row.images().map(image => image.properties.alt), ["[image: shot.png]"])
    assert.match(row.text(), /640x480/)
    assert.doesNotMatch(row.text(), /\[image: /)
  } finally {
    row.dispose()
  }
})

test("a generated picture's row opens by itself once the picture is made, and stays closed after the reader closes it", () => {
  const running: FrontendToolEntry = { ...command, id: "made-1", name: "generate_image", action: "file_write", status: "streaming", presentation: { name: "Generate image", detail: "art/hero.png" } }
  const row = fixture.mountToolRow(running)
  try {
    assert.equal(row.imageBoxes().length, 0)
    row.settle({ ...running, status: "completed", imageCount: 1, imageText: "[image: hero.png]" })
    assert.equal(row.imageBoxes().length, 1)
    assert.equal(row.hydrationRequests(), 1)
    row.close()
    assert.equal(row.imageBoxes().length, 0)
  } finally {
    row.dispose()
  }
})

// PI-INTERACTION-217, PI-INTERACTION-223: nobody asked for a picture that is off screen.
test("a row that opens by itself fetches its picture when its box nears the view, and a row that the reader opens fetches at once", () => {
  const made: FrontendToolEntry = { ...command, id: "made-2", name: "generate_image", action: "file_write", presentation: { name: "Generate image", detail: "art/hero.png" }, imageCount: 1 }
  heldReports = []
  try {
    const row = fixture.mountToolRow(made)
    try {
      const [box] = row.imageBoxes()
      assert.ok(box)
      assert.equal(row.hydrationRequests(), 0)
      for (const report of heldReports) report()
      assert.equal(row.hydrationRequests(), 1)
      assert.equal(row.imageBoxes()[0], box, "the fetch must keep the box")
    } finally { row.dispose() }
    const reopened = fixture.mountToolRow({ ...made, id: "made-3" })
    try {
      assert.equal(reopened.hydrationRequests(), 0)
      reopened.close()
      reopened.open()
      assert.equal(reopened.hydrationRequests(), 1)
    } finally { reopened.dispose() }
  } finally { heldReports = undefined }
})
