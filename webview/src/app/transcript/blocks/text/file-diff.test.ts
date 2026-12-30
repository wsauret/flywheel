import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { fileDiffFiles, type FileChangeBody } from "../../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { createBlockDisclosure } from "../block-disclosure.js"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { createMutationEvidenceReader } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import type { MutationFilesView } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { fakeRuntimeConnection } from "../../../../test-support/runtime-connection-fixture.js"
import { buildMemoryHostFixture } from "../../../../test-support/budget-render-test-loader.js"
import { collapsedPreview, mutationEvidenceFixture } from "../../../../../../tests/fixtures/mutation-evidence-fixture.js"
import { mountFileDiff } from "../../render-ownership-loader-fixture.js"

const { mountToolRow }: typeof import("../tools/tool-settlement-fixture.js") = await buildMemoryHostFixture(new URL("../tools/tool-settlement-fixture.tsx", import.meta.url))

const actualFixture = await mutationEvidenceFixture({
    version: 1,
    files: [{ path: "src/a.ts", change: "modified", unifiedDiff: "@@ -1,2 +1,2 @@\n-old\n+new\n same", omittedLines: 2 }],
    omissions: [],
})
const actual: FileChangeBody = { kind: "actual", mutationEvidence: actualFixture.evidence }
const actualHandle = actualFixture.reader.open("actual", actualFixture.evidence.manifest, { previews: true })
await actualHandle.loadFiles()
const actualPatch = actualHandle.patch(actualHandle.files.files[0]!)!
await actualPatch.continue()
const actualView = { files: actualHandle.files, patch: actualPatch.view }
actualFixture.reader.dispose()

const proposed: FileChangeBody = {
  kind: "proposed",
  proposedDiff: {
    files: [{
      id: "file-1",
      path: "src/a.ts",
      action: "update",
      hunks: [{ id: "hunk-1", oldStart: 1, newStart: 1, omittedBefore: 0, omittedAfter: 0, lines: [
        { id: "line-1", kind: "remove", text: "old", partial: false },
        { id: "line-2", kind: "add", text: "new", partial: true },
      ] }],
    }],
  },
}

describe("shared file diff model", () => {
  test("patches escaped edit rows in place through partial-line completion and append", () => {
    const proposal = (text: string, partial: boolean, append = false): FileChangeBody => ({
      kind: "proposed", proposedDiff: { files: [{
        id: "file-1", path: "src/a.ts", action: "update", hunks: [{
          id: "hunk-1", oldStart: 1, newStart: 1, omittedBefore: 0, omittedAfter: 0,
          lines: [
            { id: "old", kind: "remove", text: "const old = <b>", partial: false },
            { id: "new", kind: "add", text, partial },
            ...(append ? [{ id: "append", kind: "add" as const, text: "next line", partial: false }] : []),
          ],
        }],
      }] },
    })
    const mounted = mountFileDiff(proposal("const node = <b>", true))
    try {
      assert.match(mounted.text(), /<span>const old = &lt;b&gt;<\/span>.*<span class="diff-partial">const node = &lt;b&gt;<\/span>/)
      const body = mounted.body()
      assert.ok(body)
      // The memory host keeps parsed markup opaque. Native line and selection
      // continuity are checked in Chromium, where the browser parses it.
      const markup = body.childNodes[0]
      assert.ok(markup, "the diff must render parsed markup")
      for (const next of [proposal("const node = <b>new", true), proposal("const node = <b>new", false), proposal("const node = <b>new", false, true)]) {
        mounted.publish(next)
        assert.equal(mounted.body(), body)
        assert.equal(body.childNodes[0], markup, "growth must patch the resident markup")
        assert.match(mounted.text(), /const old = &lt;b&gt;/)
        assert.match(mounted.text(), /const node = &lt;b&gt;new/)
      }
      assert.match(mounted.text(), /<span>const node = &lt;b&gt;new<\/span>/)
      assert.doesNotMatch(mounted.text(), /diff-partial|hljs/)
      assert.match(mounted.text(), /next line/)
    } finally { mounted.dispose() }
  })
  test("bounds every proposal at its first twenty rows until expanded", () => {
    const body: FileChangeBody = { kind: "proposed", proposedDiff: { files: ["a", "b"].map((id) => ({
      id, path: `${id}.ts`, action: "add",
      hunks: [{ id: "h", omittedBefore: 3, omittedAfter: 2,
        lines: Array.from({ length: 25 }, (_, index) => ({ id: String(index), kind: "add", text: `line ${index}`, partial: index === 24 })),
      }],
    })) } }
    for (const file of fileDiffFiles(body)) {
      assert.equal(file.rows.length, 20)
      assert.equal(file.rows[0]?.id, "0")
      assert.equal(file.rows.at(-1)?.id, "19")
      assert.equal(file.omittedLines, 10)
    }
    for (const file of fileDiffFiles(body, true)) {
      assert.equal(file.rows.length, 25)
      assert.equal(file.rows.at(-1)?.id, "24")
      assert.equal(file.rows.at(-1)?.partial, true)
      assert.equal(file.omittedLines, 5)
    }
  })
  test("renders canonical and proposed changes through the same file and row shape", () => {
    const { evidence, evidenceStatus, ...actualFile } = fileDiffFiles(actual, false, "none", actualView)[0]!
    assert.equal(evidence?.patch.kind, "retained")
    assert.equal(evidenceStatus, "ready")
    assert.deepEqual([actualFile], [{
      id: "src/a.ts",
      path: "src/a.ts",
      action: "update",
      presentation: "edit",
      rows: [
        { id: "src/a.ts:0", kind: "remove", text: "old", oldLine: 1, partial: false },
        { id: "src/a.ts:1", kind: "add", text: "new", newLine: 1, partial: false },
        { id: "src/a.ts:2", kind: "context", text: "same", oldLine: 2, newLine: 2, partial: false },
      ],
      omittedLines: 2,
      sourceOmittedLines: 2,
      renderedLines: 3,
      expanded: false,
    }])
    assert.deepEqual(fileDiffFiles(proposed), [{
      id: "file-1",
      path: "src/a.ts",
      action: "update",
      presentation: "edit",
      rows: [
        { id: "line-1", kind: "remove", text: "old", oldLine: 1, partial: false },
        { id: "line-2", kind: "add", text: "new", newLine: 1, partial: true },
      ],
      omittedLines: 0,
      sourceOmittedLines: 0,
      renderedLines: 2,
      expanded: false,
    }])
  })

  test("keeps unnamed proposed files selectable without inventing a path", () => {
    const unnamed: FileChangeBody = { kind: "proposed", proposedDiff: { files: [{ id: "new", action: "add", hunks: [], }], unavailable: "malformed" } }
    assert.deepEqual(fileDiffFiles(unnamed), [{ id: "new", action: "add", presentation: "edit", rows: [], omittedLines: 0, sourceOmittedLines: 0, renderedLines: 0, expanded: false }])
  })

  test("keeps file actions and rename destinations visible", () => {
    const moved: FileChangeBody = {
      kind: "proposed",
      proposedDiff: { files: [{ id: "move", path: "src/old.ts", action: "delete", movePath: "src/new.ts", hunks: [] }] },
    }
    const mounted = mountFileDiff(moved)
    try { assert.match(mounted.text(), /src\/old\.tstosrc\/new\.ts/) } finally { mounted.dispose() }
    assert.deepEqual(fileDiffFiles(moved)[0], {
      id: "move",
      path: "src/old.ts",
      action: "delete",
      presentation: "edit",
      movePath: "src/new.ts",
      rows: [],
      omittedLines: 0,
      sourceOmittedLines: 0,
      renderedLines: 0,
      expanded: false,
    })
  })

  test("highlights known path languages while escaping partial markup immediately", () => {
    const write: FrontendToolEntry = {
      kind: "tool", id: "write-live", name: "write", action: "file_write", presentation: { name: "Write", detail: "src/live.ts" },
      timestamp: 0, status: "streaming", fileChangeKind: "create",
      proposedDiff: { files: [{ id: "live", path: "src/live.ts", action: "add", hunks: [{ id: "h", oldStart: 0, newStart: 1, omittedBefore: 0, omittedAfter: 0, lines: [
        { id: "line", kind: "add", text: "const node = <tag>", partial: true },
      ] }] }] },
    }
    const row = mountToolRow(write)
    try {
      row.open()
      const html = row.text()
      assert.match(html, /hljs-keyword/)
      assert.match(html, /&lt;tag&gt;/)
      assert.doesNotMatch(html, /<tag>/)
    } finally { row.dispose() }
  })
  test("renders the rows of a file as one static markup string", () => {
    const hunk = (id: string, start: number, lines: readonly { id: string; kind: "add" | "remove" | "context"; text: string }[]) =>
      ({ id, oldStart: start, newStart: start, omittedBefore: 0, omittedAfter: 0, lines: lines.map(line => ({ ...line, partial: false })) })
    const first = hunk("hunk-1", 1, [
      { id: "line-1", kind: "remove", text: "old" },
      { id: "line-2", kind: "add", text: "new" },
      { id: "line-3", kind: "context", text: "same" },
    ])
    const body = (hunks: readonly ReturnType<typeof hunk>[]): FileChangeBody => ({ kind: "proposed", proposedDiff: { files: [{ id: "file-1", path: "src/a.ts", action: "update", hunks: [...hunks] }] } })
    const mounted = mountFileDiff(body([first]))
    try {
      assert.ok(mounted.text().endsWith([
        "<div class=\"diff-line diff-del\"><span class=\"diff-line-number\">1</span><span class=\"diff-line-number\"></span><span class=\"diff-marker\">-</span><span>old</span></div>",
        "<div class=\"diff-line diff-add\"><span class=\"diff-line-number\"></span><span class=\"diff-line-number\">1</span><span class=\"diff-marker\">+</span><span>new</span></div>",
        "<div class=\"diff-line diff-context\"><span class=\"diff-line-number\">2</span><span class=\"diff-line-number\">2</span><span class=\"diff-marker\"> </span><span>same</span></div>",
      ].join("")))
      mounted.publish(body([first, hunk("hunk-2", 12, [
        { id: "later-remove", kind: "remove", text: "later" },
        { id: "later-add", kind: "add", text: "replacement" },
      ])]))
      const separated = mounted.text()
      assert.doesNotMatch(separated, /update/)
      mounted.publish({ kind: "proposed", proposedDiff: { files: [
        { id: "old", path: "old.ts", action: "delete", hunks: [hunk("old", 1, [{ id: "old", kind: "remove", text: "gone" }])] },
        { id: "new", path: "new.ts", action: "add", hunks: [hunk("new", 1, [{ id: "new", kind: "add", text: "created" }])] },
      ] } })
      assert.match(mounted.text(), /old\.ts\(deleted\).*new\.ts\(new\)/)
      assert.equal(mounted.text().match(/diff-line-number/g)?.length, 2)
      assert.equal((separated.match(/class="diff-gap"/g) ?? []).length, 1)
      assert.match(separated, /9 unchanged lines/)
    } finally { mounted.dispose() }
  })
  test("keeps disclosure attached through path arrival, canonical omissions, and reordering", () => {
    const disclosure = createBlockDisclosure()
    const first = { id: "file-0", path: "" }
    const second = { id: "file-1", path: "b.ts" }
    disclosure.setFileExpanded("s", "t", first, true)
    assert.equal(disclosure.fileExpanded("s", "t", { ...first, path: "a.ts" }), true)
    assert.equal(disclosure.fileExpanded("s", "t", second), false)
    assert.equal(disclosure.fileExpanded("s", "t", { id: "b.ts", path: "b.ts" }), false)
    assert.equal(disclosure.fileExpanded("s", "t", { id: "a.ts", path: "a.ts" }), true)
    disclosure.setFileExpanded("s", "t", { id: "a.ts", path: "a.ts" }, false)
    assert.equal(disclosure.fileExpanded("s", "t", first), false)
    assert.equal(disclosure.fileExpanded("other", "t", first), false)
  })
  test("preserves unnamed single-file expansion when completion first supplies the path", () => {
    const disclosure = createBlockDisclosure()
    disclosure.setFileExpanded("s", "t", { id: "file-0", path: "" }, true, true)
    assert.equal(disclosure.fileExpanded("s", "t", { id: "new.ts", path: "new.ts" }, true), true)
  })
})

test("the end of a file list keeps its node and says that it loads while each further page of names loads", async () => {
  // What the browser watches now, with the report that each watched node is in view.
  const watched = new Map<{ tag?: string }, () => void>()
  const original = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver")
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
    private observed?: { tag?: string }
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(element: { tag?: string }) {
      this.observed = element
      watched.set(element, () => this.callback([{ isIntersecting: true }]))
    }
    disconnect() { if (this.observed) watched.delete(this.observed) }
  } })
  const flush = async () => { await new Promise<void>(resolve => { setImmediate(resolve) }) }
  // Files past the call's diff limit are listed by name only, two names to a page here.
  const fixture = await mutationEvidenceFixture(Array.from({ length: 5 }, (_, index) => ({ path: `name-${index}.ts`, omission: "call_over_budget" as const })), { pageFiles: 2 })
  const pages = () => fixture.calls.flatMap(call => call.type === "mutationFiles" ? [call.offset] : [])
  const row = mountToolRow({
    kind: "tool", id: "edit", name: "apply_patch", action: "file_edit", fileChangeKind: "patch", declaresMutation: true,
    presentation: { name: "Edit", detail: "" }, timestamp: 0, status: "completed", mutationEvidence: fixture.evidence,
  }, fixture.reader)
  /** Brings a node into view, which reports only while the browser watches it. */
  const show = (element: { tag?: string } | undefined) => { if (element) watched.get(element)?.() }
  const same = (nodes: readonly object[], expected: readonly object[], message: string) => {
    assert.equal(nodes.length, expected.length, message)
    for (const [index, node] of expected.entries()) assert.equal(nodes[index], node, message)
  }
  try {
    row.open()
    await flush()
    const [end] = row.withClass("omitted")
    assert.ok(end)
    show(row.withClass("file-diff").at(-1))
    await fixture.settle()
    await flush()
    assert.deepEqual(pages(), [0])
    assert.equal(row.withClass("diff-file").length, 2)
    same(row.withClass("omitted"), [end], "the first page must not replace the end of the list")
    for (const page of [2, 4]) {
      const held = Promise.withResolvers<void>()
      fixture.holdFiles(held.promise)
      const listed = row.withClass("diff-file")
      assert.equal(listed.length, page)
      // The end comes into view, so the next page is asked for.
      show(end.parent)
      await flush()
      assert.deepEqual(pages().at(-1), page)
      same(row.withClass("omitted"), [end], "a page that loads must not replace the end of the list")
      assert.match(row.text(), /Reading…/)
      same(row.withClass("diff-file"), listed, "a page that loads must not replace a listed file")
      fixture.holdFiles(undefined)
      held.resolve()
      await fixture.settle()
      await flush()
      same(row.withClass("diff-file").slice(0, page), listed, "a loaded page must not replace a listed file")
      assert.match(row.text(), new RegExp(`name-${page}\\.ts`))
      // While names remain, the end stays; with the last page, nothing is left to load.
      same(row.withClass("omitted"), page === 4 ? [] : [end], "the end of the list stays for as long as names remain")
    }
    assert.equal(row.withClass("diff-file").length, 5)
    assert.deepEqual(pages(), [0, 2, 4])
  } finally {
    row.dispose()
    fixture.reader.dispose()
    if (original) Object.defineProperty(globalThis, "IntersectionObserver", original)
    else Reflect.deleteProperty(globalThis, "IntersectionObserver")
  }
})

test("disclosed web edits page metadata with collapsed previews and read bytes only for expanded files, preserving disclosure", async () => {
  const observers = new Set<{ tag?: string; show: () => void }>()
  const original = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver")
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
    private observed?: { tag?: string; show: () => void }
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(element: { tag?: string }) {
      this.observed = { tag: element.tag, show: () => this.callback([{ isIntersecting: true }]) }
      observers.add(this.observed)
    }
    disconnect() { if (this.observed) observers.delete(this.observed) }
  } })
  const flush = async () => { await new Promise<void>(resolve => { setImmediate(resolve) }) }
  const longPatch = `@@ -1 +1,21 @@\n-${"x".repeat(2400)}é${"y".repeat(6000)}\n${"+new\n".repeat(20)}+last line\n`
  const writePatch = "@@ -0,0 +1 @@\n+const answer = '<tag>'\n"
  const patchBytes = [longPatch, writePatch].map(text => new TextEncoder().encode(text))
  const references = patchBytes.map((bytes, index) => ({
    version: 1 as const, root: String(index + 1).repeat(64), bytes: bytes.length,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  }))
  const entries: Extract<MutationFilesView["files"][number], { kind: "applied" }>[] = references.map((reference, index) => ({ kind: "applied", file: {
    version: 1, mutationId: `mutation-${index}`, path: `/project/${index}.ts`, displayPath: `src/${index}.ts`,
    change: index === 0 ? "modified" : "added", before: null, after: null,
    retainedLines: index === 0 ? 22 : 1, renderedLines: index === 0 ? 22 : 1,
    omittedLines: 0, addedLines: index === 0 ? 21 : 1, removedLines: index === 0 ? 1 : 0,
    patch: { kind: "retained", reference }, conflictMarkers: false,
  } }))
  const omitted: MutationFilesView["files"][number] = { kind: "applied", file: {
    ...entries[0]!.file, mutationId: "sensitive", path: "/project/private.ts", displayPath: "private.ts",
    retainedLines: 0, renderedLines: 0, patch: { kind: "omitted", reason: "sensitive" },
  } }
  // The runtime serves each retained file's collapsed preview in the metadata page.
  const allEntries = [...entries.map((entry, index) => ({ ...entry, preview: collapsedPreview([longPatch, writePatch][index]!) })), omitted]
  const evidence: NonNullable<FrontendToolEntry["mutationEvidence"]> = {
    version: 2, manifest: { version: 1, root: "a".repeat(64), bytes: 2048, entries: 3 },
    applied: 3, retainedFiles: 2, omissions: 1, notApplied: 0, added: 1, modified: 2, removed: 0,
    addedLines: 22, removedLines: 1, conflictMarkers: 0, samples: [{ kind: "applied", path: "src/0.ts" }],
  }
  const requests: { type: string; offset: number }[] = []
  let unavailable = false
  let readError = false
  const connection = fakeRuntimeConnection({ queries: {
    mutationFiles: async query => {
      requests.push({ type: query.type, offset: query.offset })
      assert.equal(query.previews, true)
      if (readError) throw new Error("Read service disconnected")
      if (unavailable) return { kind: "unavailable", sessionId: "session-1", manifest: evidence.manifest, requestedOffset: query.offset, reason: "missing" }
      return { kind: "available", sessionId: "session-1", manifest: evidence.manifest,
        requestedOffset: query.offset, offset: query.offset, totalFiles: 3, totalBytes: 2048,
        files: allEntries.slice(query.offset, query.offset + 2), nextOffset: query.offset === 0 ? 2 : null }
    },
    mutationPatchWindow: async query => {
      requests.push({ type: query.type, offset: query.offset })
      const index = references.findIndex(reference => reference.root === query.reference.root)
      const bytes = patchBytes[index]!
      const end = Math.min(bytes.length, query.offset === 0 && index === 0 ? bytes.indexOf(0xc3) + 1 : query.offset + 3000)
      return { kind: "available", sessionId: "session-1", reference: query.reference, requestedOffset: query.offset,
        offset: query.offset, totalBytes: bytes.length, servedBytes: end - query.offset,
        base64: Buffer.from(bytes.subarray(query.offset, end)).toString("base64"), nextOffset: end === bytes.length ? null : end }
    },
  } })
  const reader = createMutationEvidenceReader({ connection, sessionId: "session-1" })
  // Counts the row's metadata reads, so a publication for another owner can be shown to re-run nothing here.
  let rowMetadataReads = 0
  const open = reader.open
  reader.open = (owner, manifest, openOptions) => {
    const handle = open(owner, manifest, openOptions)
    return owner !== "edit" ? handle : {
      get files() { rowMetadataReads += 1; return handle.files },
      loadFiles: () => handle.loadFiles(),
      patch: entry => handle.patch(entry),
    }
  }
  const patchSettled = async (index: number) => {
    const patch = reader.open("edit", evidence.manifest).patch(entries[index]!)!
    if (patch.view.status !== "loading") return
    await new Promise<void>(resolve => {
      const stop = reader.onChange(() => {
        if (patch.view.status !== "loading") { stop(); resolve() }
      })
    })
  }
  const initial: FrontendToolEntry = {
    kind: "tool", id: "edit", name: "apply_patch", action: "file_edit", fileChangeKind: "patch", declaresMutation: true,
    presentation: { name: "Edit", detail: "" }, timestamp: 0, status: "completed", mutationEvidence: evidence,
    content: "hidden command output", contentOmittedLines: 999,
  }
  const row = mountToolRow(initial, reader)
  try {
    await flush()
    assert.equal(requests.length, 0)
    assert.equal(observers.size, 0)
    row.open()
    await flush()
    assert.doesNotMatch(row.text(), /Proposed changes/)
    assert.match(row.text(), /Reading…/)
    assert.equal(requests.length, 0)
    ;[...observers][0]!.show()
    await flush()
    assert.deepEqual(requests, [{ type: "mutationFiles", offset: 0 }])
    assert.doesNotMatch(row.text(), /Load more files|Load more diff/)
    const sections = [...observers].filter(observer => observer.tag === "section")
    assert.equal(sections.length, 2)
    sections[0]!.show()
    await flush()
    // A collapsed file renders its preview, so a visible file reads no bytes.
    assert.equal(requests.filter(request => request.type === "mutationPatchWindow").length, 0)
    assert.doesNotMatch(row.text(), /proposed only|Proposed changes|hidden command output|�/)
    assert.match(row.files()[0]!.html, /é/)
    assert.doesNotMatch(row.files()[0]!.html, /diff-partial/)
    assert.match(row.files()[0]!.html, /diff-marker/)
    assert.doesNotMatch(row.files()[0]!.html, /hljs-keyword/)
    assert.equal(reader.open("edit", evidence.manifest).patch(entries[0]!)!.view.complete, false)
    sections[1]!.show()
    await flush()
    assert.match(row.files()[1]!.html, /hljs-keyword/)
    assert.match(row.files()[1]!.html, /&lt;tag&gt;/)
    assert.match(JSON.stringify(row.files()[1]!.style), /--fw-write-syntax-keyword/)
    assert.doesNotMatch(row.files()[1]!.html, /diff-marker/)
    assert.equal(row.text().match(/Show all/g)?.length, 1)
    assert.doesNotMatch(row.text(), /more diff lines/)
    assert.match(row.text(), /src\/1\.ts\(new\)/)
    const rowReads = rowMetadataReads
    assert.ok(rowReads > 0)
    open("neighbour", evidence.manifest).patch(entries[0]!)
    reader.release("neighbour")
    await flush()
    assert.equal(rowMetadataReads, rowReads)
    open("edit", evidence.manifest).patch({ ...entries[1]!, file: { ...entries[1]!.file, mutationId: "probe" } })
    await flush()
    assert.ok(rowMetadataReads > rowReads)
    row.click("src/0.ts")
    assert.deepEqual(row.openedPaths, ["/project/0.ts"])
    assert.equal(row.hydrationRequests(), 0)
    const before = requests.length
    row.settle({ ...initial, mutationEvidence: { ...evidence, manifest: { ...evidence.manifest } } })
    await flush()
    assert.equal(requests.length, before)
    assert.equal(requests.filter(request => request.type === "mutationPatchWindow").length, 0)
    const [first, second] = row.files()
    assert.ok(first?.body && second?.body)
    assert.doesNotMatch(first.html, /last line/)
    row.clickBody(first.body, true)
    assert.equal(requests.length, before)
    row.clickBody(first.body)
    await flush()
    await patchSettled(0)
    assert.match(row.text(), /Show less/)
    assert.equal(requests.filter(request => request.type === "mutationPatchWindow").length, 1)
    assert.doesNotMatch(row.files()[0]!.html, /�/)
    const continued = requests.length
    const ends = row.withClass("omitted")
    const sameEnds = () => { const now = row.withClass("omitted"); return now.length === ends.length && now.every((node, index) => node === ends[index]) }
    ;[...observers].filter(observer => observer.tag === "div").at(-1)!.show()
    assert.ok(sameEnds(), "a part that loads must not replace the end of the diff")
    await flush()
    await patchSettled(0)
    assert.ok(requests.length > continued)
    assert.ok(sameEnds(), "a loaded part must not replace the end of a diff that goes on")
    while (!reader.open("edit", evidence.manifest).patch(entries[0]!)!.view.complete) {
      ;[...observers].filter(observer => observer.tag === "div").at(-1)!.show()
      await flush()
      await patchSettled(0)
    }
    assert.equal(reader.open("edit", evidence.manifest).patch(entries[0]!)!.view.text, longPatch)
    assert.match(row.files()[0]!.html, /last line/)
    assert.match(row.files()[0]!.html, /é/)
    assert.equal(row.files()[0]!.body, first.body)
    row.clickBody(first.body)
    assert.equal(row.files()[0]!.body, first.body)
    assert.equal(row.files()[0]!.html, first.html)
    assert.equal(row.files()[1]!.body, second.body)
    assert.doesNotMatch(row.text(), /Show less/)
    row.click("Show all")
    assert.match(row.text(), /Show less/)
    assert.equal(reader.open("edit", evidence.manifest).patch(entries[1]!)!.view.text, "")
    assert.equal(requests.filter(request => request.type === "mutationFiles").length, 1)
    ;[...observers].filter(observer => observer.tag === "div").at(-1)!.show()
    await flush()
    assert.match(row.text(), /private\.tsnot shown \(sensitive\)/)
    assert.equal(row.files().length, 3)
    assert.deepEqual(requests.filter(request => request.type === "mutationFiles").map(request => request.offset), [0, 2])
    row.close()
    await flush()
    assert.equal(reader.heldBytes, 0)
    assert.equal(observers.size, 0)
    row.open()
    await flush()
    assert.doesNotMatch(row.text(), /Proposed changes/)
    ;[...observers][0]!.show()
    await flush()
    assert.equal(requests.filter(request => request.type === "mutationFiles").length, 3)
    row.close()
    readError = true
    row.open()
    await flush()
    ;[...observers][0]!.show()
    await flush()
    assert.match(row.text(), /Could not read the changes: Read service disconnected Retry/)
    assert.doesNotMatch(row.text(), /Change evidence is unavailable/)
    const failedReads = requests.length
    await flush()
    assert.equal(requests.length, failedReads)
    readError = false
    row.click("Retry")
    await flush()
    assert.doesNotMatch(row.text(), /Could not read the changes/)
    assert.equal(requests.length, failedReads + 1)
    row.close()
    unavailable = true
    row.open()
    await flush()
    ;[...observers][0]!.show()
    await flush()
    assert.match(row.text(), /Change evidence is unavailable/)
    assert.doesNotMatch(row.text(), /Proposed changes|proposed only|hidden command output/)
  } finally {
    row.dispose()
    reader.dispose()
    if (original) Object.defineProperty(globalThis, "IntersectionObserver", original)
    else Reflect.deleteProperty(globalThis, "IntersectionObserver")
  }
})
