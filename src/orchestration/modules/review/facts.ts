import { Schema } from "effect"
import { createFactParser, defineFact, factTypes } from "../../../infra/substrate/facts/event-registry.js"
import { StoredAttachmentSchema } from "../../../infra/substrate/stored-images.js"
import type { AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { ReviewCommentSchema } from "../../../protocol/modules/review/index.js"
import { prepareSessionFactAppend } from "../../session/persistence/session-fact-writer.js"

const actor = Schema.Literal("flywheel")
const id = Schema.NonEmptyString
const source = Schema.Struct({
  id, ownerSessionId: id, actorSessionId: id, repositoryId: id, label: Schema.String,
  commonDir: id, checkout: id, branch: id, start: id, upstream: id, head: id,
  commits: Schema.Array(id), published: Schema.Boolean,
})
const file = Schema.Struct({ repositoryId: id, path: id, version: id, upstream: id })
/** Absent for a repository whose point an earlier build found too large to keep with the fact. */
const point = Schema.Struct({
  repositoryId: id, tip: id, base: id, reviewed: id, settled: Schema.Array(id), omitted: Schema.Array(id), extends: Schema.Boolean,
})
const unclaimedCheckout = Schema.Struct({ id, commonDir: id, checkout: id, start: id })
const unclaimedCommits = Schema.Struct({ commonDir: id, checkout: id, commits: Schema.NonEmptyArray(id) })
const { anchor, body, revision } = ReviewCommentSchema.fields

export const ReviewFactSchemas = [
  defineFact({ type: "review.source.recorded", version: 1, actor, payload: source }),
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

/** Validate a single transition at the installed session history boundary before it enters the store. */
export async function recordReview(writer: Pick<AsyncEventWriter, "append">, sessionId: string, change: ReviewChange): Promise<void> {
  await writer.append(prepareSessionFactAppend(sessionId, { ...change, actor: "flywheel", version: 1 }))
}

/** Retire a shared checkout, and keep it as one that nobody owns in the same commit. */
export async function retireSharedSource(writer: AsyncEventWriter, value: typeof source.Type): Promise<void> {
  const { commonDir, checkout, head: start } = value
  await writer.appendBatch([
    prepareSessionFactAppend(value.ownerSessionId, { type: "review.source.recorded", version: 1, actor: "flywheel", payload: { ...value, published: true } }),
    prepareSessionFactAppend(value.ownerSessionId, { type: "review.checkout.unclaimed", version: 1, actor: "flywheel", payload: { id: generationOf(value), commonDir, checkout, start } }),
  ])
}

/** The id of a source after its first publication also names where the next segment starts. */
export const generationOf = (value: Pick<typeof source.Type, "id">): string => value.id.split(":")[0] ?? value.id

/** A generation keeps its id through publication. A later checkout gets a different id. */
export async function recordSource(writer: Pick<AsyncEventWriter, "append">, sessionId: string, value: typeof source.Type | string): Promise<void> {
  if (typeof value !== "string" && value.ownerSessionId !== sessionId) throw new Error("The checkout belongs to another session.")
  await recordReview(writer, sessionId, typeof value === "string"
    ? { type: "review.warning.recorded", payload: { warning: value } }
    : { type: "review.source.recorded", payload: value })
}
