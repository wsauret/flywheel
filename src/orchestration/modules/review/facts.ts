import { Schema } from "effect"
import { createFactParser, defineFact, factTypes } from "../../../infra/substrate/facts/event-registry.js"
import { StoredAttachmentSchema } from "../../../infra/substrate/stored-images.js"
import type { AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { ReviewCommentSchema } from "../../../protocol/modules/review/index.js"
import { prepareSessionFactAppend } from "../../session/persistence/session-fact-writer.js"

const actor = Schema.Literal("flywheel")
const id = Schema.NonEmptyString
/** One run of commits that the session made or pushed, or a checkout where it works. */
const source = Schema.Struct({
  id, ownerSessionId: id, actorSessionId: id, repositoryId: id, label: Schema.String,
  commonDir: id, checkout: id, start: id, upstream: id, head: id,
  commits: Schema.Array(id),
  /** The commits are on a line that others build on, so they never change. */
  published: Schema.Boolean,
  /** The commits are on a remote branch that the session can still rewrite. */
  pushed: Schema.optionalKey(Schema.Boolean),
  /** Another session can have made the commits as well. */
  shared: Schema.optionalKey(Schema.Boolean),
  /** The sources whose commits this one has now. */
  replaces: Schema.optionalKey(Schema.Array(id)),
  /** Only in the facts of development builds before the first release with Review. */
  branch: Schema.optionalKey(id),
})
/** The pushes of the chat are among its sources: all of them, or those since the time `since`, in milliseconds. */
const coverage = Schema.Struct({ since: Schema.optionalKey(Schema.Number) })
const file = Schema.Struct({ repositoryId: id, path: id, version: id, upstream: id })
/** Absent for a repository whose point an earlier build found too large to keep with the fact. */
const point = Schema.Struct({
  repositoryId: id, tip: id, base: id, reviewed: id, settled: Schema.Array(id), extends: Schema.Boolean,
  /** Only in the facts of development builds before the first release with Review. */
  omitted: Schema.optionalKey(Schema.Array(id)),
})
// Development builds before the first release with Review recorded these three types to say what Review left out. They must still parse.
const unclaimedCheckout = Schema.Struct({ id, commonDir: id, checkout: id, start: id })
const unclaimedCommits = Schema.Struct({ commonDir: id, checkout: id, commits: Schema.NonEmptyArray(id) })
const { anchor, body, revision } = ReviewCommentSchema.fields

export const ReviewFactSchemas = [
  defineFact({ type: "review.source.recorded", version: 1, actor, payload: source }),
  defineFact({ type: "review.filled", version: 1, actor, payload: coverage }),
  defineFact({ type: "review.warning.recorded", version: 1, actor, payload: Schema.Struct({ warning: Schema.NonEmptyString }) }),
  defineFact({ type: "review.checkout.unclaimed", version: 1, actor, payload: unclaimedCheckout }),
  defineFact({ type: "review.commits.unclaimed", version: 1, actor, payload: unclaimedCommits }),
  defineFact({ type: "review.finished", version: 1, actor, payload: Schema.Struct({ files: Schema.Array(file), packs: Schema.Array(StoredAttachmentSchema), points: Schema.optionalKey(Schema.Array(point)) }) }),
  defineFact({ type: "review.comment.added", version: 1, actor, payload: Schema.Struct({ id, repositoryId: id, anchor, body }) }),
  defineFact({ type: "review.comment.edited", version: 1, actor, payload: Schema.Struct({ id, body }) }),
  defineFact({ type: "review.comment.removed", version: 1, actor, payload: Schema.Struct({ id }) }),
  defineFact({ type: "review.comment.resolved", version: 1, actor, payload: Schema.Struct({ id, resolved: Schema.Boolean }) }),
  defineFact({ type: "review.sent", version: 1, actor, payload: Schema.Struct({ drafts: Schema.Array(Schema.Struct({ id, revision })) }) }),
] as const

export const reviewFactTypes = factTypes(ReviewFactSchemas)
type ReviewFact = (typeof ReviewFactSchemas)[number]["Type"]
export const parseReviewFact = createFactParser(ReviewFactSchemas)<ReviewFact>
export type ReviewChange = {
  [Type in ReviewFact["type"]]: Pick<Extract<ReviewFact, { type: Type }>, "type" | "payload">
}[ReviewFact["type"]]

export type ReviewSource = Extract<ReviewChange, { type: "review.source.recorded" }>["payload"] & {
  /** Another session worked in the checkout too, so its uncommitted edits can be anybody's. A reader sets this. */
  readonly othersWorked?: boolean
}

/** Validate a single transition at the installed session history boundary before it enters the store. */
export async function recordReview(writer: Pick<AsyncEventWriter, "append">, sessionId: string, change: ReviewChange): Promise<void> {
  await writer.append(prepareSessionFactAppend(sessionId, { ...change, actor: "flywheel", version: 1 }))
}

/** The checkout that a source is of. A source after the first one of a checkout also names where it starts. */
export const generationOf = (of: Pick<ReviewSource, "id">): string => of.id.split(":")[0] ?? of.id

/** Records sources, and with `filled` which pushes of a chat are among them, in one commit. */
export async function recordSources(writer: Pick<AsyncEventWriter, "appendBatch">, sources: readonly ReviewSource[], filled?: { readonly sessionId: string; readonly since?: number }): Promise<void> {
  const { sessionId, ...covered } = filled ?? {}
  const facts = [
    ...sources.map(payload => prepareSessionFactAppend(payload.ownerSessionId, { type: "review.source.recorded", version: 1, actor: "flywheel", payload })),
    ...(sessionId === undefined ? [] : [prepareSessionFactAppend(sessionId, { type: "review.filled", version: 1, actor: "flywheel", payload: covered })]),
  ]
  if (facts.length) await writer.appendBatch(facts)
}
