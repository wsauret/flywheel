import { expect, test } from "bun:test"
import { acrossLanes } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { createReviewClient, type ReviewTransport } from "../../../../../src/protocol/modules/review/client.js"
import type { ReviewFrame, ReviewPatch, ReviewResult, ReviewScope, ReviewViewState } from "../../../../../src/protocol/modules/review/index.js"
import { takeTimers } from "../../../../helpers/fake-clock.js"
import { brokenReadingRule, shownOfHeld } from "../../../../helpers/reading-orders.js"

const ok = <T>(value: T) => ({ ok: true, value } as const)
const frame = (snapshot: string, scope: ReviewScope = "all"): ReviewFrame => ({
  snapshot, scope, checkpoint: 3, repositories: [], warnings: [],
})
const view = (revision: number): ReviewViewState => ({ revision, comments: [], checkpoint: 3 })

function make(overrides: Partial<ReviewTransport> = {}) {
  return createReviewClient({
    files: async ({ scope }) => ok(frame("first", scope)),
    cancel: async () => {},
    folder: async () => ok({ files: [], cut: false }),
    patch: async () => ok({ text: "", cut: false }),
    send: async () => ok(view(2)),
    finish: async () => ok(view(2)),
    comment: async () => ok(view(2)),
    ...overrides,
  }, () => {})
}

test("opening after Review was off restores drafts even when the disabled cursor answered empty", async () => {
  const client = make({ snapshot: async () => view(7) })
  await client.open("chat")
  expect(client.state().view).toEqual(view(7))
  client.receive(view(8))
  await client.refresh()
  expect(client.state().view).toEqual(view(8))
})

test("scope changes hold the last frame, survive lane drops and retry only the chosen scope", async () => {
  expect(await brokenReadingRule(runtime => {
    const client = make({
      retryRead: (attempt, signal) => acrossLanes(runtime.client, attempt, signal),
      files: ({ scope }) => runtime.read(scope === "since" ? "B" : "A", ({ text }) => ok(frame(text, scope))),
    })
    let opened = false
    return {
      choose(scope) {
        if (opened) void client.refresh(scope === "A" ? "all" : "since")
        else void client.open("chat")
        opened = true
      },
      retry() { void client.refresh() },
      shown: () => shownOfHeld(client.state().reading, value => value.snapshot),
      dispose: () => client.close(),
    }
  })).toBeUndefined()
})

test("jumping past 50 files reads only the settled file, once; closed views do no work", async () => {
  using timers = takeTimers()
  const requests: string[] = []
  const client = make({
    files: async () => { requests.push("files"); return ok(frame("f")) },
    patch: async ({ fileId }) => { requests.push(fileId); return ok({ text: fileId, cut: false }) },
  })
  await client.open("a")
  for (let i = 0; i < 50; i++) {
    void client.patch("repo", String(i))
    client.cancelPatch("repo", String(i))
  }
  const final = client.patch("repo", "last")
  await timers.advance(149)
  expect(requests).toEqual(["files"])
  const again = client.patch("repo", "last")
  await timers.advance(1)
  expect(requests).toEqual(["files", "last"])
  expect(await final).toEqual(ok({ text: "last", cut: false }))
  expect(await again).toEqual(await final)
  client.close()
  await client.refresh()
  expect((await client.patch("repo", "last")).ok).toBe(false)
  expect(requests).toHaveLength(2)
})

test("four active patches share slots across repositories, cancel by request and discard late replies", async () => {
  using timers = takeTimers()
  const canceled: string[] = []
  const wholeFiles: string[] = []
  const active = new Map<string, ReturnType<typeof Promise.withResolvers<ReviewResult<ReviewPatch>>>>()
  const client = make({
    patch: ({ repositoryId, requestId, whole }) => {
      const pending = Promise.withResolvers<ReviewResult<ReviewPatch>>()
      active.set(requestId, pending)
      if (whole) wholeFiles.push(repositoryId)
      return pending.promise
    },
    cancel: async ({ requestId }) => { canceled.push(requestId) },
  })
  await client.open("chat")
  const first = client.patch("first", "file")
  for (let i = 0; i < 5; i++) void client.patch(String(i), "file", true)
  await timers.advance(150)
  expect(active.size).toBe(4)
  expect(wholeFiles).toEqual(["0", "1", "2"])
  client.cancelPatch("first", "file")
  const [id, pending] = [...active][0]!
  expect(canceled).toEqual([id])
  pending.resolve(ok({ text: "late", cut: false }))
  await timers.advance(0)
  expect((await first).ok).toBe(false)
  expect(active.size).toBe(5)
  client.close()
  expect(canceled).toEqual([...active.keys()])
  for (const request of active.values()) request.resolve(ok({ text: "", cut: false }))
  await timers.advance(500)
  expect(active.size).toBe(5)
})

test("switching sessions cancels folders and ignores mutation replies from a previous opening", async () => {
  const send = Promise.withResolvers<ReviewResult<ReviewViewState>>()
  const folder = Promise.withResolvers<ReviewResult<{ files: []; cut: boolean }>>()
  const canceled: string[] = []
  const client = make({
    send: () => send.promise,
    folder: () => folder.promise,
    cancel: async ({ sessionId }) => { canceled.push(sessionId) },
  })
  await client.open("a")
  client.receive(view(4))
  const sending = client.send()
  const listing = client.folder("repo", "folder")
  await client.open("b")
  expect(canceled).toEqual(["a"])
  expect(client.state().view).toBeNull()
  await client.open("a")
  send.resolve(ok(view(5)))
  folder.resolve(ok({ files: [], cut: false }))
  expect((await sending).ok).toBe(false)
  expect((await listing).ok).toBe(false)
  expect(client.state().view).toBeNull()
  client.close()
})

test("Finish uses only displayed versions and checkpoint; an older mutation reply cannot replace a newer push", async () => {
  const sent: number[] = []
  const finished: Parameters<ReviewTransport["finish"]>[0][] = []
  const client = make({
    finish: async request => { finished.push(request); return ok(view(5)) },
    send: async ({ revision }) => { sent.push(revision); return ok(view(7)) },
  })
  await client.open("a")
  const files = [{ repositoryId: "repo", fileId: "f", version: "seen" }]
  const refreshing = client.refresh()
  expect(client.state().frame?.snapshot).toBe("first")
  expect((await client.finish(files)).ok).toBe(false)
  await refreshing
  const finishing = client.finish(files)
  client.receive(view(6))
  await finishing
  client.receive(view(4))
  await client.send()
  expect(finished).toEqual([{ sessionId: "a", snapshot: "first", checkpoint: 3, files }])
  expect(sent).toEqual([6])
  expect(client.state().view?.revision).toBe(7)
  client.close()
})

test("the runtime picks the first scope; retry keeps that scope without publishing stale line comments", async () => {
  const scopes: string[] = []
  const comments: string[] = []
  const client = make({
    files: async request => {
      scopes.push("scope" in request ? String(request.scope) : "default")
      if (scopes.length === 2) return { ok: false, kind: "failed", error: "unavailable" }
      return ok(frame(String(scopes.length), "since"))
    },
    comment: async ({ action }) => { comments.push(action.id); return ok(view(2)) },
  })
  await client.open("chat")
  await client.refresh()
  expect(client.state().error).toBe("unavailable")
  expect(client.state().frame?.snapshot).toBe("1")
  await client.refresh()
  const add = { kind: "add", id: "comment", repositoryId: "repo", fileId: "file", side: "new", line: 1, endLine: 2, body: "change this" } as const
  expect((await client.comment({ ...add, snapshot: "1" })).ok).toBe(false)
  expect((await client.comment({ ...add, snapshot: "3" })).ok).toBe(true)
  expect(comments).toEqual(["comment"])
  expect(scopes).toEqual(["default", "since", "since"])
  client.close()
})
