import { afterEach, describe, expect, it, mock } from "bun:test"
import type { ToolEntry as ToolEntryType } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { TOOL_PREVIEW_LINE_LIMIT } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { createBlockDisclosureChannel, fileDisclosureKey } from "../../../../../../src/tui/context/transcript/block-disclosure.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"
import { renderToolEntry, restingFrameLines, settledFrameLines } from "./_tool-entry-render.js"
import { editDiff } from "./_edit-diff-fixture.js"
import { writeEntry } from "./_write-entry-fixture.js"
import { createSignal } from "solid-js"
import { mutationEvidenceFixture } from "../../../../../fixtures/mutation-evidence-fixture.js"
import { buildMutationDiff } from "../../../../../../src/infra/substrate/file-mutations/mutation-diff.js"
import { TextAttributes, TextRenderable, type Renderable } from "@opentui/core"

const CWD = "/workspace"
const theme = resolveTheme(flywheelThemeJson, "dark")
const proposedDiff: NonNullable<ToolEntryType["proposedDiff"]> = {
  files: [{ id: "file-0", path: "sanitized-example.ts", action: "update",
    hunks: [{ id: "hunk-0", oldStart: 1, newStart: 1, omittedBefore: 0, omittedAfter: 0,
      lines: [{ id: "row-0", kind: "add", text: "const proposed = 2", partial: false }] }] }],
}

afterEach(() => { mock.restore() })

const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]

it("retains one disclosure cell through path arrival and canonical file omissions", () => {
  const disclosure = createBlockDisclosureChannel()
  const first = { id: "file-0", path: "" }
  const key = fileDisclosureKey(disclosure, "tool", first)
  disclosure.setDisclosure(key, true)
  expect(fileDisclosureKey(disclosure, "tool", { ...first, path: "a.ts" })).toBe(key)
  expect(disclosure.disclosure(fileDisclosureKey(disclosure, "tool", { id: "b.ts", path: "b.ts" }))).toBeUndefined()
  const actual = fileDisclosureKey(disclosure, "tool", { id: "a.ts", path: "a.ts" })
  expect(disclosure.disclosure(actual)).toBe(true)
  disclosure.setDisclosure(actual, false)
  expect(disclosure.disclosure(key)).toBe(false)
  const single = fileDisclosureKey(disclosure, "write", first, true)
  disclosure.setDisclosure(single, true)
  expect(fileDisclosureKey(disclosure, "write", { id: "new.ts", path: "new.ts" }, true)).toBe(single)
})

async function openFileRow(result: Awaited<ReturnType<typeof renderToolEntry>>) {
  await result.renderOnce()
  await result.mockMouse.click(4, 0)
  await result.mockMouse.moveTo(79, 63)
}

async function renderWriteEntry(content: string): Promise<string> {
  const block = writeEntry(content)
  const fixture = await mutationEvidenceFixture(buildMutationDiff([{ path: "example.ts", before: { kind: "absent" }, after: { kind: "text", text: content } }]))
  const result = await renderToolEntry({ ...block, fileChangeKind: "create", content: undefined, mutationEvidence: fixture.evidence }, { evidenceReader: fixture.reader })
  try {
    await openFileRow(result)
    for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
    return result.captureCharFrame()
  } finally {
    result.renderer.destroy(); fixture.reader.dispose()
  }
}

/** Two-hunk unified diff whose hunk content lines exceed the preview budget.
 *  The structural lines (file headers, `@@` hunk headers) are deliberate: the
 *  renderer must never count or show them. */
function editEntry(): ToolEntryType {
  return {
    kind: "tool",
    id: "edit-1",
    name: "edit", action: "file_edit",
    presentation: resolveToolRowPresentation("edit", { path: "src/sanitized-example.ts" }, CWD).presentation,
    // Production edit rows carry the file link that abbreviates the path.
    linkUri: `file://${CWD}/src/sanitized-example.ts`,
    status: "completed",
    fileChangeKind: "patch",
    filetype: "typescript",
    timestamp: 1,
  }
}

function editEvidence(patch: string) {
  return mutationEvidenceFixture({ version: 1, files: [{ path: "src/sanitized-example.ts", change: "modified", unifiedDiff: patch }], omissions: [] })
}

/** Gutter rows the collapsed and expanded edit frames share: hunk two starts at
 *  new-file line 10, so filler N renders under line number 10 + N. */
function fillerRows(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `     ${10 + index}  const filler${index} = ${index}`)
}

/** A memory write. Its evidence holds the edit fixture's patch, so the
 *  rendered rows are directly comparable with the edit frames. */
function memoryEntry(): ToolEntryType {
  return {
    kind: "tool",
    id: "memory-write",
    name: "memory", action: "ui_meta",
    presentation: resolveToolRowPresentation("memory", { action: "add", title: "Use Bun for project scripts" }, CWD).presentation,
    status: "completed",
    timestamp: 1,
  }
}

describe("tool entry mutation rendering", () => {
  it("pages metadata previews, preserves styled rails, and reads bytes only after expansion", async () => {
    const patch = editDiff(60)
    const fixture = await mutationEvidenceFixture(Array.from({ length: 12 }, (_, index) => ({
      path: `src/${["first", "second", "third"][index] ?? `file${index}`}.ts`, patch, lines: 60,
    })), { windowBytes: 100, pageFiles: 2 })
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, {
      height: 32, evidenceReader: fixture.reader, scroll: true,
    })
    try {
      await openFileRow(result)
      for (let frame = 0; frame < 12; frame++) { await result.renderOnce(); await fixture.settle() }
      const collapsed = await restingFrameLines(result)
      expect(collapsed.some(line => line.includes("src/first.ts"))).toBe(true)
      expect(collapsed.some(line => line.includes("const first = 1"))).toBe(true)
      expect(collapsed.some(line => line.includes("not listed"))).toBe(false)
      const metadataReads = fixture.calls.filter(call => call.type === "mutationFiles").length
      expect(metadataReads).toBeGreaterThan(1)
      expect(metadataReads).toBeLessThan(6)
      const held = fixture.reader.open("tool:edit-1", fixture.evidence.manifest)
      const first = fixture.entries[0]!
      // Collapsed files render their page previews and read no patch bytes.
      expect(fixture.calls.filter(call => call.type === "mutationPatchWindow")).toHaveLength(0)
      const reads = fixture.calls.length
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      expect(fixture.calls).toHaveLength(reads)
      const path = result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("src/first.ts"))
      expect(path?.fg.equals(theme.text)).toBe(true)
      const removed = result.captureSpans().lines.find(line => line.spans.map(span => span.text).join("").includes("-const second"))
      expect(removed?.spans.some(span => span.bg?.equals(theme.diffRemovedBg))).toBe(true)
      expect(removed?.spans.some(span => span.bg?.equals(theme.diffHighlightRemoved))).toBe(true)
      const added = result.captureSpans().lines.find(line => line.spans.map(span => span.text).join("").includes("+const second"))
      expect(added?.spans.some(span => span.bg?.equals(theme.diffHighlightAdded))).toBe(true)
      expect(result.captureSpans().lines.flatMap(line => line.spans).every(span => (span.attributes & TextAttributes.BLINK) === 0)).toBe(true)
      const heading = result.captureCharFrame().split("\n").findIndex(line => line.includes("src/first.ts"))
      await result.mockMouse.moveTo(8, heading)
      await result.renderOnce()
      const rail = result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("┃"))
      expect(rail?.fg.equals(theme.primary)).toBe(true)
      await result.mockMouse.click(8, heading)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const firstBytes = held.patch(first)!.view.text.length
      expect(firstBytes).toBeGreaterThan(0)
      expect(firstBytes).toBeLessThan(patch.length)
      expect(result.captureCharFrame()).toContain("const filler17")
      await result.mockMouse.click(8, heading)
      await result.renderOnce()
      for (let scroll = 0; scroll < 4; scroll++) {
        result.scrollTo(1000)
        for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      }
      expect(fixture.calls.filter(call => call.type === "mutationFiles")).toHaveLength(6)
      const patchReads = fixture.calls.filter(call => call.type === "mutationPatchWindow").length
      result.scrollTo(1000)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      expect(fixture.calls.filter(call => call.type === "mutationPatchWindow")).toHaveLength(patchReads)
      expect(result.captureCharFrame()).toContain("const filler16 = 16")
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it("continues an expanded byte prefix while scrolling inside one long logical line", async () => {
    const fixture = await mutationEvidenceFixture([{ path: "long.ts", lines: 1,
      patch: `--- /dev/null\n+++ b/long.ts\n@@ -0,0 +1 @@\n+${"x".repeat(12_000)}\n`,
    }], { windowBytes: 600 })
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, {
      height: 32, width: 80, evidenceReader: fixture.reader, scroll: true,
    })
    try {
      await openFileRow(result)
      for (let frame = 0; frame < 4; frame++) { await result.renderOnce(); await fixture.settle() }
      const patch = fixture.reader.open("tool:edit-1", fixture.evidence.manifest).patch(fixture.entries[0]!)!
      // A collapsed line wraps from the page preview to the preview rows, with no byte read.
      expect(patch.view.text.length).toBe(0)
      expect(result.captureCharFrame().split("\n").filter(line => line.includes("xxxxxxxx"))).toHaveLength(20)
      await result.mockMouse.click(8, 2)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const expandedBytes = patch.view.text.length
      expect(expandedBytes).toBeGreaterThan(0)
      result.scrollTo(1000)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      expect(patch.view.text.length).toBeGreaterThan(expandedBytes)
      expect(patch.view.complete).toBe(false)
      expect(result.captureCharFrame()).toContain("xxxxxxxxxxxxxxxx")
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it.each(["missing", "corrupt", "no-reader"] as const)("states %s stored bytes as unavailable without falling back to a proposal", async failure => {
    const fixture = await mutationEvidenceFixture([{ path: "sanitized-example.ts", patch: editDiff(), lines: 26 }])
    if (failure !== "no-reader") fixture.failPatches(failure)
    const result = await renderToolEntry({ ...editEntry(), proposedDiff, mutationEvidence: fixture.evidence }, {
      height: 32, evidenceReader: failure === "no-reader" ? undefined : fixture.reader,
    })
    try {
      await openFileRow(result)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      expect(result.captureCharFrame()).toContain("Change evidence is unavailable")
      expect(result.captureCharFrame()).not.toContain("Proposed changes")
      const unavailableSpan = result.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("Change evidence is unavailable"))
      expect(unavailableSpan?.fg.equals(theme.textMuted)).toBe(true)
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it.each([false, true])("keeps the opened proposal in place from settlement until its evidence arrives (first read fails: %s)", async (fails) => {
    const fixture = await mutationEvidenceFixture([{ path: "sanitized-example.ts", patch: editDiff(), lines: 26 }], { windowBytes: 180 })
    const gate = Promise.withResolvers<void>()
    fixture.holdFiles(gate.promise)
    const [block, setBlock] = createSignal<ToolEntryType>({ ...editEntry(), status: "pending", proposedDiff })
    const result = await renderToolEntry(block, { height: 32, evidenceReader: fixture.reader })
    const body = () => result.captureCharFrame().split("\n").slice(1)
    const proposal = () => descendants(result.renderer.root).find((node) => node instanceof TextRenderable && node.plainText.includes("const proposed = 2"))
    try {
      await openFileRow(result)
      await result.renderOnce()
      const proposed = body()
      const node = proposal()
      expect(proposed.join("\n")).toContain("Proposed changes")
      expect(node).toBeDefined()
      expect(proposed.join("\n")).not.toContain("const first = 1")
      fixture.failFiles(fails)
      // The transcript store keeps the last proposal beside the evidence until the evidence can be read.
      setBlock({ ...editEntry(), proposedDiff, mutationEvidence: fixture.evidence })
      await result.renderOnce()
      await result.renderOnce()
      expect(body()).toEqual(proposed)
      expect(proposal()).toBe(node)
      gate.resolve()
      await fixture.settle()
      if (fails) {
        for (let frame = 0; frame < 2; frame++) { await result.renderOnce(); await fixture.settle() }
        const failed = body()
        const label = failed.findIndex((line) => line.includes("Proposed changes"))
        expect(failed[label]).toContain("Could not load change evidence.")
        expect(failed.toSpliced(label, 1)).toEqual(proposed.toSpliced(label, 1))
        expect(proposal()).toBe(node)
        fixture.failFiles(false)
        await result.mockMouse.click(failed[label]!.indexOf("Retry") + 1, label + 1)
      }
      for (let frame = 0; frame < 4; frame++) { await result.renderOnce(); await fixture.settle() }
      const actual = result.captureCharFrame()
      const row = (rows: readonly string[], text: string) => rows.findIndex((line) => line.includes(text))
      expect(row(body(), "const first = 1"), "the label leaves no gap and moves no row").toBe(row(proposed, "const proposed = 2"))
      expect(actual).not.toContain("Proposed changes")
      expect(actual).not.toContain("const proposed = 2")
      expect(actual.match(/const first = 1/g)).toHaveLength(1)
    } finally { gate.resolve(); result.renderer.destroy(); fixture.reader.dispose() }
  })

  it("keeps learning evidence hidden until disclosure and resident across row remounts", async () => {
    const fixture = await mutationEvidenceFixture([{ path: "USER.md", patch: editDiff(), lines: 26 }])
    const block = { ...memoryEntry(), mutationEvidence: fixture.evidence }
    const disclosure = createBlockDisclosureChannel()
    const first = await renderToolEntry(block, { height: 64, evidenceReader: fixture.reader, disclosure })
    try {
      await first.renderOnce()
      expect(fixture.calls).toHaveLength(0)
      expect(first.captureCharFrame().trim()).toMatch(/^[^\n]+▸$/)
      await first.mockMouse.click(4, 0)
      const expanded = await settledFrameLines(first, fixture)
      expect(expanded.join("\n")).toContain("USER.md")
      expect(expanded).toContain("     32  const filler22 = 22")
    } finally { first.renderer.destroy() }
    const calls = fixture.calls.length
    const bytes = fixture.reader.heldBytes
    const remount = await renderToolEntry(block, { height: 64, evidenceReader: fixture.reader, disclosure })
    try {
      await remount.renderOnce()
      expect(remount.captureCharFrame()).toContain("const filler22")
      expect(fixture.calls).toHaveLength(calls)
      expect(fixture.reader.heldBytes).toBe(bytes)
    } finally { remount.renderer.destroy(); fixture.reader.dispose() }
  })

  it("does not read omitted sensitive bytes, and states unavailable patches and the size of a binary write inside their file", async () => {
    const fixture = await mutationEvidenceFixture([
      { path: "secrets.env", omission: "sensitive" },
      { path: "missing.ts" },
      { path: "copy.bin", change: "added", bytes: 300_000 },
      { path: "token.env", omission: "sensitive", bytes: 2_048 },
    ])
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, {
      height: 32, evidenceReader: fixture.reader,
    })
    try {
      await openFileRow(result)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      expect(result.captureCharFrame()).toContain("secrets.env  (diff omitted: sensitive)")
      expect(result.captureCharFrame()).toContain("Change evidence is unavailable")
      expect(result.captureCharFrame()).toContain("293 KB written, no diff to show")
      expect(result.captureCharFrame()).toContain("token.env  (diff omitted: sensitive, 2 KB written)")
      expect(fixture.calls.filter(call => call.type === "mutationPatchWindow")).toHaveLength(0)
      await result.mockMouse.click(8, 2)
      await result.renderOnce()
      expect(fixture.calls.filter(call => call.type === "mutationPatchWindow")).toHaveLength(0)
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it("reserves the expanded line-number gutter width in truncated write previews", async () => {
    const content = Array.from({ length: 101 }, (_, i) => `line ${i + 1}`).join("\n")
    const frame = await renderWriteEntry(content)
    const firstContentLine = frame.split("\n").find((line) => line.includes("line 1"))

    expect(firstContentLine).toMatch(/^ {7}1 line 1/)
  })

  it("renders mutation-backed writes as one syntax preview", async () => {
    const content = Array.from({ length: TOOL_PREVIEW_LINE_LIMIT + 2 }, (_, i) => `const line${i + 1} = ${i + 1}`).join("\n")
    const inline = writeEntry(content)
    const fixture = await mutationEvidenceFixture(buildMutationDiff([{ path: "example.ts", before: { kind: "absent" }, after: { kind: "text", text: content } }]))
    const result = await renderToolEntry({ ...inline, fileChangeKind: "create", content: undefined, mutationEvidence: fixture.evidence }, { height: 64, evidenceReader: fixture.reader })
    try {
      await openFileRow(result)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const collapsed = await restingFrameLines(result)
      expect(collapsed).toContain("     20 const line20 = 20")
      expect(collapsed.join("\n")).not.toContain("const line21 = 21")
      expect(collapsed).toContain("      example.ts (new) ▸")
      expect(collapsed.some(line => line.includes("Show all"))).toBe(true)

      await result.mockMouse.click(8, 2)
      const expanded = await settledFrameLines(result, fixture)
      expect(expanded.filter((line) => line.includes("const line20 = 20"))).toHaveLength(1)
      expect(expanded).toContain("     22 const line22 = 22")
      expect(expanded).toContain("      example.ts (new) ▾")
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it.each(["edit", "write"] as const)("opens a named %s row in place and toggles its preview only from the body", async (name) => {
    const after = Array.from({ length: 40 }, (_, index) => index % 5 === 2 ? "" : `const v${index} = ${index}`)
    const before = name === "edit" ? { kind: "text" as const, text: after.map((line) => line.replace("const", "let")).join("\n") } : { kind: "absent" as const }
    const fixture = await mutationEvidenceFixture(buildMutationDiff([{ path: "example.ts", before, after: { kind: "text", text: after.join("\n") } }]))
    const block: ToolEntryType = { ...writeEntry(""), id: name, name, presentation: resolveToolRowPresentation(name, { path: "example.ts" }, CWD).presentation, fileChangeKind: name === "edit" ? "patch" : "create", content: undefined, mutationEvidence: fixture.evidence }
    const result = await renderToolEntry(block, { height: 120, evidenceReader: fixture.reader })
    const expanded = async () => (await settledFrameLines(result, fixture)).some((line) => line.includes("Show less"))
    try {
      const label = name === "edit" ? "Edit" : "Write"
      const header = `• ${label} example.ts ${name === "edit" ? "+32 -32" : "+40"}`
      expect(await restingFrameLines(result)).toEqual([`${header} ▸`])
      expect(fixture.calls).toHaveLength(0)
      const verb = result.captureSpans().lines[0]?.spans.find(span => span.text.includes(label))
      expect(verb?.fg.equals(theme.chatCodeType)).toBe(true)
      expect(verb!.attributes & (TextAttributes.BOLD | TextAttributes.DIM | TextAttributes.BLINK)).toBe(0)
      const highlighted = () => result.captureSpans().lines[0]?.spans.find(span => span.text.includes(label))?.bg.equals(theme.backgroundElement)
      await result.mockMouse.moveTo(4, 0)
      await result.renderOnce()
      expect(highlighted()).toBe(true)
      await result.mockMouse.moveTo(70, 0)
      await result.renderOnce()
      expect(highlighted()).toBe(false)
      await result.mockMouse.click(70, 0)
      expect(await restingFrameLines(result)).toEqual([`${header} ▸`])
      await result.mockMouse.click(4, 0)
      await result.renderOnce()
      expect(result.captureCharFrame().split("\n")[0]?.trimEnd()).toBe(`${header} ▾`)
      expect(await expanded()).toBe(false)
      const rows = result.captureCharFrame().split("\n")
      expect(rows[0]?.trimEnd()).toBe(`${header} ▾`)
      const shortLine = rows.findIndex((line) => line.includes("v3 = 3"))
      const blankLine = rows.findIndex((line, row) => row > 1 && line.trim() === "3")
      await result.mockMouse.click(60, shortLine)
      expect(await expanded()).toBe(true)
      await result.mockMouse.click(30, blankLine)
      expect(await expanded()).toBe(false)
      await result.mockMouse.click(70, 0)
      expect(await expanded()).toBe(false)
      await result.mockMouse.click(4, 0)
      expect(await restingFrameLines(result)).toEqual([`${header} ▸`])
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })

  // PI-INTERACTION-142
  it("states the added and removed lines of an applied change after its names, and never adds a line for them", async () => {
    const change = (path: string, added: number, removed: number) => ({ path, change: "modified" as const,
      unifiedDiff: `@@ -1,${removed} +1,${added} @@\n${"-old\n".repeat(removed)}${"+new\n".repeat(added)}` })
    const evidence = async (...files: ReturnType<typeof change>[]) => {
      const fixture = await mutationEvidenceFixture({ version: 1, files, omissions: [] })
      fixture.reader.dispose()
      return fixture.evidence
    }
    const one = await evidence(change("src/a.ts", 9, 3))
    const fits = await evidence(change(`src/${"reconnect-".repeat(4)}delay.ts`, 9, 3))
    const wraps = await evidence(change(`src/${"reconnect-".repeat(5)}a.ts`, 9, 3))
    const failed = { status: "error" as const, errorMessage: "Sanitized failure" }
    const omitted = await mutationEvidenceFixture([{ path: "src/a.ts", patch: "+new\n" }, { path: "src/big.ts", omission: "target_over_bound" }])
    omitted.reader.dispose()
    const rows: readonly [ToolEntryType, number, string[]][] = [
      [{ ...editEntry(), mutationEvidence: one }, 100, ["Edit a.ts +9 -3 ▸"]],
      [{ ...editEntry(), mutationEvidence: await evidence(change("a.ts", 1200, 0), change("b.ts", 34, 0)) }, 100, ["Edit a.ts, b.ts +1,234 ▸"]],
      [{ ...editEntry(), mutationEvidence: await evidence(change("a.ts", 0, 3)) }, 100, ["Edit a.ts -3 ▸"]],
      [{ ...editEntry(), name: "bash", action: "shell_exec", fileChangeKind: undefined, declaresMutation: true, mutationEvidence: one }, 100, ["Edit a.ts +9 -3 ▸"]],
      [{ ...editEntry(), ...failed, mutationEvidence: one }, 100, ["Edit a.ts +9 -3 Sanitized failure ▸"]],
      [{ ...editEntry(), ...failed }, 100, ["Edit sanitized-example.ts Sanitized failure"]],
      [{ ...editEntry(), status: "pending", proposedDiff }, 100, ["Edit sanitized-example.ts ▸"]],
      // The totals miss the lines of a diff that was not kept.
      [{ ...editEntry(), mutationEvidence: omitted.evidence }, 100, ["Edit a.ts, big.ts ▸"]],
      [{ ...editEntry(), mutationEvidence: fits }, 100, [`Edit ${"reconnect-".repeat(4)}delay.ts +9 -3 ▸`]],
      [{ ...editEntry(), mutationEvidence: fits }, 60, [`Edit ${"reconnect-".repeat(4)}dela… +9 -3 ▸`]],
      // A name that is wider than the row wraps as it does without counts.
      [{ ...editEntry(), mutationEvidence: wraps }, 60, [`Edit ${"reconnect-".repeat(5)}a.t`, "     s +9 -3 ▸"]],
    ]
    for (const [block, width, expected] of rows) {
      const result = await renderToolEntry(block, { width })
      try {
        await result.renderOnce()
        // The gutter mark of a running row turns.
        expect((await restingFrameLines(result)).map(line => line.slice(2))).toEqual(expected)
        const color = (text: string) => result.captureSpans().lines[0]?.spans.find(span => span.text.trim() === text)?.fg
        if (expected[0]!.includes("+9")) expect(color("+9")?.equals(theme.success)).toBe(true)
        if (expected[0]!.includes("-3")) expect(color("-3")?.equals(theme.error)).toBe(true)
      } finally { result.renderer.destroy() }
    }
  })

  it("shows Markdown writes as source instead of formatting the markup", async () => {
    const result = await renderToolEntry(writeEntry("# Heading\n\n**bold source**", {
      path: "README.md",
      filetype: "markdown",
    }))
    try {
      await openFileRow(result)
      await result.renderOnce()
      const content = result.captureCharFrame()
      expect(content).toContain("# Heading")
      expect(content).toContain("**bold source**")
    } finally {
      result.renderer.destroy()
    }
  })

  it("opens a 20-line edit preview and expands it to all hunk lines", async () => {
    const fixture = await editEvidence(editDiff())
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, { height: 64, evidenceReader: fixture.reader })
    const body = (arrow: string) => [
      `      src/sanitized-example.ts ${arrow}`,
      "     1  const first = 1",
      "     2 -const second = 2",
      "     2 +const second = 3",
    ]
    try {
      expect(await restingFrameLines(result)).toEqual(["• Edit sanitized-example.ts +1 -1 ▸"])
      await openFileRow(result)

      expect(await settledFrameLines(result, fixture)).toEqual(["• Edit sanitized-example.ts +1 -1 ▾", ...body("▸"), ...fillerRows(17), "      Show all"])
      await result.mockMouse.click(8, 2)

      expect(await settledFrameLines(result, fixture)).toEqual(["• Edit sanitized-example.ts +1 -1 ▾", ...body("▾"), ...fillerRows(23), "      Show less"])
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })

  it("opens a short edit diff in one click without a second disclosure", async () => {
    const fixture = await editEvidence(editDiff(3))
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, { height: 64, evidenceReader: fixture.reader })
    try {
      await openFileRow(result)

      expect(await settledFrameLines(result, fixture)).toEqual([
        "• Edit sanitized-example.ts +1 -1 ▾",
        "      src/sanitized-example.ts",
        "     1  const first = 1",
        "     2 -const second = 2",
        "     2 +const second = 3",
      ])
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })

  it("renders no diff body for a failed edit, only its error", async () => {
    const hydrate = mock((_blockId: string) => {})
    const result = await renderToolEntry({
      ...editEntry(),
      fileChangeKind: "replace",
      status: "error",
      errorMessage: "Sanitized tool failure",
      content: "stale raw body",
      contentOmittedLines: 50,
    }, { height: 64, onHydrateBody: hydrate })
    try {
      await result.renderOnce()

      expect(await restingFrameLines(result)).toEqual([
        "• Edit sanitized-example.ts Sanitized tool failure",
      ])
      expect(hydrate).not.toHaveBeenCalled()
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the diff body for every non-error edit outcome", async () => {
    const fixture = await editEvidence(editDiff())
    const outcomes: ToolEntryType[] = [
      { ...editEntry(), status: "interrupted" },
      { ...editEntry(), status: "blocked", statusMessage: "Sanitized wait state" },
    ]
    try {
      for (const block of outcomes) {
        const result = await renderToolEntry({ ...block, mutationEvidence: fixture.evidence }, { height: 64, evidenceReader: fixture.reader })
        try {
          await openFileRow(result)
          const lines = await settledFrameLines(result, fixture)

          expect(lines, block.status).toContain("     2 +const second = 3")
          expect(lines, block.status).toContain("      Show all")
        } finally {
          result.renderer.destroy()
        }
      }
    } finally {
      fixture.reader.dispose()
    }
  })

  it("reads display evidence without whole-body hydration", async () => {
    const hydrate = mock((_blockId: string) => {})
    const fixture = await mutationEvidenceFixture({ version: 1, files: [{ path: "src/first.ts", change: "modified", unifiedDiff: editDiff() }], omissions: [] })
    const result = await renderToolEntry({
      ...editEntry(), id: "edit-many",
      presentation: resolveToolRowPresentation("edit", { path: "src/first.ts" }, CWD).presentation,
      mutationEvidence: fixture.evidence,
    }, { height: 64, onHydrateBody: hydrate, evidenceReader: fixture.reader })
    try {
      await openFileRow(result)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const collapsed = await restingFrameLines(result)
      expect(collapsed[0]).toBe("• Edit first.ts +1 -1 ▾")
      expect(collapsed.some((line) => line.includes("src/first.ts"))).toBe(true)
      expect(collapsed.join("\n")).toContain("Show all")
      expect(hydrate).not.toHaveBeenCalled()

      await result.mockMouse.click(8, 2)
      await restingFrameLines(result)
      expect(hydrate).not.toHaveBeenCalled()
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })

  it.each([
    ["global skill", { ...memoryEntry(), id: "global-skill", name: "skill_manage", presentation: resolveToolRowPresentation("skill_manage", { action: "save", name: "global-notes" }, CWD).presentation, resultAction: "created" as const, mutation: { version: 1 as const, files: [{ path: "global-notes/SKILL.md", change: "added" as const, unifiedDiff: editDiff() }], omissions: [] } }, "global-notes/SKILL.md"],
  ])("keeps a successful %s mutation at zero lines until expansion", async (_label, block, hiddenContent) => {
    const { mutation, ...row } = block
    const fixture = await mutationEvidenceFixture(mutation)
    const result = await renderToolEntry({ ...row, mutationEvidence: fixture.evidence }, { height: 64, evidenceReader: fixture.reader })
    try {
      await result.renderOnce()
      const collapsed = await restingFrameLines(result)
      expect(collapsed).toHaveLength(1)
      expect(collapsed[0]).toEndWith("▸")

      await result.mockMouse.click(4, 0)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const expanded = await restingFrameLines(result)
      expect(expanded.join("\n")).toContain(hiddenContent)
      expect(expanded).toContain("     32  const filler22 = 22")
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })

  it("shows the kept diffs, the listed names, and how many more files changed for a call over its evidence budget", async () => {
    const fixture = await mutationEvidenceFixture([
      { path: "src/kept.ts", patch: "@@ -1 +1 @@\n-const old = 1\n+const kept = 2\n" },
      { path: "src/named.ts", omission: "call_over_budget", bytes: 2_048 },
      { path: "src/other.ts", omission: "call_over_budget", bytes: 2_048 },
    ], { unlisted: 60_352 })
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, { height: 32, evidenceReader: fixture.reader })
    try {
      expect((await restingFrameLines(result)).join("\n")).not.toContain("not listed")
      await openFileRow(result)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const frame = result.captureCharFrame()
      expect(frame).toContain("kept.ts, named.ts, other.ts, and 60352 more files")
      expect(frame).toContain("const kept = 2")
      // The names are one list, set apart by a blank row from the diff above them and the count below them.
      const lines = frame.split("\n").map(line => line.trim())
      const named = lines.findIndex(line => line.startsWith("src/named.ts"))
      const unlisted = named + 3
      expect(lines.slice(named - 1, unlisted + 1)).toEqual([
        "",
        "src/named.ts  (diff omitted: over the call's diff limit, 2 KB written)",
        "src/other.ts  (diff omitted: over the call's diff limit, 2 KB written)",
        "",
        "60352 of 60355 changed files not listed (limit 1000 per call)",
      ])
      const span = result.captureSpans().lines[unlisted]!.spans.find(candidate => candidate.text.includes("60352"))!
      expect(span.fg.equals(theme.textMuted)).toBe(true)
    } finally { result.renderer.destroy(); fixture.reader.dispose() }
  })

  it("keeps the end of a paged list of names in its row, where it states the load, while each further page loads", async () => {
    const fixture = await mutationEvidenceFixture(Array.from({ length: 9 }, (_, index) => ({ path: `name-${index}.ts`, omission: "call_over_budget" as const })), { pageFiles: 4, unlisted: 7 })
    let page = Promise.withResolvers<void>()
    fixture.holdFiles(page.promise)
    /** Lets the held page arrive, and holds the next one before a frame can ask for it. */
    const arrive = async () => {
      const arrived = page
      page = Promise.withResolvers<void>()
      fixture.holdFiles(page.promise)
      arrived.resolve()
      await fixture.settle()
    }
    const disclosure = { disclosure: (key: string) => key.endsWith("#body"), setDisclosure: () => {} }
    const result = await renderToolEntry({ ...editEntry(), mutationEvidence: fixture.evidence }, { height: 32, evidenceReader: fixture.reader, disclosure })
    const lines = () => result.captureCharFrame().split("\n").map(line => line.trim())
    try {
      await result.renderOnce()
      expect(lines()).toContain("Loading...")
      for (const listed of [4, 8]) {
        await arrive()
        // The frame that shows a page finds the end of the list in view and asks for the next page.
        await result.renderOnce()
        const waiting = lines()
        const end = waiting.indexOf("More files...")
        expect(waiting.filter(line => line.startsWith("name-"))).toHaveLength(listed)
        expect(fixture.calls.at(-1)).toMatchObject({ type: "mutationFiles", offset: listed })
        await result.renderOnce()
        // Only the end changes: it states the load in its own row, and no other row moves.
        expect(lines()).toEqual(waiting.with(end, "Loading..."))
        expect(result.captureSpans().lines[end]!.spans.find(span => span.text.includes("Loading..."))!.fg.equals(theme.textMuted)).toBe(true)
      }
      await arrive()
      await result.renderOnce()
      const complete = lines()
      expect(complete.filter(line => line.startsWith("name-"))).toHaveLength(9)
      expect(complete.join("\n")).not.toMatch(/Loading\.\.\.|More files\.\.\./)
      expect(complete).toContain("7 of 16 changed files not listed (limit 1000 per call)")
    } finally { page.resolve(); result.renderer.destroy(); fixture.reader.dispose() }
  })

  it("states a source-level mutation omission and never requests hydration for it", async () => {
    const hydrate = mock((_blockId: string) => {})
    const fixture = await mutationEvidenceFixture({ version: 1, files: [], omissions: [{ path: ".flywheel/memory/global.md", reason: "sensitive" }] })
    const result = await renderToolEntry({
      ...memoryEntry(),
      mutationEvidence: fixture.evidence,
    }, { height: 64, onHydrateBody: hydrate, evidenceReader: fixture.reader })
    try {
      await result.renderOnce()
      await result.mockMouse.click(4, 0)
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await fixture.settle() }
      const expanded = await restingFrameLines(result)

      expect(expanded).toContain("      .flywheel/memory/global.md  (diff omitted: sensitive)")
      expect(expanded).not.toContain("      Show less")
      expect(hydrate).not.toHaveBeenCalled()
    } finally {
      result.renderer.destroy(); fixture.reader.dispose()
    }
  })
})
