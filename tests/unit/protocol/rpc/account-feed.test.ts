import { describe, expect, test } from "bun:test"
import { ACCOUNT_FEED_LINE_MAX_BYTES, createAccountFeedLineReader, encodeAccountFeedLine, type AccountFeedChat, type AccountFeedLine } from "../../../../src/protocol/rpc/account-feed.js"

const encoder = new TextEncoder()
const chat: AccountFeedChat = { id: "c1", title: "Fix the build", lastActiveAt: 10, active: true, working: false, unread: false }
const project = { id: "p1", root: "/work/alpha", label: "alpha", lastUsedAt: 5, state: { kind: "held", by: "dev" }, attended: true, chats: { kind: "listed" } } as const

describe("account feed lines", () => {
  test("every line kind crosses split and coalesced reads whole and in order", () => {
    const lines: AccountFeedLine[] = [
      { kind: "project", project },
      { kind: "ready" },
      { kind: "chat", project: "p1", chat: { ...chat, shortTitle: "Build", step: "Run tests", error: true, question: { openedAt: 3, line: "Which one?" }, stopped: { ending: { kind: "failed", failure: "api_error" }, stoppedAt: 9, stopKey: "stop:4" }, announcedStop: "stop:4",
        diffStats: { added: 1, modified: 2, removed: 3 }, usage: { totalsUpdating: true, totalCost: 1.25, totalBilledCost: 0.5, priceUnavailable: false, totalTokens: 500, contextPercent: 12, durationMs: 9000 } } },
      { kind: "chat.removed", project: "p1", chat: "c1" },
      { kind: "project", project: { ...project, state: { kind: "failed", error: "could not start" }, chats: { kind: "unreadable", reason: "a newer release" } } },
      { kind: "project", project: { ...project, state: { kind: "starting", error: "could not start" } } },
      { kind: "project.removed", project: "p1" },
    ]
    const wire = encoder.encode(lines.map(encodeAccountFeedLine).join(""))
    const reader = createAccountFeedLineReader()
    const read: AccountFeedLine[] = []
    for (let at = 0; at < wire.length; at += 37) {
      const result = reader.push(wire.subarray(at, at + 37))
      expect(result.kind).toBe("lines")
      read.push(...result.lines)
    }
    expect(read).toEqual(lines)
    expect(createAccountFeedLineReader().push(wire).lines).toEqual(lines)
  })

  // The label editor sets no limit (PI-INTERACTION-282).
  test.each([
    ["longer than any other text of a row", `${"keep ".repeat(60)}FINAL`],
    ["longer than a line, cut inside a character", `x${"\u{1F600}".repeat(50_000)}FINAL`],
    ["longer than a line, each character escaped", `${"\u0001".repeat(50_000)}FINAL`],
  ])("a title %s crosses whole in lines inside the bound", (_name, title) => {
    const lines: AccountFeedLine[] = [
      { kind: "chat", project: "p1", chat: { ...chat, title, step: "\u0001".repeat(300), shortTitle: "\u0001".repeat(300), question: { openedAt: 1, line: "\u0001".repeat(300) }, stopped: { ending: { kind: "completed" }, firstLine: "\u0001".repeat(300), stoppedAt: 1, stopKey: "s" } } },
      { kind: "chat", project: "p1", chat: { ...chat, id: "c2" } },
    ]
    const wire = lines.map(encodeAccountFeedLine).join("")
    for (const line of wire.split("\n")) expect(encoder.encode(line).length).toBeLessThan(ACCOUNT_FEED_LINE_MAX_BYTES)
    const bytes = encoder.encode(wire)
    expect(createAccountFeedLineReader().push(bytes).lines).toEqual(lines)
    const split = createAccountFeedLineReader()
    const read: AccountFeedLine[] = []
    for (let at = 0; at < bytes.length; at += 4_099) read.push(...split.push(bytes.subarray(at, at + 4_099)).lines)
    expect(read).toEqual(lines)
  })

  test("a long step stays inside the line bound without losing the chat", () => {
    const line = encodeAccountFeedLine({ kind: "chat", project: "p1", chat: { ...chat, working: true, step: "Build ".repeat(10_000) } })
    const bytes = encoder.encode(line)
    expect(bytes.length).toBeLessThan(ACCOUNT_FEED_LINE_MAX_BYTES)
    expect(createAccountFeedLineReader().push(bytes).lines[0]).toMatchObject({ chat: { id: "c1", step: expect.stringContaining("Build") } })
  })

  test("the longest project row stays inside the line bound", () => {
    const root = `/${"\u0001".repeat(4_095)}`
    for (const kind of ["failed", "starting"] as const) {
      const longest = encodeAccountFeedLine({ kind: "project", project: { ...project, root, label: "\u0001".repeat(4_095), state: { kind, error: "\u0001".repeat(9_000) }, chats: { kind: "unreadable", reason: "\u0001".repeat(9_000) } } })
      expect(encoder.encode(longest).length).toBeLessThan(ACCOUNT_FEED_LINE_MAX_BYTES)
    }
  })

  test("passes over a kind that this build does not know and fails on a refusal, a malformed row, and an endless line", () => {
    const known = encodeAccountFeedLine({ kind: "ready" })
    expect(createAccountFeedLineReader().push(encoder.encode(`{"flywheel":"account.feed","kind":"weather","sun":true}\n${known}`))).toEqual({ kind: "lines", lines: [{ kind: "ready" }] })
    const refused = createAccountFeedLineReader()
    expect(refused.push(encoder.encode(`${known}{"flywheel":"account.attach.failed","error":"no projects"}\n${known}`))).toEqual({ kind: "failed", error: "no projects", lines: [{ kind: "ready" }] })
    expect(refused.push(encoder.encode(known))).toEqual({ kind: "failed", error: "no projects", lines: [] })
    expect(createAccountFeedLineReader().push(encoder.encode('{"flywheel":"account.feed","kind":"chat","project":"p1","chat":{"id":4}}\n')).kind).toBe("failed")
    expect(createAccountFeedLineReader().push(encoder.encode('{"flywheel":"account.feed","kind":"chat.title","text":4}\n')).kind).toBe("failed")
    expect(createAccountFeedLineReader().push(new Uint8Array(ACCOUNT_FEED_LINE_MAX_BYTES + 1).fill(65)).kind).toBe("failed")
  })
})
