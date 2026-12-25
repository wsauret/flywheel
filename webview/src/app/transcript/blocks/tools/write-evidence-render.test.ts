import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { MutationEvidenceReader, MutationFilesView, MutationPatchView } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { mutationEvidenceFixture } from "../../../../../../tests/fixtures/mutation-evidence-fixture.js"
import { rendered } from "../blocks-render-loader-fixture.js"
import { mountToolGroup } from "../../render-ownership-loader-fixture.js"

const { renderBlock, tool } = rendered
const proposedDiff = {
  files: [{
    id: "file-1",
    path: "src/example.ts",
    action: "add" as const,
    hunks: [{
      id: "hunk-1",
      omittedBefore: 0,
      omittedAfter: 0,
      lines: [{ id: "line-1", kind: "add" as const, text: "const answer = 42", partial: true }],
    }],
  }],
}

function assertWritePalette(html: string): void {
  assert.match(html, /class="tool-body write-syntax"/)
  assert.match(html, /class="file-diff"/)
  assert.match(html, /--fw-write-syntax-text:/)
  assert.match(html, /--fw-write-syntax-keyword:/)
}

describe("Write syntax component scope", () => {
  test("scopes proposed and streaming Write output", () => {
    assertWritePalette(renderBlock(tool({ proposedDiff })))
    assertWritePalette(renderBlock(tool(), { streaming: { proposedDiff } }))
  })

  test("scopes settled and hydrated Write bodies", async () => {
    const fixture = await mutationEvidenceFixture({
      version: 1,
      files: [{ path: "src/example.ts", change: "added", unifiedDiff: "@@ -0,0 +1 @@\n+const answer = 42" }],
      omissions: [],
    })
    try {
      await fixture.reader.open("write-1", fixture.evidence.manifest, { previews: true }).loadFiles()
      const settled = tool({ status: "completed", mutationEvidence: fixture.evidence })
      assertWritePalette(renderBlock(settled, { mutationEvidence: fixture.reader }))
      assertWritePalette(renderBlock(tool({ status: "completed" }), {
        body: { blockId: "tool:write-1", mutationEvidence: fixture.evidence },
        mutationEvidence: fixture.reader,
      }))
    } finally { fixture.reader.dispose() }
  })

  test("does not scope edits, patches, other tools, or chat fenced code", () => {
    const writeContent = { content: "const answer = 42", filetype: "ts" }
    assert.doesNotMatch(renderBlock(tool({ name: "edit", fileChangeKind: "replace" }), { streaming: writeContent }), /write-syntax/)
    assert.doesNotMatch(renderBlock(tool({ name: "apply_patch", fileChangeKind: "patch" }), { streaming: writeContent }), /write-syntax/)
    assert.doesNotMatch(renderBlock(tool({ name: "bash", fileChangeKind: undefined }), { streaming: writeContent }), /write-syntax/)
    assert.doesNotMatch(renderBlock({
      kind: "text",
      id: "text-1",
      content: "```ts\nconst answer = 42\n```",
      timestamp: 0,
    }), /write-syntax/)
  })

  test("keeps unknown-language Write text visible under the baseline palette", () => {
    const html = renderBlock(tool(), { streaming: { content: "alpha < beta", filetype: "unknown-write-language" } })
    assert.match(html, /class="tool-body write-syntax"/)
    assert.match(html, /class="code"/)
    assert.match(html, /--fw-write-syntax-text:/)
    assert.match(html, /alpha &lt; beta/)
  })
})

test("reference evidence keeps Write palettes, display paths, and actual failure evidence without command output", () => {
  const reference = { version: 1 as const, root: "b".repeat(64), bytes: 40, sha256: "c".repeat(64) }
  const file: Extract<MutationFilesView["files"][number], { kind: "applied" }> = { kind: "applied", file: {
    version: 1, mutationId: "write", path: "/project/src/evidence.ts", displayPath: "src/evidence.ts",
    change: "added", before: null, after: null, retainedLines: 1, renderedLines: 1,
    omittedLines: 0, addedLines: 1, removedLines: 0, conflictMarkers: false,
    patch: { kind: "retained", reference },
  } }
  const evidence: NonNullable<FrontendToolEntry["mutationEvidence"]> = {
    version: 2, manifest: { version: 1, root: "a".repeat(64), bytes: 512, entries: 1 },
    applied: 1, retainedFiles: 1, omissions: 0, notApplied: 0, added: 1, modified: 0, removed: 0,
    addedLines: 1, removedLines: 0, conflictMarkers: 0, samples: [{ kind: "applied", path: "src/evidence.ts" }],
  }
  for (const status of ["ready", "unavailable", "binary", "omitted"] as const) {
    // A collapsed file renders its page preview; the runtime serves unreadable stored bytes as an unavailable patch.
    const served: MutationFilesView["files"][number] = status === "ready"
      ? { ...file, preview: "@@ -0,0 +1 @@\n+const answer = '<tag>'" }
      : { kind: "applied", file: { ...file.file, patch: status === "omitted" ? { kind: "omitted", reason: "target_over_bound" } : { kind: "unavailable" }, ...(status !== "unavailable" ? { after: { bytes: 300_000, sha256: "d".repeat(64) } } : {}) } }
    const idle: MutationPatchView = { status: "idle", reference, text: "", nextOffset: 0, complete: false }
    const passiveOnly = () => { throw new Error("Render must not request evidence") }
    const reader: MutationEvidenceReader = {
      hasOwners: true, heldBytes: 0, open: () => ({
        files: { status: "ready", offset: 0, files: [served], nextOffset: null },
        loadFiles: passiveOnly,
        patch: () => ({ view: idle, continue: passiveOnly, release() {} }),
      }),
      openPatch: passiveOnly, release() {}, retainOwners() {}, onChange: () => () => {}, dispose() {},
    }
    const entry: FrontendToolEntry = {
      ...tool({ mutationEvidence: evidence, declaresMutation: true, content: "must stay hidden", contentOmittedLines: 100 }),
      status: "error", errorMessage: "final result save failed",
    }
    const html = renderBlock(entry, { mutationEvidence: reader, canOpenFiles: true })
    assertWritePalette(html)
    assert.match(html, /diff-file-action-add/)
    assert.match(html, />src\/evidence\.ts</)
    assert.match(html, /final result save failed/)
    assert.doesNotMatch(html, /must stay hidden|\/project\/src\/evidence\.ts|Load the rest/)
    if (status === "ready") {
      // Browser refs mount diff rows. file-diff.test.ts owns their syntax and escaping checks.
      assert.doesNotMatch(html, /diff-marker|Proposed changes/)
    } else {
      assert.match(html, status === "omitted" ? /not shown \(too large to record, 293 KB written\)/ : status === "binary" ? />293 KB written, no diff to show</ : />Change evidence is unavailable</)
      assert.doesNotMatch(html, /Expand diff|Load more diff/)
    }
    const closed = renderBlock(entry, { mutationEvidence: reader, collapsed: true })
    assert.doesNotMatch(closed, /class="file-diff"|Change evidence is unavailable|hljs-keyword/)
  }
})

test("a standalone file change keeps its file choice through settlement and subsequent work", async () => {
  const lines = Array.from({ length: 45 }, (_, index) => `source_line_${index}`)
  const stored = await mutationEvidenceFixture({
    version: 1, files: [{ path: "src/new.ts", change: "added", unifiedDiff: `@@ -0,0 +1,45 @@\n${lines.map(line => `+${line}`).join("\n")}\n` }], omissions: [],
  })
  const running: FrontendToolEntry = {
    ...tool({ id: "write-one", action: "file_write" }),
    presentation: { name: "Write", detail: "" },
    proposedDiff: { files: [{ id: "file-0", path: "src/new.ts", action: "add", hunks: [{
      id: "hunk-0", newStart: 1, omittedBefore: 0, omittedAfter: 0,
      lines: lines.map((text, index) => ({ id: `line-${index}`, kind: "add", text, partial: false })),
    }] }] },
  }
  const alias = "tool:write-one"
  const script = tool({ id: "script", name: "code", action: "shell_exec", showsCalls: true, fileChangeKind: undefined, presentation: { name: "Code", detail: "" } })
  const boundary = { kind: "text" as const, id: "boundary", timestamp: 2000, content: "Next step" }
  const mounted = mountToolGroup([script, running], { sessionId: "render-ownership", following: true, open: [alias] }, false, true, stored.reader)
  try {
    const wrapper = mounted.rows()[0]?.node
    const header = mounted.header()
    assert.ok(wrapper)
    assert.ok(header)
    const body = mounted.elements().find(node => String(node.properties.class).split(" ").includes("tool-body"))
    assert.ok(body)
    assert.equal(mounted.wrapper(), undefined)
    assert.equal(mounted.details()[0]?.textContent, "new.ts")
    const expand = mounted.elements().find(node => node.tag === "button" && node.properties["aria-expanded"] === false)
    const click = expand?.properties.onClick
    assert.equal(typeof click, "function")
    if (typeof click === "function") click()
    const handle = stored.reader.open(running.id, stored.evidence.manifest)
    await handle.loadFiles()
    for (const entry of handle.files.files) await handle.patch(entry)?.continue(1000, 1000)
    mounted.publish({ blocks: [{ ...script, status: "completed" }, { ...running, status: "completed", mutationEvidence: stored.evidence }, boundary] })
    assert.equal(mounted.rows()[0]?.node, wrapper)
    assert.equal(mounted.header(), header)
    assert.ok(mounted.elements().includes(body))
    assert.match(mounted.text(), /Writenew\.ts/)
    assert.equal(mounted.details()[0]?.textContent, "new.ts")
    assert.match(mounted.text(), /src\/new\.ts/)
    assert.equal(mounted.elements().filter(node => node.properties.class === "tool-title").length, 1)
    assert.ok(mounted.elements().some(node => String(node.properties.innerHTML).includes("source_line_44")))
    assert.deepEqual(mounted.reading()?.open, [alias, `${alias}#diff:path:src/new.ts`])
    const path = mounted.elements().find(node => node.tag === "button" && node.properties.class === "diff-file-path")
    const open = path?.properties.onClick
    if (typeof open !== "function") throw new TypeError("Missing ordinary diff file action")
    open()
    assert.deepEqual(mounted.openedFiles(), ["src/new.ts"])
    mounted.publish({ blocks: [{ ...script, status: "completed" }, { ...running, status: "completed", mutationEvidence: stored.evidence }, tool({ id: "second", name: "bash", fileChangeKind: undefined, action: "shell_exec", presentation: { name: "Bash", detail: "second" } })] })
    assert.ok(mounted.elements().includes(body), "file content survives a second call")
    assert.ok(mounted.elements().some(node => String(node.properties.innerHTML).includes("source_line_44")))
    assert.deepEqual(mounted.reading()?.open, [alias, `${alias}#diff:path:src/new.ts`])
  } finally { mounted.dispose(); stored.reader.dispose() }
})

test("file headings shorten individual paths without splitting names, losing totals or changing prose", async () => {
  const paths = ["one/a, b.ts", "two/a.ts", "three/c.ts", "four/d.ts"]
  const stored = await mutationEvidenceFixture(paths.map(path => ({ path })))
  const edit: FrontendToolEntry = {
    ...tool({ id: "patch", name: "edit", action: "file_edit", fileChangeKind: "patch" }),
    presentation: { name: "Edit", detail: "" },
    proposedDiff: { files: paths.map(path => ({ id: path, path, action: "update", hunks: [] })) },
  }
  const command: FrontendToolEntry = {
    ...tool({ id: "shell", name: "bash", action: "shell_exec", fileChangeKind: undefined }), declaresMutation: true, presentation: { name: "Bash", detail: "run", summary: "Check one/two" },
  }
  const mounted = mountToolGroup([edit, command])
  try {
    assert.deepEqual(mounted.details().map(node => node.textContent), ["a, b.ts, a.ts, c.ts, d.ts", "Check one/two"])
    mounted.publish({ blocks: [edit, { ...command, status: "completed", mutationEvidence: stored.evidence }] })
    assert.equal(mounted.details()[1]?.textContent, "a, b.ts, a.ts, c.ts, and 1 more file")
  } finally { mounted.dispose(); stored.reader.dispose() }
})
