import assert from "node:assert/strict"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { jest, test } from "bun:test"
import type { FrontendMutation, RuntimeQuery } from "../../../../src/protocol/runtime/app-service-types.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const { mountReview, mountHeaderTotals, mountWorkspace }: typeof import("./review-fixture.js") = await buildMemoryHostFixture(new URL("review-fixture.tsx", import.meta.url))

/** A new file with `texts` as its lines. */
const added = (texts: readonly string[]) => `diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,${texts.length} @@\n${texts.map(text => `+${text}\n`).join("")}`
const numbered = (count: number) => Array.from({ length: count }, (_line, index) => `const value${index + 1} = ${index + 1}`)
const arrived = (count: number) => Array.from({ length: count }, (_line, index) => `// arrived ${index + 1}`)
/** Line 2 of three is replaced, so both sides number a line 2. */
const replaced = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n"

test("the file tree combines paths only through single directories in the filtered results", () => {
  const mounted = mountReview(replaced)
  try {
    mounted.show([
      ".github/utils/tests/test_deploy_workflow.py",
      ".github/workflows/deploy-document-extractor.yml",
      ".github/workflows/deploy-ssi-snowcap.yml",
      "infra/SSI/document_extractor.yml",
      "services/DocumentExtractor/docs/extractor.md",
      "services/DocumentExtractor/README.md",
    ].map(path => ({ path, patch: replaced })))
    assert.deepEqual(mounted.treeRows(), [
      [0, ".github"], [1, "utils/tests"], [2, "test_deploy_workflow.py"],
      [1, "workflows"], [2, "deploy-document-extractor.yml"], [2, "deploy-ssi-snowcap.yml"],
      [0, "infra/SSI"], [1, "document_extractor.yml"],
      [0, "services/DocumentExtractor"], [1, "docs"], [2, "extractor.md"], [1, "README.md"],
    ])
    mounted.press(".github")
    mounted.search("yml")
    assert.deepEqual(mounted.treeRows(), [
      [0, ".github/workflows"], [1, "deploy-document-extractor.yml"], [1, "deploy-ssi-snowcap.yml"],
      [0, "infra/SSI"], [1, "document_extractor.yml"],
    ])
    mounted.search("extractor.md")
    assert.deepEqual(mounted.treeRows(), [[0, "services/DocumentExtractor/docs"], [1, "extractor.md"]])
    mounted.search("")
    assert.doesNotMatch(mounted.tree(), /deploy-/)
    mounted.press("Show only unviewed files")
    assert.match(mounted.tree(), /deploy-document-extractor/)
    mounted.press("Show only unviewed files")
    assert.doesNotMatch(mounted.tree(), /deploy-/)
  } finally { mounted.dispose() }
})

test("files that other work also changed stand in their own group after the chat's files, in no count, and keep their rows", async () => {
  const mounted = mountReview(replaced)
  const file = (path: string, version = "v1") => ({ path, patch: replaced, version })
  try {
    mounted.show([file("src/a.ts")], [file("src/both.ts"), file("docs/both.md")])
    await mounted.settle()
    assert.deepEqual(mounted.treeRows(), [[0, "src"], [1, "a.ts"], [0, "docs"], [1, "both.md"], [0, "src"], [1, "both.ts"]])
    assert.match(mounted.tree(), /a\.ts.*Also changed by other work.*both\.md.*both\.ts/s)
    assert.match(mounted.text(), /Files changed 1.*0 of 1 viewed/s)
    const row = mounted.row("both.ts")
    const diff = mounted.diff("src/both.ts")
    assert.match(mounted.diffText("src/both.ts"), /Also changed by other work.*TWO/s, "its diff opens as any other")
    assert.doesNotMatch(mounted.diffText("src/a.ts"), /Also changed by other work/)
    mounted.show([file("src/a.ts"), file("src/b.ts")], [file("src/both.ts", "v2")])
    await mounted.settle()
    assert.equal(mounted.row("both.ts"), row)
    assert.equal(mounted.diff("src/both.ts"), diff)
    assert.match(mounted.text(), /0 of 2 viewed/)
    mounted.show([file("src/a.ts"), file("src/both.ts", "v3")])
    await mounted.settle()
    assert.equal(mounted.diff("src/both.ts"), diff, "the diff stays when its file changes group")
    assert.doesNotMatch(mounted.text(), /Also changed by other work/)
    mounted.show([], [file("src/both.ts"), file("docs/both.md")])
    await mounted.settle()
    assert.doesNotMatch(mounted.text(), /No changes to review/)
    assert.match(mounted.text(), /^Also changed by other work 2Also changed by other work 2UnifiedSplit/, "the toggle and the title name the only group")
  } finally { mounted.dispose() }
})

test("a scope change keeps the draft and a new file version reopens a viewed diff", async () => {
  const mounted = mountReview(replaced)
  const file = { path: "src/a.ts", patch: replaced, version: "v1" }
  try {
    mounted.show([file])
    await mounted.settle()
    mounted.choose("new", 2)
    mounted.type("Check this change")
    const field = mounted.form()?.field
    mounted.press("Viewed")
    mounted.show([])
    await mounted.settle()
    assert.deepEqual(mounted.treeRows(), [])
    assert.match(mounted.text(), /Outdated.*TWO/s)
    mounted.submit()
    assert.equal(mounted.saved.length, 0)
    mounted.show([file])
    await mounted.settle()
    assert.equal(mounted.form()?.field, field)
    assert.equal(mounted.folded(), true)
    mounted.show([])
    await mounted.settle()
    mounted.show([{ ...file, version: "v2", patch: replaced.replace(" three", " three\n+four") }])
    await mounted.settle()
    assert.equal(mounted.folded(), false)
    assert.match(mounted.text(), /0 of 1 viewed/)
    assert.equal(mounted.form()?.field, field)
    mounted.submit()
    assert.equal(mounted.saved[0]?.body, "Check this change")
  } finally { mounted.dispose() }
})

test("a replacement shares a split row and a draft survives changing the layout and folding the file", () => {
  const mounted = mountReview(replaced)
  try {
    assert.match(mounted.text(), /@@ -1,3 \+1,3 @@/)
    assert.notEqual(mounted.line("old", 2).row, mounted.line("new", 2).row)
    mounted.press("src")
    assert.doesNotMatch(mounted.tree(), /a\.ts/)
    mounted.search("A.TS")
    assert.match(mounted.tree(), /a\.ts/)
    mounted.search("")
    assert.doesNotMatch(mounted.tree(), /a\.ts/)
    mounted.press("src")
    mounted.choose("old", 2)
    mounted.type("Check this")
    const field = mounted.form()?.field
    mounted.press("Split")
    assert.equal(mounted.line("old", 2).row, mounted.line("new", 2).row)
    mounted.press("Viewed")
    assert.equal(mounted.folded(), true)
    assert.match(mounted.text(), /1 of 1 viewed/)
    mounted.press("Show only unviewed files")
    assert.doesNotMatch(mounted.tree(), /a\.ts/)
    mounted.press("Viewed")
    assert.equal(mounted.folded(), false)
    assert.match(mounted.text(), /0 of 1 viewed/)
    assert.match(mounted.tree(), /a\.ts/)
    mounted.press("Unified")
    assert.equal(mounted.form()?.field, field)
    mounted.submit()
    assert.equal(mounted.saved[0]?.anchor.side, "old")
    assert.equal(mounted.saved[0]?.body, "Check this")
  } finally { mounted.dispose() }
})

test("clicking new-side line 12 and Shift-clicking line 15 selects lines 12 to 15 of the new side", () => {
  const mounted = mountReview(added(numbered(40)))
  try {
    mounted.choose("new", 12)
    const opened = mounted.form()
    mounted.type("Keep this")
    mounted.choose("new", 15, true)
    assert.deepEqual(mounted.selected("new"), [12, 13, 14, 15])
    const extended = mounted.form()
    assert.equal(extended?.form.properties["aria-label"], "Comment on lines 12 to 15")
    assert.equal(extended?.after, mounted.line("new", 15).row, "the form stands under the last line")
    assert.equal(extended?.field, opened?.field, "a longer span keeps the form")
    assert.equal(extended?.field.properties.value, "Keep this")

    mounted.submit()
    assert.deepEqual(mounted.saved, [{
      body: "Keep this",
      anchor: { path: "src/a.ts", side: "new", line: 12, endLine: 15, quote: numbered(15).slice(11) },
    }])
    assert.equal(mounted.form(), undefined)
    assert.equal(mounted.card()?.parent?.previousSibling, mounted.line("new", 15).row, "the saved comment takes the place of the form")
  } finally { mounted.dispose() }
})

test("a second tap in select mode extends the span without Shift or opening the keyboard", () => {
  const mounted = mountReview(added(numbered(40)), "coarse")
  try {
    mounted.choose("new", 15)
    assert.equal(mounted.form()?.focused, false)
    mounted.press("Select more lines")
    mounted.choose("new", 12)
    assert.deepEqual(mounted.selected("new"), [12, 13, 14, 15])
    mounted.choose("new", 20)
    assert.deepEqual(mounted.selected("new"), [20], "the mode ends with the line that it was for")
  } finally { mounted.dispose() }
})

test("a span stops at the edge of its hunk, so its comment stays when the hidden lines show", async () => {
  const head = "--- a/src/a.ts\n+++ b/src/a.ts\n"
  const mounted = mountReview(`${head}@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n@@ -5,2 +5,2 @@\n-five\n+FIVE\n six\n`)
  try {
    mounted.choose("new", 6)
    mounted.choose("new", 1, true)
    assert.deepEqual(mounted.selected("new"), [5, 6])
    mounted.choose("new", 1)
    mounted.choose("new", 6, true)
    assert.deepEqual(mounted.selected("new"), [1, 2])
    mounted.type("Why?")
    mounted.submit()
    assert.deepEqual(mounted.saved.map(comment => comment.anchor), [{ path: "src/a.ts", side: "new", line: 1, endLine: 2, quote: ["one", "TWO"] }])
    mounted.refresh(`${head}@@ -1,6 +1,6 @@\n one\n-two\n+TWO\n three\n four\n-five\n+FIVE\n six\n`)
    await mounted.settle()
    assert.equal(mounted.card()?.parent?.previousSibling, mounted.line("new", 2).row)
  } finally { mounted.dispose() }
})

test("a longer span leaves the chosen line where the person pressed it", () => {
  const mounted = mountReview(added(numbered(400)))
  try {
    mounted.scrollTo(2000)
    mounted.choose("new", 112)
    const pressed = mounted.line("new", 115)
    mounted.choose("new", 115, true)
    assert.deepEqual(mounted.selected("new"), [112, 113, 114, 115])
    assert.deepEqual(mounted.line("new", 115), pressed)
  } finally { mounted.dispose() }
})

test("a comment on a removed line is on the old side", () => {
  const mounted = mountReview(replaced)
  try {
    mounted.choose("old", 2)
    assert.equal(mounted.form()?.form.properties["aria-label"], "Comment on line 2 before the change")
    mounted.type("Why?")
    mounted.submit()
    assert.deepEqual(mounted.saved.map(comment => comment.anchor), [{ path: "src/a.ts", side: "old", line: 2, endLine: 2, quote: ["two"] }])
  } finally { mounted.dispose() }
})

test("typing in the comment form while the file's rows refresh keeps the text, the focus, and the reading position", async () => {
  const mounted = mountReview(added(numbered(400)))
  try {
    mounted.scrollTo(2000)
    mounted.choose("new", 112)
    mounted.type("Half a tho")
    const before = mounted.form()
    const line = mounted.line("new", 112)
    assert.equal(before?.focused, true)

    // Two refreshes in one task: the second must not hold the place that the first one moved the page to.
    mounted.refresh(added([...arrived(5), ...numbered(400)]))
    mounted.refresh(added([...arrived(200), ...numbered(400)]))
    await mounted.settle()
    mounted.type("Half a thought")
    const after = mounted.form()
    assert.equal(after?.field, before?.field)
    assert.equal(after?.focused, true)
    assert.equal(after?.field.properties.value, "Half a thought")
    assert.equal(after?.form.properties["aria-label"], "Comment on line 312", "the comment follows its line")
    assert.deepEqual(mounted.line("new", 312), line, "the line keeps its element and its place on the screen")
  } finally { mounted.dispose() }
})

test("a form whose lines changed keeps its text above the diff until the person chooses other lines", async () => {
  const mounted = mountReview(added(numbered(40)))
  try {
    mounted.choose("new", 12)
    mounted.type("Still here")
    const { field } = mounted.form()!
    mounted.refresh(added(numbered(40).with(11, "const rewritten = true")))
    await mounted.settle()
    assert.equal(mounted.form()?.field, field)
    assert.equal(mounted.form()?.after, null)
    assert.match(mounted.text(), /Outdated.*const value12 = 12/s)
    mounted.submit()
    assert.equal(mounted.saved.length, 0, "a comment never attaches to different text")
    mounted.choose("new", 14)
    mounted.submit()
    assert.deepEqual(mounted.saved.map(comment => comment.body), ["Still here"])
  } finally { mounted.dispose() }
})

test("a line that a commit turns from added to unchanged keeps its form", async () => {
  const mounted = mountReview("--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,3 @@\n one\n+two\n+three\n")
  try {
    mounted.choose("new", 2)
    mounted.type("Why?")
    const { row } = mounted.line("new", 2)
    mounted.refresh("--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n+zero\n one\n two\n three\n")
    await mounted.settle()
    assert.equal(mounted.form()?.form.properties["aria-label"], "Comment on line 3")
    assert.equal(mounted.form()?.after, row)
    assert.equal(mounted.line("old", 2).row, row, "the row now has a number on both sides")
    mounted.submit()
    assert.deepEqual(mounted.saved.map(comment => comment.anchor), [{ path: "src/a.ts", side: "new", line: 3, endLine: 3, quote: ["two"] }])
  } finally { mounted.dispose() }
})

test("lines that arrive between mounted rows are not all mounted", async () => {
  const mounted = mountReview(added(numbered(400)))
  try {
    const before = mounted.rows()
    mounted.refresh(added([...numbered(400).slice(0, 10), ...arrived(1500), ...numbered(400).slice(10)]))
    assert.ok(mounted.rows() <= before, `mounted ${mounted.rows()} rows`)
    await mounted.settle()
    assert.ok(mounted.line("new", 20).top < 600, "the new lines on the screen are drawn")
  } finally { mounted.dispose() }
})

test("a 2,000-line file mounts only the blocks near the viewport", () => {
  const mounted = mountReview(added(numbered(2000)))
  try {
    const height = mounted.height()
    assert.ok(mounted.rows() >= 60 && mounted.rows() <= 150, `mounted ${mounted.rows()} rows`)
    mounted.choose("new", 12)
    const { field } = mounted.form()!
    mounted.scrollTo(20_000)
    assert.ok(mounted.rows() <= 200, `mounted ${mounted.rows()} rows`)
    assert.ok(mounted.line("new", 1000).top < 600)
    assert.throws(() => mounted.line("new", 12), /not mounted/)
    assert.equal(mounted.form()?.field, field, "the form stays when its line leaves")
    assert.equal(mounted.height(), height + 120, "the scroll range does not change with what is mounted")
  } finally { mounted.dispose() }
})

test("saved comments do not say Outdated while loading or after Finish to empty", async () => {
  jest.useFakeTimers()
  const file = { id: "file", version: "first", path: "src/a.ts", status: "modified" as const, additions: 1, deletions: 1, binary: false }
  const initial = { revision: 1, checkpoint: null, comments: [{
    id: "note", repositoryId: "project", revision: 1, sent: false, resolved: true, body: "Check",
    anchor: { path: file.path, side: "new" as const, line: 2, endLine: 2, quote: ["TWO"] },
  }] }
  const page = mountWorkspace({
    queries: {
      reviewFiles: ({ scope = "all" }) => ({ ok: true, value: {
        snapshot: scope, scope, checkpoint: scope === "since" ? 2 : null, warnings: [], outdated: [],
        repositories: [{ id: "project", label: "Repo", cut: false, folders: [], others: [], files: scope === "since" ? [] : [file] }],
      } }),
      reviewPatch: () => ({ ok: true, value: { text: replaced, cut: false } }),
    },
    mutations: { "review.finish": () => ({ ok: true, value: { ...initial, revision: 2, checkpoint: 2 } }) },
  }, initial)
  try {
    await page.settle()
    assert.doesNotMatch(page.text(), /Outdated/)
    assert.match(page.text(), /Draft.*Resolved/)
    page.scroll()
    jest.advanceTimersByTime(160)
    await page.settle()
    page.press("Finish review")
    await page.settle()
    assert.match(page.text(), /No changes since your last review/)
    assert.match(page.text(), /TWO/)
    assert.doesNotMatch(page.text(), /Outdated/)
  } finally { page.dispose(); jest.useRealTimers() }
})
test("one press of Finish names the whole review that is open, and needs no file on the screen", async () => {
  const file = { id: "offscreen", path: "src/a.ts", version: "v1", status: "added" as const, additions: 1, deletions: 0, binary: false }
  const writes: FrontendMutation[] = []
  let snapshot = "first"
  const page = mountWorkspace({
    onDispatch: command => { writes.push(command) },
    queries: {
      reviewFiles: ({ scope = "all" }) => ({ ok: true, value: {
        snapshot, scope, checkpoint: scope === "since" ? 1 : null, warnings: [],
        repositories: scope === "since" ? [] : [
          { id: "repo", label: "Repo", cut: true, folders: [], others: [], files: [file] },
          { id: "other", label: "Other", cut: false, folders: [{ id: "folder", path: "generated", files: 40 }], others: [], files: [] },
        ],
      } }),
      reviewPatch: () => { throw new Error("No file is on the screen") },
    },
    mutations: { "review.finish": () => ({ ok: true, value: { revision: 1, checkpoint: 1, comments: [] } }) },
  }, { revision: 0, checkpoint: null, comments: [] })
  try {
    await page.settle()
    snapshot = "next"
    page.busy(true)
    page.busy(false)
    await page.settle()
    page.press("Finish review")
    await page.settle()
    assert.deepEqual(writes, [{ type: "review.finish", snapshot: "next", sessionId: "chat", checkpoint: null }])
    assert.match(page.text(), /No changes since your last review/)
    assert.throws(() => page.press("Finish review"), /Unavailable/, "nothing is left to finish")
  } finally { page.dispose() }
})

test("live Review keeps drafts on refusal, and follows changes from other clients", async () => {
  jest.useFakeTimers()
  const file = { id: "one", version: "v1", editorDirectory: "/nested/project", path: "src/a.ts", status: "modified" as const, additions: 1, deletions: 1, binary: false }
  const frame = { outdated: ["gone"], snapshot: "first", scope: "all" as const, checkpoint: null, warnings: ["Could not read Repo."],
    repositories: [{ id: "project", label: "Repo", cut: false, folders: [], others: [], files: [file, { ...file, id: "large", path: "large", additions: 2001 }, { ...file, id: "ahead", path: "ahead" }] }] }
  const earlier = { id: "gone", repositoryId: "project", revision: 1, resolved: false, sent: false, body: "From a phone",
    anchor: { path: "gone.ts", side: "new" as const, line: 3, endLine: 3, quote: ["missing line"] } }
  const initial = { revision: 1, comments: [earlier], checkpoint: null }
  const writes: FrontendMutation[] = []
  const reads: RuntimeQuery[] = []
  const page = mountWorkspace({
    onQuery: query => { reads.push(query) },
    onDispatch: command => { writes.push(command) },
    queries: {
      reviewFiles: ({ scope }) => ({ ok: true, value: scope === "since" ? { ...frame, scope, snapshot: "second", checkpoint: 4, repositories: [] } : frame }),
      reviewPatch: () => ({ ok: true, value: { text: replaced, cut: false } }),
    },
    mutations: {
      "review.comment": () => ({ ok: false, kind: "failed", error: "Save refused." }),
      "review.send": () => ({ ok: true, value: { ...initial, revision: 3, comments: [{ ...earlier, sent: true, revision: 3 }] } }),
      "review.finish": () => ({ ok: true, value: { ...initial, revision: 4, checkpoint: 4 } }),
    },
  }, initial)
  try {
    await page.settle()
    assert.match(page.text(), /Could not read Repo/)
    assert.match(page.text(), /gone\.ts.*Outdated.*missing line.*From a phone/s)
    page.files().at(-1)!.properties.rectTop = 900
    page.scroll()
    jest.advanceTimersByTime(160)
    await page.settle()
    assert.deepEqual(reads.filter(read => read.type === "reviewPatch").map(read => read.fileId), ["one", "ahead"])
    page.press("src/a.ts")
    assert.deepEqual(page.opened, [{ path: "src/a.ts", directory: "/nested/project" }])
    page.press("Comment on line 2")
    assert.equal(page.escape(), true)
    assert.equal(page.field(), undefined)
    page.press("Comment on line 2")
    page.submit("Please change this")
    await page.settle()
    assert.match(page.text(), /Save refused/)
    assert.equal(page.field()?.properties.value, "Please change this")
    const field = page.field()
    assert.equal(page.escape(), true)
    assert.equal(page.field(), field)
    assert.equal(page.field()?.properties.value, "Please change this")
    assert.equal(writes[0]?.type, "review.comment")
    if (writes[0]?.type === "review.comment") {
      assert.deepEqual(writes[0].action, { kind: "add", id: writes[0].action.id, snapshot: "first", repositoryId: "project",
        fileId: "one", side: "new", line: 2, endLine: 2, body: "Please change this" })
    }
    page.press("Cancel")
    page.press("Edit")
    assert.equal(page.field()?.properties.value, "From a phone")
    page.submit("Edited here")
    await page.settle()
    assert.deepEqual(writes.at(-1), { type: "review.comment", sessionId: "chat", action: { kind: "edit", id: "gone", revision: 1, body: "Edited here" } })
    page.publish({ ...initial, revision: 2, comments: [{ ...earlier, revision: 2, body: "Updated on phone" }] })
    assert.equal(page.field()?.properties.value, "Edited here")
    assert.match(page.text(), /changed elsewhere/)
    page.press("Cancel")
    assert.match(page.text(), /Updated on phone/)
    page.press("Resolve")
    await page.settle()
    assert.deepEqual(writes.at(-1), { type: "review.comment", sessionId: "chat", action: { kind: "resolve", id: "gone", revision: 2, resolved: true } })
    page.press("Remove")
    await page.settle()
    assert.deepEqual(writes.at(-1), { type: "review.comment", sessionId: "chat", action: { kind: "remove", id: "gone", revision: 2 } })
    page.press("Send 1 comment")
    await page.settle()
    assert.deepEqual(writes.at(-1), { type: "review.send", sessionId: "chat", revision: 2 })
    page.press("Finish review")
    await page.settle()
    assert.deepEqual(writes.at(-1), { type: "review.finish", snapshot: "first", sessionId: "chat", checkpoint: null })
    assert.match(page.text(), /No changes since your last review/)
    const count = reads.length
    page.busy(true)
    page.busy(false)
    await page.settle()
    assert.equal(reads.length, count + 1)
    assert.equal(reads.at(-1)?.type, "reviewFiles")
  } finally { page.dispose(); jest.useRealTimers() }
})

test("a registered workspace docks, narrows in place, and never reads while disabled or closed", async () => {
  const fixture: typeof import("../../app/tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../../app/tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
  const find = (page: ReturnType<typeof fixture.mountAppReadiness>, name: string) => page.elements().find(node => String(node.properties.class).split(" ").includes(name))
  const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve() }
  const reads: string[] = []
  const connection = fakeRuntimeConnection({ queries: {
    reviewSnapshot: () => ({ snapshotPosition: 0, view: { revision: 0, checkpoint: null, comments: [] } }),
    reviewFiles: ({ sessionId }) => {
      reads.push(sessionId)
      return { ok: true, value: { snapshot: sessionId, scope: "all", checkpoint: null, warnings: [], repositories: [] } }
    },
  } })
  const mounted = fixture.mountAppReadiness({ chat: true, connection, moduleIds: ["review"] })
  const open = () => mounted.command({ type: "openSurface", surface: "review" })
  try {
    mounted.layout()
    assert.deepEqual(reads, [])
    open()
    await settle()
    const panel = find(mounted, "workspace-panel")
    assert.ok(panel && find(mounted, "review-workspace"))
    open()
    await settle()
    assert.ok(find(mounted, "workspace-panel") === panel)
    mounted.select("chat-2")
    await settle()
    mounted.layout(390, 390)
    assert.ok(find(mounted, "sheet-scrim") === panel)
    mounted.elements().find(node => node.properties["aria-label"] === "Close")?.click()
    mounted.select("chat-3")
    await settle()
    assert.deepEqual(reads, ["chat", "chat-2"])
  } finally { mounted.dispose() }
  const disabled = fixture.mountAppReadiness({ phone: true, chat: true, connection, moduleIds: [] })
  try {
    disabled.command({ type: "openSurface", surface: "review" })
    await settle()
    assert.deepEqual(reads, ["chat", "chat-2"])
    assert.equal(find(disabled, "review-workspace"), undefined)
  } finally { disabled.dispose() }
})

test("opening a counted folder reads it once and only the picked file requests a patch", async () => {
  jest.useFakeTimers()
  const files = Array.from({ length: 101 }, (_, index) => ({
    path: `src/pages/${index}.ts`, id: String(index), version: "v1", status: "added" as const, binary: false, additions: 1, deletions: 0,
  }))
  const reads: RuntimeQuery[] = []
  const page = mountWorkspace({
    onQuery: query => { reads.push(query) },
    queries: {
      reviewFiles: () => ({ ok: true, value: {
        snapshot: "one", scope: "all", checkpoint: null, warnings: [],
        repositories: [{ id: "project", label: "Repo", cut: false, folders: [{ id: "folder", path: "src/pages", files: 101 }], others: [], files: [] }],
      } }),
      reviewFolder: () => ({ ok: true, value: { files, cut: false } }),
      reviewPatch: () => ({ ok: true, value: { text: added(["hello"]), cut: false } }),
    },
  }, { revision: 0, checkpoint: null, comments: [] })
  try {
    await page.settle()
    assert.match(page.text(), /Files changed 101/)
    assert.equal(reads.length, 1)
    page.press("src/pages101 files")
    await page.settle()
    page.scroll()
    for (let i = 1; i <= 50; i++) page.press(`${i}.ts`)
    jest.advanceTimersByTime(160)
    await page.settle()
    assert.deepEqual(reads.map(read => read.type), ["reviewFiles", "reviewFolder", "reviewPatch"])
    assert.equal(reads.find(read => read.type === "reviewPatch")?.fileId, "50")
    assert.equal(page.files().filter(node => !node.properties.hidden).length, 1)
    assert.match(page.text(), /hello/)
  } finally { page.dispose(); jest.useRealTimers() }
})

test("the header keeps its button while the totals change, and its press opens Review", () => {
  const mounted = mountHeaderTotals()
  try {
    assert.equal(mounted.button(), undefined, "nothing shows before the first reading")
    mounted.publish({ files: 3, additions: 42, deletions: 7 })
    const button = mounted.button()
    assert.ok(button)
    assert.equal(button.properties["aria-label"], "Review 3 changed files, 42 lines added, 7 lines removed")
    const words = mounted.words()
    assert.deepEqual(words, [["review-totals-success", "+42"], ["review-totals-error", "−7"]])
    mounted.publish({ files: 1, additions: 1, deletions: 0 })
    assert.equal(mounted.button(), button, "new totals must not replace the button")
    assert.equal(button.properties["aria-label"], "Review 1 changed file, 1 line added")
    assert.deepEqual(mounted.words(), [["review-totals-success", "+1"]])
    button.click()
    assert.deepEqual(mounted.opened, ["review"])
  } finally { mounted.dispose() }
})

test("the header shows a binary change by its file count, and leaves with the changes and with the module", () => {
  const mounted = mountHeaderTotals()
  try {
    mounted.publish({ files: 2, additions: 0, deletions: 0 })
    assert.deepEqual(mounted.words(), [[undefined, "2 files"]])
    mounted.enable([])
    assert.equal(mounted.button(), undefined)
    mounted.enable(["review"])
    assert.ok(mounted.button())
    mounted.publish({ files: 0, additions: 0, deletions: 0 })
    assert.equal(mounted.button(), undefined)
  } finally { mounted.dispose() }
})
