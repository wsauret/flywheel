import { Schema } from "effect"
import { exactStruct } from "../../../infra/guards/exact-struct.js"
import type { ChangedFile, NewFolder } from "../../git/diff/tree-model.js"
import { defineProtocolDomain, defineProtocolModule, defineProtocolMutation, defineProtocolQuery } from "../../protocol-module.js"
import { QUOTE_LINES_MAX, type ReviewAnchor } from "./anchors.js"

export const REVIEW_SURFACE = "review"

const id = Schema.NonEmptyString
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const checkpoint = Schema.NullOr(count)
const scope = Schema.Literals(["all", "since"])
export type ReviewScope = typeof scope.Type

const body = Schema.NonEmptyString.check(Schema.isMaxLength(8000), Schema.isPattern(/\S/))
const lineNumber = Schema.Int.check(Schema.isGreaterThan(0))
const span = { side: Schema.Literals(["old", "new"]), line: lineNumber, endLine: lineNumber }

/** Only the host supplies the path and quote. History and client snapshots share this codec. */
const ReviewAnchorSchema: Schema.Codec<ReviewAnchor> = Schema.Struct({
  path: Schema.NonEmptyString,
  ...span,
  quote: Schema.Array(Schema.String).check(Schema.isNonEmpty(), Schema.isMaxLength(QUOTE_LINES_MAX)),
}).check(Schema.makeFilter(({ line, endLine, quote }) => quote.length === endLine - line + 1))

export const ReviewCommentSchema = Schema.Struct({
  id, repositoryId: id, anchor: ReviewAnchorSchema, body, sent: Schema.Boolean, resolved: Schema.Boolean, revision: count,
})
export type ReviewComment = typeof ReviewCommentSchema.Type

const view = Schema.Struct({ revision: count, checkpoint, comments: Schema.Array(ReviewCommentSchema) })
export type ReviewViewState = typeof view.Type

/** A cursor follows durable comments and the checkpoint, never the Git frame of an open client. */
export const reviewDomain = defineProtocolDomain({
  domain: "review_view",
  scope: "session",
  delivery: "durable-resnapshot",
  content: "whole-value",
  snapshot: {
    query: "reviewSnapshot",
    result: Schema.Struct({ snapshotPosition: Schema.Number, view: Schema.NullOr(view) }),
    deadline: "control",
  },
  patch: Schema.Struct({ kind: Schema.Literal("review.changed"), view }),
  view: { snapshot: snapshot => snapshot.view, patch: payload => payload.view },
})

/** The id follows the file across scopes. The version identifies its resulting contents and mode, or deletion. */
export type ReviewFile = ChangedFile & { readonly id: string; readonly version: string; readonly base?: string; readonly editorDirectory?: string; readonly generated?: boolean }
const file: Schema.Codec<ReviewFile> = Schema.Struct({
  id,
  version: id,
  base: Schema.optionalKey(id),
  editorDirectory: Schema.optionalKey(id),
  path: Schema.NonEmptyString,
  previous: Schema.optionalKey(Schema.NonEmptyString),
  status: Schema.Literals(["added", "modified", "deleted", "renamed", "copied", "typechange"]),
  additions: count,
  deletions: count,
  binary: Schema.Boolean,
  generated: Schema.optionalKey(Schema.Boolean),
})
const folder = Schema.Struct({ files: Schema.Array(file), cut: Schema.Boolean })
export type ReviewFolder = typeof folder.Type
const lazyFolder: Schema.Codec<NewFolder & { readonly id: string }> = Schema.Struct({ id, path: Schema.NonEmptyString, files: count })
const repository = Schema.Struct({ id, label: Schema.String, ...folder.fields, folders: Schema.Array(lazyFolder) })
export type ReviewRepository = typeof repository.Type

const frame = Schema.Struct({ snapshot: id, outdated: Schema.optionalKey(Schema.Array(id)), scope, checkpoint, repositories: Schema.Array(repository), warnings: Schema.Array(Schema.String) })
export type ReviewFrame = typeof frame.Type
const patch = Schema.Struct({ text: Schema.String, cut: Schema.Boolean })
export type ReviewPatch = typeof patch.Type

const failure = Schema.Struct({
  ok: Schema.Literal(false),
  kind: Schema.Literals(["unavailable", "not-a-repository", "revision-gone", "stale", "failed"]),
  error: Schema.String,
})
export type ReviewResult<T> = { readonly ok: true; readonly value: T } | typeof failure.Type
function result<T>(value: Schema.Codec<T>): Schema.Codec<ReviewResult<T>> {
  return Schema.Union([Schema.Struct({ ok: Schema.Literal(true), value }), failure])
}

const session = { sessionId: id }
const read = { ...session, requestId: id }
const location = { snapshot: id, repositoryId: id }
const target = { ...location, fileId: id }
const filesInput = { ...read, scope: Schema.optionalKey(scope) }
const folderInput = { ...read, ...location, folderId: id }
const patchInput = { ...read, ...target, whole: Schema.optionalKey(Schema.Boolean) }
const finishInput = {
  ...session, snapshot: id, checkpoint,
  files: Schema.Array(exactStruct(Schema.Struct({ repositoryId: id, fileId: id, version: id }))),
}
export type ReviewFilesRequest = Schema.Struct.Type<typeof filesInput>
export type ReviewFolderRequest = Schema.Struct.Type<typeof folderInput>
export type ReviewPatchRequest = Schema.Struct.Type<typeof patchInput>
export type ReviewFinishRequest = Schema.Struct.Type<typeof finishInput>

const existing = { id, revision: count }
const action = Schema.Union([
  exactStruct(Schema.Struct({ kind: Schema.Literal("add"), id, ...target, ...span, body }))
    .check(Schema.makeFilter(({ line, endLine }) => endLine >= line && endLine - line < QUOTE_LINES_MAX)),
  exactStruct(Schema.Struct({ kind: Schema.Literal("edit"), ...existing, body })),
  exactStruct(Schema.Struct({ kind: Schema.Literal("remove"), ...existing })),
  exactStruct(Schema.Struct({ kind: Schema.Literal("resolve"), ...existing, resolved: Schema.Boolean })),
])
export type ReviewAction = typeof action.Type

const change = {
  requestSchema: exactStruct,
  result: result(view),
  refuse: (error: string): ReviewResult<ReviewViewState> => ({ ok: false, kind: "unavailable", error }),
}
const cancelled = Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })])

/** Git reads use opaque frame handles. Only Finish advances the checkpoint, for the supplied versions. */
export const reviewProtocol = defineProtocolModule({
  id: "review",
  domains: [reviewDomain],
  queries: [
    defineProtocolQuery({ query: "reviewFiles", input: filesInput, result: result(frame), deadline: "output" }),
    defineProtocolQuery({ query: "reviewFolder", input: folderInput, result: result(folder), deadline: "output" }),
    defineProtocolQuery({ query: "reviewPatch", input: patchInput, result: result(patch), deadline: "output" }),
  ],
  mutations: [
    defineProtocolMutation({ type: "review.cancel", fields: read, result: cancelled, requestSchema: exactStruct }),
    defineProtocolMutation({ type: "review.finish", fields: finishInput, ...change }),
    defineProtocolMutation({ type: "review.comment", fields: { ...session, action }, ...change }),
    defineProtocolMutation({ type: "review.send", fields: { ...session, revision: count }, asker: "person", ...change }),
  ],
})
