import { expect, it } from "bun:test"
import { Schema } from "effect"
import { moduleMutationRefusal } from "../../../../../src/protocol/modules.js"
import { FrontendMutationSchema, RuntimeQuerySchema, runtimeQueryResultSchema, RuntimeUiPatchPayloadSchema } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"

const sessionId = "chat"
const request = { sessionId, requestId: "read" }
const target = { snapshot: "frame", repositoryId: "repo", fileId: "file" }
const add = { kind: "add", id: "draft", ...target, side: "new", line: 5, endLine: 6, body: "Check this" } as const
const decodeMutation = Schema.decodeUnknownSync(FrontendMutationSchema)
const decodeQuery = Schema.decodeUnknownSync(RuntimeQuerySchema)

it("reads only by frame and opaque IDs and returns lazy, versioned files", () => {
  const listing = { files: [{ id: "file", version: "blob", editorDirectory: "/repo", status: "added", path: "a", additions: 1, deletions: 0, binary: false }], cut: false }
  const repository = { ...listing, id: "repo", label: "Project", folders: [{ id: "folder", path: "src", files: 100 }] }
  const frame = { outdated: ["draft"], snapshot: "frame", scope: "since", checkpoint: 7, repositories: [repository], warnings: [] }
  for (const [query, value] of [
    [{ type: "reviewFiles", ...request, scope: "since" }, frame],
    [{ type: "reviewFolder", ...request, snapshot: "frame", repositoryId: "repo", folderId: "folder" }, listing],
    [{ type: "reviewPatch", ...request, ...target, whole: true }, { text: "patch", cut: true }],
  ] as const) {
    expect(Schema.encodeSync(RuntimeQuerySchema)(decodeQuery(query))).toEqual(query)
    const result = runtimeQueryResultSchema(query.type)
    for (const answer of [{ ok: true, value }, { ok: false, kind: "revision-gone", error: "Refresh" }]) {
      expect(Schema.encodeSync(result)(Schema.decodeUnknownSync(result)(answer))).toEqual(answer)
    }
  }
  expect(() => decodeQuery({ type: "reviewPatch", ...request, path: "a" })).toThrow()
  expect(() => decodeQuery({ type: "reviewFiles", ...request, scope: "HEAD" })).toThrow()
})

it("round-trips edits, conditional finish, cancellation and send, including disabled admission", () => {
  const draft = { id: "draft", revision: 1 }
  for (const fields of [
    ...([add, { ...draft, kind: "edit", body: "Edit" }, { ...draft, kind: "remove" }, { ...draft, kind: "resolve", resolved: true }] as const)
      .map(action => ({ type: "review.comment" as const, action })),
    { type: "review.finish", snapshot: "frame", checkpoint: null, files: [{ repositoryId: "repo", fileId: "file", version: "blob" }] },
    { type: "review.cancel", requestId: "read" },
    { type: "review.send", revision: 1 },
  ] as const) {
    const mutation = { ...fields, sessionId }
    expect(Schema.encodeSync(FrontendMutationSchema)(decodeMutation(mutation))).toEqual(mutation)
  }
  expect(moduleMutationRefusal({ type: "review.send" }, "Disabled")).toEqual({ ok: false, kind: "unavailable", error: "Disabled" })
  expect(() => decodeMutation({ type: "review.finish", sessionId, snapshot: "frame", checkpoint: null, files: [{ fileId: "file", repositoryId: "repo" }] })).toThrow()
})

it("accepts at most 50 lines and 8000 characters, never a client-supplied anchor", () => {
  const save = <T,>(changes: T) => decodeMutation({ type: "review.comment", sessionId, action: { ...add, ...changes } })
  expect(() => save({ endLine: 54, body: "x".repeat(8000) })).not.toThrow()
  for (const invalid of [{ line: 0 }, { line: 1.5 }, { endLine: 4 }, { endLine: 55 }, { side: "both" }, { body: " " }, { body: "x".repeat(8001) }, { path: "a" }, { quote: ["other"] }]) {
    expect(() => save(invalid)).toThrow()
  }
})

it("recovers the same whole comment view by snapshot or change without accepting a partial quote", () => {
  const snapshot = Schema.decodeUnknownSync(runtimeQueryResultSchema("reviewSnapshot"))
  const patch = Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)
  const anchor = { path: "a", side: "old", line: 1, endLine: 2, quote: ["first", "second"] } as const
  const comment = { id: "draft", repositoryId: "repo", body: "Check", revision: 1, sent: false, resolved: false, anchor }
  const view = { revision: 2, checkpoint: null, comments: [comment] }
  const answer = { snapshotPosition: 3, view }
  const change = { kind: "review.changed", view } as const
  expect(snapshot(answer)).toEqual(answer)
  expect(patch(change)).toEqual(change)
  expect(() => patch({ ...change, view: { ...view, comments: [{ ...comment, anchor: { ...anchor, quote: ["first"] } }] } })).toThrow()
})
