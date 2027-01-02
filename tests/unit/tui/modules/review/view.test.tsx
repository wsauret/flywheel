import { TextRenderable, type Renderable } from "@opentui/core"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { contrastRatio } from "../../../../../src/protocol/settings/color-contrast.js"
import type { ReviewAction, ReviewFrame, ReviewResult, ReviewViewState, ReviewComment, ReviewPatch } from "../../../../../src/protocol/modules/review/index.js"
import { added, EDITED, file, frame, open, WHOLE } from "./_fixtures.js"

const times = (count: number, key: string) => Array.from({ length: count }, () => key)

/** The texts that the view draws, as the elements that draw them. */
function texts(root: Renderable): TextRenderable[] {
  return [...(root instanceof TextRenderable ? [root] : []), ...root.getChildren().flatMap((child) => texts(child))]
}

test("the file frame stays neutral beside code, headers and the inline editor after resize", async () => {
  using review = await open([EDITED], { width: 150 })
  await review.press("c")
  for (const width of [150, 62]) {
    review.resize(width, 40)
    await review.renderOnce()
    await review.renderOnce()
    const left = width - review.model.geometry().diffWidth
    const rows = review.captureSpans().lines.slice(1, review.lines().findIndex((line) => line.endsWith("╯")) + 1)
    expect(rows.length).toBeGreaterThan(14)
    const badRows = rows.flatMap(({ spans }, index) => {
      const cells = spans.flatMap((span) => Array.from({ length: span.width }, () => span.bg))
      const neutral = (x: number) => cells[x]?.equals(review.colors.background)
      const interior = index > 0 && index < rows.length - 1
      return neutral(left) && neutral(width - 1) && (!interior || !neutral(width - 2)) ? [] : [index]
    })
    expect(badRows).toEqual([])
    expect(review.text()).toContain("Comment on old line 12")
  }
})

test("a span and Enter open a box that names lines 12 to 15 under the last of them, and Enter saves a draft", async () => {
  using review = await open([EDITED])
  // The view opens on the first change, which is the old line 12. Line 12 of the new side is two lines further.
  await review.press("j", "j", "v", "j", "j", "j", "enter")
  expect(review.at("Comment on lines 12 to 15").y).toBe(review.at("const fifteen").y + 1)
  // The key that opened the box is not typed into it.
  expect(review.model.text()).toBe("")
  await review.type("Join these")
  await review.press("enter")
  expect(review.model.comments()).toMatchObject([{ body: "Join these", sent: false, anchor: { path: "src/width.ts", side: "new", line: 12, endLine: 15, quote: ["const twelve = 'new twelve'", "const thirteen = 'new thirteen'", "const fourteen = 'new fourteen'", "const fifteen = 15"] } }])
  expect(review.lines()[review.at("Draft on lines 12 to 15").y]).toMatch(/^│.*Draft on lines 12 to 15.*│$/)
  expect(review.at("Join these").y).toBe(review.at("const sixteen").y - 1)
})

test("Escape goes back one step at a time and keeps the text of a closed box", async () => {
  using review = await open([EDITED])
  await review.press("shift+down", "c")
  await review.type("Half a thought")
  await review.press("esc")
  expect(review.text()).not.toContain("Half a thought")
  expect(review.text()).toContain("Your text is kept")
  expect(review.model.selecting()).toBe(true)
  await review.press("c")
  expect(review.text()).toContain("Half a thought")
  await review.press("esc", "esc")
  expect(review.model.selecting()).toBe(false)
  expect(review.closed()).toBe(0)
  await review.press("esc")
  expect(review.closed()).toBe(1)
})

test("a span keeps to one side and stops at hidden lines", async () => {
  using review = await open([EDITED])
  await review.press("shift+down", "shift+down", "c")
  // The added lines are not on the old side, so the kept line after them follows the two removed ones.
  expect(review.text()).toContain("Comment on old lines 12 to 14")
  await review.press("esc", ...times(9, "shift+down"), "c")
  expect(review.text()).toContain("Comment on old lines 12 to 16")
  await review.press("esc", "esc", ...times(9, "shift+up"), "c")
  expect(review.text()).toContain("Comment on old lines 10 to 16")
})

test("the old and new numbers of a kept line target their own side", async () => {
  using review = await open([EDITED])
  const numbers = review.at("14   15   const fifteen")
  expect(numbers.y).toBeGreaterThan(0)
  await review.click(numbers)
  expect(review.text()).toContain("Comment on old line 14")
  await review.press("esc")
  await review.click({ x: numbers.x + 5, y: numbers.y })
  expect(review.text()).toContain("Comment on line 15")
})

test("a drag on the numbers comments on the lines, and a click on the code only moves the cursor", async () => {
  using review = await open([EDITED])
  const twelve = review.at("12 + const")
  await review.click({ x: review.at("const sixteen").x, y: review.at("const sixteen").y })
  expect(review.model.cursorKey()).toEndWith("n16")
  expect(review.text()).not.toContain("Comment on")
  await review.drag(twelve, { x: twelve.x, y: review.at("const fifteen").y })
  expect(review.text()).toContain("Comment on lines 12 to 15")
})

test("a drag on the code copies the code without numbers and signs, and c then comments on its lines", async () => {
  using review = await open([EDITED])
  const from = review.at("twelve = 'new")
  const to = review.at("fourteen = 'new")
  await review.drag(from, { x: to.x + 8, y: to.y })
  expect(review.copied).toEqual(["twelve = 'new twelve'\nconst thirteen = 'new thirteen'\nconst fourteen"])
  expect(review.text()).toContain("Code copied")
  await review.press("c")
  expect(review.text()).toContain("Comment on lines 12 to 14")
})

test("a copy keeps the tabs of the code and takes a wrapped line as one line", async () => {
  const code = `\tcall(${"argument, ".repeat(20)})`
  using review = await open([file("a.go", ["@@ -0,0 +1 @@", `+${code}`], { status: "added" })])
  await review.press("y")
  const start = review.at("1 +")
  const rows = review.lines().filter((line) => line.includes("argument")).length
  expect(rows).toBeGreaterThan(1)
  await review.drag({ x: start.x + 4, y: start.y }, { x: 99, y: start.y + rows - 1 })
  expect(review.copied).toEqual([code, code])
  // The next row starts under the code, not under the number.
  expect(review.lines()[start.y + 1]?.search(/[^\s▌│]/)).toBe(start.x + 4)
  const band = review.captureSpans().lines[start.y]?.spans.find((span) => span.text.trim() === "1")?.bg
  expect(review.captureSpans().lines[start.y + 1]?.spans.some((span) => band?.equals(span.bg))).toBe(true)
})

test("a drag past the bottom scrolls the diff and extends the span", async () => {
  using review = await open([added("long.ts", 2000)], { height: 24 })
  const { x, y } = review.at("3 + const v3 ")
  await review.mockMouse.pressDown(x, y)
  for (let turn = 0; turn < 30; turn++) {
    await review.mockMouse.moveTo(x, 23 - turn % 2)
    await review.renderOnce()
  }
  await review.mockMouse.release(x, 23)
  await review.renderOnce()
  const span = review.model.target()?.anchor
  expect(span?.line).toBe(3)
  expect(span?.endLine).toBeGreaterThan(25)
  expect(review.text()).toContain(`const v${span?.endLine} `)
})

test("a long diff draws only the rows on screen, and a cursor move redraws two of them", async () => {
  using review = await open([added("long.ts", 2000)])
  await review.press("j")
  const before = texts(review.renderer.root)
  expect(before.length).toBeLessThan(100)
  const contents = new Map(before.map((element) => [element, element.content]))
  await review.press("j")
  const after = texts(review.renderer.root)
  expect(after.every((element) => contents.has(element))).toBe(true)
  expect(after.filter((element) => contents.get(element) !== element.content).length).toBe(2)
  await review.press(...times(60, "j"))
  const kept = new Set(texts(review.renderer.root))
  await review.press("j")
  expect(texts(review.renderer.root).filter((element) => !kept.has(element)).length).toBe(1)
})

test("the box keeps its text and focus while the person scrolls and presses elsewhere, and typing brings it back", async () => {
  using review = await open([added("long.ts", 400)])
  await review.press("j", "c")
  await review.type("Rename")
  const editor = review.editor()
  await review.scroll("down", 20)
  expect(review.text()).not.toContain("Rename")
  expect(editor?.showCursor).toBe(false)
  await review.click({ x: 60, y: 10 })
  await review.click({ x: 3, y: 10 })
  expect(review.text()).toContain("Save or close the comment first")
  expect(review.editor()).toBe(editor)
  await review.type(" it")
  expect(review.text()).toContain("Rename it")
  expect(review.text()).toContain("const v2 ")
  expect(editor?.showCursor).toBe(true)
})

test("the code line at the cursor keeps its screen row when cards above shrink, a file above folds, and the width changes", async () => {
  const wide = file("wide.ts", ["@@ -0,0 +1,3 @@", ...["one", "two", "three"].map((name) => `+const ${name} = [${"value, ".repeat(16)}]`)], { status: "added" })
  using review = await open([added("a.ts", 60), wide, added("z.ts", 60)], { width: 190 })
  await review.press("}", "j", "c")
  await review.type("A comment")
  await review.press("enter", "}", ...times(20, "j"))
  await review.scroll("up", 4)
  const { y } = review.at("const v20 ")
  expect(review.at("▾ wide.ts").y).toBeGreaterThan(1)
  await review.press("s", "enter")
  expect(review.text()).toContain("Sent on line 1: A comment")
  expect(review.at("const v20 ").y).toBe(y)
  await review.click(review.at("▾ wide.ts"))
  expect(review.text()).toContain("▸ wide.ts")
  expect(review.at("const v20 ").y).toBe(y)
  await review.click(review.at("▸ wide.ts"))
  const opened = review.at("const v20 ").y
  // At this width each line of the file above takes two rows.
  review.resize(100, 40)
  await review.renderOnce()
  await review.renderOnce()
  expect(review.at("const v20 ").y).toBe(opened)
})

test("Enter opens hidden lines around the gap, which stays under the cursor until nothing is hidden", async () => {
  using review = await open([EDITED, added("zz/z.ts", 40)], { height: 24 })
  expect(review.text()).toContain("⋯ 103 unchanged lines  function far()")
  await review.press(...times(8, "j"))
  const { y } = review.at("⋯ 103")
  await review.press("enter")
  expect(review.at("⋯ 63 unchanged lines").y).toBe(y)
  expect(review.lines()[y - 1]).toContain("const hidden37 ")
  expect(review.lines()[y + 1]).toContain("const hidden101 ")
  await review.press("enter", "enter")
  expect(review.text()).not.toContain("⋯ 23")
  expect(review.lines()[y]).toContain("const hidden58 ")
  // The opened lines take comments like any other line.
  await review.press("c")
  expect(review.text()).toContain("Comment on line 58")
})

test("hidden lines of a file that changed meanwhile do not open, and the view says so", async () => {
  using review = await open([EDITED], { reads: { wholePatch: async () => WHOLE.replace("new thirteen", "newer thirteen") } })
  await review.press(...times(8, "j"), "enter")
  expect(review.text()).toContain("This file changed since it was read")
  expect(review.text()).toContain("⋯ 103 unchanged lines")
})

test("generated and large files start closed with the reason, and Enter on the header opens them", async () => {
  using review = await open([file("bun.lock", ["@@ -1 +1 @@", "-a", "+b"], { generated: true }), added("huge.ts", 2001), EDITED])
  expect(review.lines().find((line) => line.includes("▸ bun.lock"))).toContain("generated")
  expect(review.lines().find((line) => line.includes("▸ huge.ts"))).toContain("large")
  expect(review.text()).not.toContain("const v1 ")
  await review.press("G", "enter")
  expect(review.text()).toContain("▾ huge.ts")
  expect(review.text()).toContain("const v1 ")
})

test("the header of the file on screen stays at the top while its lines scroll", async () => {
  using review = await open([added("a.ts", 100), added("b.ts", 100)], { height: 20 })
  await review.scroll("down", 5)
  expect(review.lines()[1]).toContain("▾ a.ts")
  await review.press("}")
  expect(review.lines()[1]).toMatch(/^╭─+╮$/)
  expect(review.lines()[2]).toContain("▾ b.ts")
  expect(review.lines()[3]).toContain("@@ -0,0 +1,100 @@")
  expect(review.lines()[4]).toContain("const v1 ")
})

test("x marks a file viewed, closes it, and goes to the next one, and a new patch clears the mark", async () => {
  let files = [EDITED, added("src/z.ts", 5)]
  using review = await open(files, { reads: { files: async () => files } })
  expect(review.text()).toContain("@@ -120,2 +121,2 @@")
  const next = review.at("▾ src/z.ts").y
  expect(review.lines()[next - 3]).toMatch(/^╰─+╯$/)
  expect(review.lines()[next - 2]?.trim()).toBe("")
  expect(review.lines()[next - 1]).toMatch(/^╭─+╮$/)
  await review.click(review.at("[ ] Viewed"))
  expect(review.text()).toContain("[x] Viewed")
  expect(review.text()).toContain("1/2 viewed")
  await review.press("x")
  expect(review.text()).toContain("2/2 viewed")
  await review.press("r")
  await review.press("x")
  expect(review.text()).toContain("▸ src/width.ts")
  expect(review.model.currentPath()).toBe("src/z.ts")
  await review.press("r")
  expect(review.text()).toContain("1/2 viewed")
  files = [file("src/width.ts", ["@@ -1 +1 @@", "-a", "+b"]), added("src/z.ts", 5)]
  await review.press("r")
  expect(review.text()).toContain("0/2 viewed")
})

test("r keeps the cursor on the same code at the same screen row when lines moved", async () => {
  let files = [added("a.ts", 100)]
  using review = await open(files, { height: 30, reads: { files: async () => files } })
  await review.press(...times(40, "j"))
  const { y } = review.at("const v41 ")
  files = [file("a.ts", ["@@ -0,0 +1,103 @@", "+one", "+two", "+three", ...files[0]?.patch.split("\n").slice(1, -1) ?? []], { status: "added" })]
  await review.press("r")
  expect(review.at("44 + const v41 ").y).toBe(y)
  expect(review.model.cursorKey()).toEndWith("n44")
})

test("d deletes a comment only when it is pressed twice in a row", async () => {
  using review = await open([EDITED])
  await review.press("c")
  await review.type("First")
  await review.press("enter", "j", "d", "k", "j", "d")
  expect(review.model.comments().length).toBe(1)
  expect(review.text()).toContain("Press d again")
  await review.press("d")
  expect(review.model.comments()).toEqual([])
})

test("Send submits the displayed revision once and preserves the sheet on refusal", async () => {
  const sent: unknown[] = []
  using review = await open([EDITED], { transport: {
    send: async request => { sent.push(request); return { ok: false, kind: "failed", error: "Not delivered" } },
  } })
  await review.press("c")
  await review.type("Why here?")
  await review.press("enter", "s")
  expect(review.text()).toContain("src/width.ts:12 (old version)")
  await review.press("enter")
  expect(sent).toEqual([{ sessionId: "chat", revision: 1 }])
  expect(review.text()).toContain("Not delivered")
  expect(review.text()).toContain("Why here?")
  await review.press("down", "e")
  await review.type(" More")
  await review.press("enter")
  expect(review.actions[1]).toMatchObject({ kind: "edit", revision: 1, body: "Why here? More" })
})

test("a new scope keeps the old content until it arrives and a failed refresh offers retry", async () => {
  const waiting = Promise.withResolvers<ReviewResult<ReviewFrame>>()
  let reads = 0
  using review = await open([EDITED], { transport: {
    files: async () => {
      if (++reads === 1) return { ok: true, value: frame([EDITED]) }
      if (reads === 2) return waiting.promise
      return { ok: false, kind: "failed", error: "offline" }
    },
  } })
  await review.press("2")
  expect(review.text()).toContain("Updating")
  expect(review.text()).toContain("new twelve")
  waiting.resolve({ ok: true, value: frame([added("c.ts", 3)], "since") })
  await review.press("j", "r")
  expect(review.text()).toContain("offline")
  expect(review.text()).toContain("retry")
  expect(review.text()).toContain("▾ c.ts")
})
test("the file list stands beside a diff of 80 columns, and opens over a narrower one", async () => {
  using review = await open([EDITED, added("src/zoom.ts", 3), added("top.ts", 3)], { width: 111 })
  expect(review.text()).toContain("Filter files")
  expect(review.lines()[4]).toContain("[ ] Unviewed")
  expect(review.text()).toContain("▾ src")
  const sidebar = (name: string) => {
    const y = review.lines().findIndex((line) => line.slice(0, review.model.geometry().listWidth).includes(name))
    const span = review.captureSpans().lines[y]?.spans.find((part) => part.text.includes(name))
    if (!span) throw new Error(`Missing sidebar filename: ${name}`)
    return { ...span, line: review.lines()[y]?.slice(0, review.model.geometry().listWidth) }
  }
  expect(sidebar("width.ts").fg.equals(review.colors.text)).toBe(true)
  const addedName = sidebar("zoom.ts")
  expect(addedName.fg.equals(review.colors.textSubtle)).toBe(true)
  const folder = sidebar("src/")
  expect(folder.fg.equals(review.colors.textMuted)).toBe(true)
  expect(folder.attributes).toBe(0)
  expect(sidebar("width.ts").line).toMatch(/^▌    width\.ts +\+4 -3 $/)
  expect(addedName.line).toMatch(/^     zoom\.ts +\+3 $/)
  expect(sidebar("+4").fg.equals(review.colors.diffAdded)).toBe(true)
  expect(sidebar("-3").fg.equals(review.colors.diffRemoved)).toBe(true)
  await review.press("tab", "j")
  const selected = sidebar("zoom.ts")
  expect(selected.line).toStartWith("▌    zoom.ts")
  expect(selected.fg.equals(review.colors.text)).toBe(true)
  expect(selected.bg.equals(addedName.bg)).toBe(false)
  expect(contrastRatio(selected.fg, selected.bg)).toBeGreaterThanOrEqual(4.5)
  await review.press("tab")
  review.resize(110, 40)
  await review.renderOnce()
  await review.renderOnce()
  expect(review.text()).not.toContain("Filter files")
  await review.press("/")
  await review.type("ZOO")
  expect(review.text()).toContain("zoom.ts")
  expect(review.text()).not.toContain("width.ts")
  await review.press("enter", "enter")
  expect(review.text()).toContain("▌▾ src/zoom.ts")
})

test("a folded chain keeps its drafts and opens for search, status and unviewed filters", async () => {
  using review = await open([EDITED, added("src/tools/git/a.ts", 2), added("src/tools/git/b.ts", 3)], { width: 150 })
  const tree = () => review.lines().map((line) => line.slice(0, review.model.geometry().listWidth)).join("\n")
  expect(tree()).toContain(" ▾ src/")
  expect(tree()).toContain("   ▾ tools/git/")
  expect(tree()).toContain("▌      a.ts")
  await review.press("c")
  await review.type("Keep it")
  await review.click(review.at("     b.ts"))
  expect(review.model.currentPath()).toBe("src/tools/git/a.ts")
  await review.press("enter")
  await review.click(review.at("▾ tools/git/"))
  expect(tree()).toContain("▸ tools/git/")
  expect(tree()).not.toContain("a.ts")
  await review.click(review.at("Filter files"))
  await review.type("a.ts")
  expect(tree()).toContain("    a.ts")
  expect(tree()).not.toContain("b.ts")
  await review.press("enter", "enter")
  expect(review.model.currentPath()).toBe("src/tools/git/a.ts")
  expect(review.text()).toContain("Draft on line 1")
  await review.press("x", "tab", "esc")
  expect(tree()).toContain("▸ tools/git/")
  await review.click(review.at("Unviewed"))
  expect(tree()).toContain("[x] Unviewed")
  expect(tree()).not.toContain("a.ts")
  expect(tree()).toContain("b.ts")
  await review.click(review.at("All types f"))
  expect(tree()).toContain("Added")
  expect(tree()).not.toContain("width.ts")
  expect(review.model.drafts()).toHaveLength(1)
})

test("a turn-end refresh holds the patch until a new comparison arrives", async () => {
  const [atRest, setRest] = createSignal(false)
  const pending = Promise.withResolvers<ReviewResult<ReviewPatch>>()
  let reads = 0
  using review = await open([EDITED], { atRest, transport: {
    files: async () => ({ ok: true, value: frame([{ ...EDITED, base: atRest() ? "after" : "before" }]) }),
    patch: async () => reads++ ? pending.promise : { ok: true, value: { text: EDITED.patch, cut: false } },
  } })
  expect(review.text()).toContain("old twelve")
  await review.press("r")
  expect(reads).toBe(1)
  setRest(true)
  await Bun.sleep(0)
  await review.renderOnce()
  expect(review.text()).toContain("old twelve")
  pending.resolve({ ok: true, value: { text: EDITED.patch.replace("old twelve", "other base"), cut: false } })
  await review.press("j")
  expect(review.text()).toContain("other base")
})
test("Finish submits the snapshot once, also with a closed file, and nothing when nothing is left, and Viewed follows versions across scopes", async () => {
  const pending = Promise.withResolvers<ReviewResult<ReviewViewState>>()
  const submitted: unknown[] = []
  const shown = [EDITED, added("z.ts", 2001)]
  let updated = false
  using review = await open(shown, { width: 80, transport: {
    files: async ({ scope }) => ({ ok: true, value: frame(scope === "since" ? [] : updated ? [{ ...EDITED, version: "new" }] : shown, scope) }),
    finish: async request => { submitted.push(request); return pending.promise },
  } })
  expect(review.text()).toContain("Since last review")
  expect(review.text()).toContain("Finish review")
  await review.press("x", "r", "F", "F")
  expect(submitted).toEqual([{ sessionId: "chat", snapshot: "shown", checkpoint: 1 }])
  pending.resolve({ ok: true, value: { revision: 1, comments: [], checkpoint: 2 } })
  await review.press("j")
  expect(review.text()).toContain("No changes since last review")
  await review.press("F")
  expect(submitted).toHaveLength(1)
  expect(review.text()).toContain("There is nothing to finish")
  await review.press("1")
  expect(review.text()).toContain("1/2 viewed")
  updated = true
  await review.press("r")
  expect(review.text()).toContain("0/1 viewed")
  expect(review.text()).toContain("new twelve")
})

test("one file at a time past 100, with a selected file from a lazy folder", async () => {
  const asked: unknown[] = []
  const group = Array.from({ length: 101 }, (_, i) => added(`src/${i}.ts`, 2))
  using review = await open([], { width: 160, mode: "light", transport: {
    files: async () => ({ ok: true, value: { ...frame([]), repositories: [{ id: "repo", label: "app", files: [], folders: [{ id: "lazy", path: "src", files: 101 }], others: [], cut: false }] } }),
    folder: async request => { asked.push(request); return { ok: true, value: { files: group, cut: false } } },
  } })
  expect(asked).toHaveLength(0)
  await review.press("tab", "enter")
  expect(asked[0]).toMatchObject({ repositoryId: "repo", folderId: "lazy", snapshot: "shown" })
  expect(review.patches).toEqual(["src/0.ts"])
  await review.press("G", "enter")
  expect(review.patches).toEqual(["src/0.ts", "src/99.ts"])
  expect(review.text()).toContain("▾ src/99.ts")
  expect(review.text()).not.toContain("▾ src/0.ts")
})
test("the sidebar compacts only the paths left by the name, status and Viewed filters", async () => {
  const modified = (path: string) => file(path, ["@@ -1 +1 @@", "-old", "+new"])
  using review = await open([
    modified(".github/utils/tests/test_deploy_workflow.py"),
    added(".github/workflows/deploy-document-extractor.yml", 3),
    modified(".github/workflows/deploy-ssi-snowcap.yml"),
    added("infra/SSI/document_extractor.yml", 2),
    modified("services/DocumentExtractor/docs/extractor.md"),
    modified("services/DocumentExtractor/README.md"),
  ], { width: 168 })
  const tree = () => review.lines().map((line) => line.slice(0, review.model.geometry().listWidth).trimEnd()).join("\n")
  expect(tree()).toContain(" ▾ .github/\n   ▾ utils/tests/")
  expect(tree()).toContain("   ▾ workflows/")
  expect(tree()).toContain(" ▾ infra/SSI/")
  expect(tree()).toContain(" ▾ services/DocumentExtractor/\n   ▾ docs/")
  await review.press("/")
  await review.type("extractor.md")
  expect(tree()).toContain(" ▾ services/DocumentExtractor/docs/")
  await review.press("esc", "f")
  expect(tree()).toContain(" ▾ .github/workflows/")
  await review.press("esc", "tab", "x", "u")
  expect(tree()).toContain(" ▾ .github/workflows/")
  expect(tree()).toContain("deploy-ssi-snowcap.yml")
  expect(tree()).not.toContain("utils/tests/")
})

test("a comment over 8,000 characters is not saved and says why", async () => {
  using review = await open([EDITED])
  await review.press("c")
  review.model.paste("a".repeat(8_001))
  await review.renderOnce()
  await review.press("enter")
  expect(review.text()).toContain("Use at most 8,000 characters")
  expect(review.model.comments()).toEqual([])
})

test("a span over 50 lines limits the comment to the displayed quote", async () => {
  using review = await open([added("long.ts", 80)])
  await review.press(...times(59, "shift+down"), "c")
  expect(review.text()).toContain("Comment on lines 1 to 50")
  await review.type("Split")
  await review.press("enter")
  expect(review.model.comments()[0]?.anchor.quote.length).toBe(50)
  expect(review.at("Draft on").y).toBe(review.at("const v50 ").y + 1)
})

test("Finish to empty keeps a saved quote without an Outdated label", async () => {
  const change = added("new.ts", 2)
  using review = await open([change], { width: 160, reads: { files: async () => [] } })
  await review.press("c")
  await review.type("keep this")
  await review.press("enter", "F")
  expect(review.model.opened().files).toHaveLength(0)
  expect(review.text()).toContain("const v1 = 0")
  expect(review.text()).not.toContain("Outdated")
  await review.press("s")
  expect(review.text()).not.toContain("Outdated")
})
test("a comment whose lines are gone after a refresh stands at the end of its file and says so", async () => {
  let files = [EDITED]
  using review = await open(files, { reads: { outdated: true, files: async () => files } })
  await review.press("c")
  await review.type("Keep this")
  files = [file("src/width.ts", ["@@ -1 +1 @@", "-a", "+b"])]
  await review.press("enter", "r")
  expect(review.at("Draft on old line 12 · Outdated").y).toBeGreaterThan(review.at("+ b").y)
})

test("an outdated draft keeps its quote and remains editable after the file disappears", async () => {
  using review = await open([EDITED], { width: 160, reads: { outdated: true, files: async () => [] } })
  await review.press("c")
  await review.type("Keep this")
  await review.press("enter", "r")
  expect(review.text()).toContain("Outdated")
  expect(review.text()).toContain("const twelve = 'old twelve'")
  await review.press("m", "e")
  expect(review.editor()?.plainText).toBe("Keep this")
})

test("text comes before its colors, and only changed words have the strong fill", async () => {
  using review = await open([file("a.ts", ["@@ -1,2 +1,2 @@", "-const size = small", "+const size = large", " const same = 1"])])
  const spans = () => review.captureSpans().lines.flatMap((line) => line.spans)
  const keyword = () => spans().find((span) => span.text === "const")
  expect(keyword()).toBeUndefined()
  for (let turn = 0; turn < 20 && !keyword(); turn++) { await Bun.sleep(1); await review.renderOnce() }
  expect(keyword()?.fg.equals(review.colors.text)).toBe(false)
  const fill = (text: string) => spans().find((span) => span.text === text)?.bg
  expect(fill("large")?.equals(fill("+") ?? review.colors.background)).toBe(false)
  expect(fill("small")?.equals(fill("large") ?? review.colors.background)).toBe(false)
})

test("a file without lines and a very long line say so", async () => {
  using review = await open([{ id: "image", version: "v1", path: "a.png", status: "modified", additions: 0, deletions: 0, binary: true, patch: "diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n" },
    file("b.min.js", ["@@ -1 +1 @@", `+${"x".repeat(5_000)}`])], { height: 60 })
  expect(review.text()).toContain("This is a binary file")
  expect(review.text()).toContain("... 3,000 more")
  // The line is taller than this screen, and a page still goes over it to its end.
  review.resize(60, 20)
  await review.renderOnce()
  await review.press("G", " ", " ", " ")
  expect(review.text()).toContain("... 3,000 more")
})

test("a turn ending during an unsaved comment preserves the editor, quote and text when the file disappears", async () => {
  const [atRest, setRest] = createSignal(false)
  using review = await open([EDITED], { atRest, reads: { files: async () => [] } })
  await review.press("c")
  await review.type("Still writing")
  const editor = review.editor()
  setRest(true)
  await Bun.sleep(0)
  await review.renderOnce()
  await review.press("enter")
  expect(review.editor()).toBe(editor)
  expect(review.text()).toContain("Still writing")
  expect(review.text()).toContain("Outdated")
  expect(review.text()).toContain("const twelve = 'old twelve'")
  expect(review.actions).toHaveLength(0)
})

test("an older patch cannot replace the new scope and same-named files in two repositories stay separate", async () => {
  const waiting = Promise.withResolvers<ReviewResult<ReviewPatch>>()
  const repo = frame([EDITED]).repositories[0]!
  let initial = true
  using review = await open([EDITED], { width: 160, height: 60, transport: {
    files: async ({ scope }) => ({ ok: true, value: { ...frame([], scope), repositories: [repo, { ...repo, id: "other" }] } }),
    patch: async ({ repositoryId }) => {
      if (initial && repositoryId === "repo") { initial = false; return waiting.promise }
      return { ok: true, value: { text: EDITED.patch, cut: false } }
    },
  } })
  await review.press("2", "x")
  waiting.resolve({ ok: true, value: { text: "@@ -0,0 +1 @@\n+stale\n", cut: false } })
  await review.press("j", "j", "c")
  await review.type("Separate")
  await review.press("enter")
  expect(review.text()).not.toContain("stale")
  expect(review.text()).toContain("1/2 viewed")
  expect(review.actions[0]).toMatchObject({ kind: "add", repositoryId: "other", fileId: EDITED.id })
})

test("resolve and reopen use the revision of the comment displayed by the shared cursor", async () => {
  const draft: ReviewComment = { id: "draft", repositoryId: "repo", body: "Check this", sent: false, resolved: false, revision: 4,
    anchor: { path: EDITED.path, side: "old", line: 12, endLine: 12, quote: ["const twelve = 'old twelve'"] } }
  const [view, setView] = createSignal({ revision: 4, comments: [draft], checkpoint: null })
  using review = await open([EDITED], { view })
  await review.press("m", "z")
  expect(review.actions).toEqual([{ kind: "resolve", id: "draft", revision: 4, resolved: true }])
  setView({ revision: 7, comments: [{ ...draft, revision: 6, resolved: true }], checkpoint: null })
  await review.renderOnce()
  expect(review.text()).toContain("Resolved")
  await review.press("z")
  expect(review.actions[1]).toEqual({ kind: "resolve", id: "draft", revision: 6, resolved: false })
})

test("typing during Save continues as an edit to the acknowledged draft", async () => {
  const pending = Promise.withResolvers<ReviewResult<ReviewViewState>>()
  const actions: ReviewAction[] = []
  using review = await open([EDITED], { transport: { comment: async ({ action }) => { actions.push(action); return pending.promise } } })
  await review.press("c")
  await review.type("First")
  await review.press("enter")
  await review.type(" and second")
  const id = actions[0]!.id
  pending.resolve({ ok: true, value: { revision: 1, checkpoint: null, comments: [{
    id, repositoryId: "repo", revision: 1, sent: false, resolved: false, body: "First", anchor: review.model.target()!.anchor,
  }] } })
  await Bun.sleep(0)
  await review.press("enter")
  expect(actions[1]).toEqual({ kind: "edit", id, revision: 1, body: "First and second" })
})
