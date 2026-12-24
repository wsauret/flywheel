import { describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { FileReadLedger, FileReadsSchema, lineRangeOfByteSpans } from "../../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js"

const text = (value: string) => Buffer.from(value, "utf8")
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

describe("file read ledger", () => {
  it("maps byte spans to the lines they touch", () => {
    const bytes = text("one\ntwo\nthree\nfour\n")
    expect(lineRangeOfByteSpans(bytes, [{ start: 4, end: 7 }])).toEqual({ start: 2, end: 2 })
    expect(lineRangeOfByteSpans(bytes, [{ start: 4, end: 14 }])).toEqual({ start: 2, end: 3 })
    expect(lineRangeOfByteSpans(bytes, [{ start: 8, end: 8 }])).toEqual({ start: 3, end: 3 })
    expect(lineRangeOfByteSpans(bytes, [{ start: bytes.length, end: bytes.length }])).toEqual({ start: 5, end: 5 })
    expect(lineRangeOfByteSpans(bytes, [])).toBeUndefined()
  })

  it("treats search matches as seen lines without a content hash", () => {
    const ledger = new FileReadLedger()
    const content = text("a\nb\nc\n")
    ledger.recordSeen("/repo/a", [{ start: 2, end: 2 }], 5)
    expect(ledger.staleness("/repo/a", content, { start: 2, end: 2 })).toBeUndefined()
    expect(ledger.staleness("/repo/a", text("changed"), { start: 2, end: 2 })).toBeUndefined()
    expect(ledger.staleness("/repo/a", content, { start: 1, end: 1 })).toEqual({ kind: "uncovered", lines: { start: 1, end: 1 } })
  })

  it("tracks coverage and version changes from first read through publication and deletion", () => {
    const ledger = new FileReadLedger()
    const before = text("a\nb\nc")
    const after = text("a\nb\nC")
    expect(ledger.staleness("/repo/a", before)).toEqual({ kind: "unread" })
    ledger.recordRead("/repo/a", hash(before), "full", 1)
    expect(ledger.staleness("/repo/a", before, { start: 1, end: 3 })).toBeUndefined()
    ledger.recordRead("/repo/a", hash(after), [{ start: 1, end: 1 }], 2)
    expect(ledger.staleness("/repo/a", after, { start: 1, end: 1 })).toBeUndefined()
    expect(ledger.staleness("/repo/a", after, { start: 2, end: 2 })).toEqual({ kind: "uncovered", lines: { start: 2, end: 2 } })
    ledger.recordRead("/repo/a", hash(after), [{ start: 2, end: 3 }], 3)
    expect(ledger.staleness("/repo/a", after, { start: 1, end: 3 })).toBeUndefined()
    expect(ledger.staleness("/repo/a", before)).toEqual({ kind: "changed", sincePosition: 3 })
    ledger.recordPublished("/repo/a", before, 4)
    expect(ledger.staleness("/repo/a", after)).toEqual({ kind: "changed", sincePosition: 4 })
    expect(ledger.staleness("/repo/a", before, { start: 1, end: 3 })).toBeUndefined()
    ledger.forget("/repo/a")
    expect(ledger.staleness("/repo/a", before)).toEqual({ kind: "unread" })
  })

  it("a ledger that starts from the stored records of another one keeps their versions, coverage and positions", () => {
    const ledger = new FileReadLedger()
    const partial = text("a\nb\nc\n")
    ledger.recordPublished("/repo/a", "seen", 4)
    ledger.recordSeen("/repo/b", [{ start: 1, end: 1 }], 5)
    ledger.recordRead("/repo/c", hash(partial), [{ start: 1, end: 1 }], 6)
    const continued = new FileReadLedger(Schema.decodeUnknownSync(Schema.fromJsonString(FileReadsSchema))(JSON.stringify([...ledger.records])))
    expect(continued.versionStaleness("/repo/a", "seen")).toBeUndefined()
    expect(continued.versionStaleness("/repo/a", "changed since")).toBe("changed")
    expect(continued.versionStaleness("/repo/b", "matched")).toBe("unread")
    expect(continued.staleness("/repo/c", partial, { start: 1, end: 1 })).toBeUndefined()
    expect(continued.staleness("/repo/c", partial, { start: 3, end: 3 })).toEqual({ kind: "uncovered", lines: { start: 3, end: 3 } })
    expect(continued.staleness("/repo/c", text("other"))).toEqual({ kind: "changed", sincePosition: 6 })
  })
})
