import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Schema } from "effect"
import {
  buildSessionContent, buildSessionContentManifest, readSessionContentRange,
  type SessionContentNode, type SessionContentNodeRow,
} from "../../../../src/infra/substrate/session-content.js"
import { assertMutationEvidence, buildMutationEvidence, buildMutationFileEvidence, createMutationDiffBudget, readMutationEvidenceFiles, type MutationEvidence, type MutationEvidenceEntry } from "../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { buildMutationDiffEvidence } from "../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js"
import { MUTATION_EVIDENCE_BUDGET, MutationEvidenceSchema } from "../../../../src/infra/substrate/file-mutations/mutation-evidence-schema.js"
import { formatFileSamples, formatNotAppliedFiles, summarizeNotAppliedFiles } from "../../../../src/infra/substrate/file-mutations/not-applied-files.js"

function memoryContent() {
  const nodes = new Map<string, SessionContentNode>()
  const fetched: string[] = []
  return {
    nodes, fetched,
    stage: async (rows: readonly SessionContentNodeRow[]) => {
      for (const row of rows) {
        expect(Buffer.byteLength(JSON.stringify(row.node))).toBeLessThanOrEqual(65_536)
        if (row.node.kind === "text") {
          expect(Buffer.byteLength(row.node.text)).toBeLessThanOrEqual(65_536)
          expect(row.node.text.isWellFormed()).toBe(true)
        }
        if (row.node.kind === "index") {
          for (const child of row.node.children) expect(nodes.has(child.sha256)).toBe(true)
        }
        nodes.set(row.sha256, row.node)
      }
    },
    read: async (hash: string) => { fetched.push(hash); return nodes.get(hash) ?? null },
  }
}

async function changedFile(stage: ReturnType<typeof memoryContent>["stage"]) {
  const file = await buildMutationFileEvidence({
    mutationId: "mutation-1", path: "/project/a", displayPath: "a",
    before: { kind: "text", text: "old\n" }, after: { kind: "text", text: "new\n" }, conflictMarkers: true,
  }, stage)
  if (!file) throw new Error("expected a changed file")
  return file
}

describe("session content", () => {
  test("reconstructs exact UTF-8 bytes through windows that split characters", async () => {
    const content = memoryContent()
    const text = `${"a".repeat(65_535)}🙂${"é".repeat(70_000)}`
    const reference = await buildSessionContent(text, content.stage)
    const bytes: Buffer[] = []
    for (let offset = 0; offset < reference.bytes; offset += 8191) {
      const range = await readSessionContentRange(reference, offset, 8191, content.read)
      expect(range).toMatchObject({ kind: "available", offset })
      if (range.kind !== "available") throw new Error("missing bytes")
      expect(range.nextOffset).toBe(offset + 8191 < reference.bytes ? offset + 8191 : null)
      bytes.push(Buffer.from(range.base64, "base64"))
    }
    expect(Buffer.concat(bytes).toString("utf8")).toBe(text)
    expect(createHash("sha256").update(Buffer.concat(bytes)).digest("hex")).toBe(reference.sha256)
  })

  test("reduces chunks for escaped JSON and preserves an empty file without a missing reference", async () => {
    const content = memoryContent()
    const text = "\u0000".repeat(70_000)
    const stagedText: string[] = []
    const ref = await buildSessionContent(text, async rows => {
      for (const row of rows) if (row.node.kind === "text") stagedText.push(row.sha256)
      await content.stage(rows)
    })
    expect(stagedText.length).toBe(new Set(stagedText).size)
    const range = await readSessionContentRange(ref, 101, 321, content.read)
    expect(range.kind).toBe("available")
    if (range.kind !== "available") throw new Error("missing range")
    expect(Buffer.from(range.base64, "base64")).toEqual(Buffer.from(text).subarray(101, 422))
    const empty = await buildSessionContent("", content.stage)
    expect(await readSessionContentRange(empty, 0, 1, content.read)).toEqual({ kind: "available", offset: 0, base64: "", nextOffset: null })
    await expect(buildSessionContent("\ud800", content.stage)).rejects.toThrow("strict UTF-8")
  })

  test("proves and seeks the unbounded file manifest of an earlier build without reading unrelated descriptor pages", async () => {
    const content = memoryContent()
    const file = await changedFile(content.stage)
    // Builds through v0.1.7 listed every changed file, each with its diff, and wrote no `unlistedFiles`.
    const records = Array.from({ length: 5000 }, (_, index) =>
      JSON.stringify({ kind: "applied", file: { ...file, mutationId: `mutation-${index}`, path: `/project/${index}/${"x".repeat(1900)}` } }))
    const summary: MutationEvidence = {
      version: 2, manifest: await buildSessionContentManifest(records, content.stage),
      applied: 5000, retainedFiles: 5000, omissions: 0, notApplied: 0, added: 0, modified: 5000, removed: 0,
      addedLines: 5000, removedLines: 5000, conflictMarkers: 5000, samples: [{ kind: "applied", path: "a", conflictMarkers: true }],
    }
    expect(() => assertMutationEvidence(summary, hash => content.nodes.get(hash) ?? null)).not.toThrow()
    content.fetched.length = 0
    const page = await readMutationEvidenceFiles(summary, 2500, 1, content.read)
    expect(page.kind).toBe("available")
    if (page.kind !== "available") throw new Error("missing manifest")
    expect(page.files).toHaveLength(1)
    expect(page.files[0]).toMatchObject({ kind: "applied", file: { mutationId: "mutation-2500" } })
    expect(page.nextOffset).toBe(2501)
    expect(content.fetched).toHaveLength(3)
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(4096)
    const largerPage = await readMutationEvidenceFiles(summary, 2500, 128, content.read)
    if (largerPage.kind !== "available") throw new Error("missing bounded page")
    expect(largerPage.files.length).toBeLessThan(128)
    expect(largerPage.nextOffset).toBe(2500 + largerPage.files.length)
    expect(Buffer.byteLength(JSON.stringify(largerPage))).toBeLessThanOrEqual(65_536)
    if (largerPage.nextOffset === null) throw new Error("expected a continuation")
    const continued = await readMutationEvidenceFiles(summary, largerPage.nextOffset, 1, content.read)
    expect(continued).toMatchObject({ kind: "available", files: [{ kind: "applied", file: { mutationId: `mutation-${largerPage.nextOffset}` } }] })
    content.nodes.delete(summary.manifest.root)
    expect(await readMutationEvidenceFiles(summary, 0, 1, content.read)).toEqual({ kind: "unavailable", reason: "missing" })
  })

  test("fills a manifest page to exactly the encoded response limit and splits one byte later", async () => {
    // A seekable page must fit one records response at the largest possible nextOffset.
    const responseBytes = (records: readonly string[]) =>
      Buffer.byteLength(JSON.stringify({ kind: "available", records, nextOffset: Number.MAX_SAFE_INTEGER }))
    const first = `"é\\\n${"a".repeat(30_000)}`
    const fill = (extra: number) => {
      const second = "b".repeat(65_536 - responseBytes([first, ""]) + extra)
      return [first, second]
    }
    for (const [extra, pages] of [[0, [2]], [1, [1, 1]]] as const) {
      const content = memoryContent()
      const records = fill(extra)
      expect(responseBytes(records)).toBe(65_536 + extra)
      const manifest = await buildSessionContentManifest(records, content.stage)
      const leaves = [...content.nodes.values()].flatMap(node => node.kind === "records" ? [node.records.length] : [])
      expect(leaves).toEqual([...pages])
      expect(manifest.entries).toBe(2)
    }
  })

  test("separates applied, omitted and not-applied totals and retains bounded notice metadata", async () => {
    const content = memoryContent()
    const file = await changedFile(content.stage)
    const secret = ["sk", "proj", "aB3".repeat(12)].join("-")
    const sensitive = await buildMutationFileEvidence({
      mutationId: "sensitive", path: "/project/private", before: { kind: "absent" },
      after: { kind: "text", text: `token: ${secret}\n` },
    }, content.stage)
    if (!sensitive) throw new Error("missing omission")
    const gone = await buildMutationFileEvidence({
      mutationId: "gone", path: "/project/gone", before: { kind: "text", text: "gone\n" }, after: { kind: "absent" },
    }, content.stage)
    if (!gone) throw new Error("missing deletion")
    const refusals = Array.from({ length: 200 }, (_, index) => ({ path: `blocked-${index}`, reason: "the project changed it" }))
    const summary = await buildMutationEvidence([
      { kind: "applied", file }, { kind: "applied", file: sensitive }, { kind: "applied", file: gone },
      ...refusals.map(entry => ({ kind: "not_applied" as const, ...entry })),
    ], content.stage)
    expect(summary).toMatchObject({
      version: 2, applied: 3, notApplied: 200, omissions: 1, added: 1, modified: 1, removed: 1,
      addedLines: 1, removedLines: 2, conflictMarkers: 1,
    })
    expect(JSON.stringify([...content.nodes.values()])).not.toContain(secret)
    expect(summary.samples).toHaveLength(3)
    const notice = summarizeNotAppliedFiles(refusals)
    expect(notice).toMatchObject({ total: 200 })
    expect(notice.samples).toHaveLength(3)
    expect(formatNotAppliedFiles(notice, "client")).toContain("197 more not-applied files (expand this result)")
    expect(formatNotAppliedFiles(notice, "model")).toContain("197 more not-applied files")
    expect(formatNotAppliedFiles(notice, "model")).not.toMatch(/expand/)
    expect(formatFileSamples({ total: 5, samples: ["applied.ts", "refused.ts"] }, { kind: "mixed", audience: "client" }))
      .toBe("applied.ts, refused.ts, and 3 more files (expand this result)")
    expect(formatNotAppliedFiles(summarizeNotAppliedFiles(refusals.slice(0, 1))))
      .toBe("Not applied to the project: blocked-0 (the project changed it)")
    expect(summarizeNotAppliedFiles([{ path: "x".repeat(10_000), reason: "changed" }])).toEqual({ total: 1, samples: [] })
    expect(formatNotAppliedFiles({ total: 2851, samples: [] }, "client")).toBe("Not applied to the project: 2851 files (expand this result)")
    const largePath = { ...file, displayPath: "\"".repeat(5000) }
    const bounded = await buildMutationEvidence([{ kind: "applied", file: largePath }], content.stage)
    expect(bounded.samples).toEqual([])
    expect(bounded.applied).toBe(1)
    expect(() => Schema.decodeUnknownSync(MutationEvidenceSchema, { onExcessProperty: "error" })({ ...bounded, version: 3 })).toThrow()
  })

  test("preserves the existing retained-line limit and exact omitted counts", async () => {
    const content = memoryContent()
    const file = await buildMutationFileEvidence({
      mutationId: "many-lines", path: "a", before: { kind: "absent" },
      after: { kind: "text", text: "new\n".repeat(1500) },
    }, content.stage)
    expect(file).toMatchObject({ retainedLines: 1000, renderedLines: 1500, omittedLines: 500, addedLines: 1000, removedLines: 0 })
  })

  test("one call keeps diffs up to its file limit and stages nothing for the files past it", async () => {
    const content = memoryContent()
    const budget = createMutationDiffBudget()
    const change = (index: number) => buildMutationFileEvidence({
      mutationId: `${index}`, path: `${index}.ts`, before: { kind: "text", text: "old\n" }, after: { kind: "text", text: `new ${index}\n` },
    }, content.stage, budget)
    for (let index = 0; index < 100; index++) expect((await change(index))?.patch.kind).toBe("retained")
    const staged = content.nodes.size
    expect(await change(100)).toMatchObject({
      change: "modified", before: { bytes: 4 }, after: { bytes: 8 }, patch: { kind: "omitted", reason: "call_over_budget" }, addedLines: 0, removedLines: 0,
    })
    expect(content.nodes.size).toBe(staged)
  })

  test("one call keeps diffs up to its byte limit, a smaller diff after one that does not fit, and no diff over the bound of one", async () => {
    const content = memoryContent()
    const budget = createMutationDiffBudget()
    const add = (path: string, bytes: number) => buildMutationFileEvidence({
      mutationId: path, path, before: { kind: "absent" }, after: { kind: "text", text: path.repeat(bytes) },
    }, content.stage, budget)
    // The first file has one line over the bound. Had it spent bytes, the fifth diff of 200,000 bytes would not fit.
    expect(await add("z", 300_000)).toMatchObject({ patch: { kind: "omitted", reason: "target_over_bound" }, after: { bytes: 300_000 }, addedLines: 0 })
    const files = []
    for (const path of ["a", "b", "c", "d", "e", "f"]) files.push(await add(path, 200_000))
    files.push(await add("g", 40_000))
    expect(files.map(file => file?.patch.kind)).toEqual(["retained", "retained", "retained", "retained", "retained", "omitted", "retained"])
    expect(files[5]).toMatchObject({ patch: { reason: "call_over_budget" }, after: { bytes: 200_000 } })
    const kept = files.reduce((sum, file) => sum + (file?.patch.kind === "retained" ? file.patch.reference.bytes : 0), 0)
    expect(kept).toBeGreaterThan(1_000_000)
    expect(kept).toBeLessThanOrEqual(1024 * 1024)
  })

  test("display evidence of one call obeys the same diff limits", async () => {
    const content = memoryContent()
    const patch = (text: string) => `@@ -0,0 +1 @@\n+${text}\n`
    const files = Array.from({ length: 102 }, (_, index) => ({ path: `${index}.md`, change: "added" as const, unifiedDiff: patch(index === 0 ? "x".repeat(1024 * 1024) : `${index}`) }))
    const summary = await buildMutationDiffEvidence({ version: 1, files, omissions: [] }, "skill", content.stage)
    expect(summary).toMatchObject({ applied: 102, added: 102, retainedFiles: 100, omissions: 2 })
    const page = await readMutationEvidenceFiles(summary, 0, 128, content.read)
    if (page.kind !== "available") throw new Error("missing manifest")
    expect(page.files.flatMap(entry => entry.kind === "display" && entry.file.patch.kind === "omitted" ? [[entry.file.path, entry.file.patch.reason]] : [])).toEqual([["0.md", "target_over_bound"], ["101.md", "call_over_budget"]])
  })

  test("a manifest lists the first changed files, and its totals count every one", async () => {
    const content = memoryContent()
    const file = await changedFile(content.stage)
    const applied = (index: number, path = `/project/${index}`): MutationEvidenceEntry =>
      ({ kind: "applied", file: { ...file, path, displayPath: path, patch: { kind: "omitted", reason: "call_over_budget" }, conflictMarkers: index === 1002 } })
    const { files } = MUTATION_EVIDENCE_BUDGET
    expect((await buildMutationEvidence(Array.from({ length: files }, (_, index) => applied(index)), content.stage)).unlistedFiles).toBeUndefined()
    const summary = await buildMutationEvidence([
      { kind: "removed_directory", path: "/project/gone", displayPath: "gone", files: 2, bytes: 8 },
      ...Array.from({ length: files + 5 }, (_, index) => applied(index)),
      applied(0, "/project/gone/a"), applied(0, "/project/gone/b"),
      { kind: "not_applied", path: "blocked", reason: "the project changed it" },
      { kind: "omitted", path: "scratch", displayPath: "scratch", change: "removed", reason: "call_over_budget" },
    ], content.stage)
    expect(summary).toMatchObject({ applied: 1007, unknownChanges: 1, unlistedFiles: 8, omissions: 1008, added: 0, modified: 1007, removed: 1, conflictMarkers: 1, notApplied: 1, filesInRemovedDirectories: 2 })
    expect(summary.manifest.entries).toBe(files + 2)
    const last = await readMutationEvidenceFiles(summary, files, 128, content.read)
    if (last.kind !== "available") throw new Error("missing manifest")
    expect(last.files).toMatchObject([{ kind: "applied", file: { path: "/project/999" } }, { kind: "not_applied", path: "blocked" }])
    const read = (hash: string) => content.nodes.get(hash) ?? null
    expect(() => assertMutationEvidence(summary, read)).not.toThrow()
    expect(() => assertMutationEvidence({ ...summary, unlistedFiles: 7 }, read)).toThrow("Changed file count mismatch")
    const { unlistedFiles: _, ...unstated } = summary
    expect(() => assertMutationEvidence(unstated, read)).toThrow("Changed file count mismatch")
  })

  test("missing, corrupted and wrong-length children are unavailable, not empty", async () => {
    const content = memoryContent()
    const ref = await buildSessionContent("a".repeat(100_000), content.stage)
    const root = content.nodes.get(ref.root)
    if (root?.kind !== "index") throw new Error("expected an index")
    const first = root.children[0]
    if (!first) throw new Error("expected a child")
    const original = content.nodes.get(first.sha256)
    if (!original) throw new Error("expected a leaf")
    content.nodes.delete(first.sha256)
    expect(await readSessionContentRange(ref, 0, 5, content.read)).toEqual({ kind: "unavailable", reason: "missing" })
    content.nodes.set(first.sha256, { version: 1, kind: "text", text: "damaged" })
    expect(await readSessionContentRange(ref, 0, 5, content.read)).toEqual({ kind: "unavailable", reason: "corrupt" })
    content.nodes.set(first.sha256, original)
    const wrong = { ...root, children: root.children.map((child, index) => index === 0 ? { ...child, bytes: child.bytes + 1 } : child) }
    const hash = createHash("sha256").update(JSON.stringify(wrong)).digest("hex")
    content.nodes.set(hash, wrong)
    expect(await readSessionContentRange({ ...ref, root: hash, bytes: ref.bytes + 1 }, 0, 5, content.read))
      .toEqual({ kind: "unavailable", reason: "corrupt" })
  })
})
