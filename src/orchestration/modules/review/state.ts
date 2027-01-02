import { createKeyedLanes } from "../../../infra/async/ordered-lane.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import type { ReviewAnchor } from "../../../protocol/modules/review/anchors.js"
import type { ReviewAction, ReviewComment, ReviewFinishRequest, ReviewResult, ReviewViewState } from "../../../protocol/modules/review/index.js"
import type { ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import { parseReviewFact, recordReview, reviewFactTypes, type ReviewChange } from "./facts.js"
import { afterReview, NOTHING_REVIEWED, type Checkpoint, type FinishedReview } from "./git/checkpoint.js"
import type { ReviewSource } from "./ownership.js"
import { deliverDrafts } from "./send.js"
import type { Unclaimed } from "./unclaimed.js"

interface ReviewHistory extends Pick<Checkpoint, "reviewed" | "points"> {
  readonly sources: readonly ReviewSource[]
  readonly warnings: readonly string[]
  /** Where this session may have worked without owning the checkout. What of it Review leaves out is read from Git. */
  readonly unclaimed: Unclaimed
  readonly view: ReviewViewState
  /** A delayed retry of Add must not recreate a removed comment. */
  readonly removed: ReadonlySet<string>
}

/** Development builds of 2027-01-01 recorded this sentence without what it was about, and mostly when nothing was left
 *  out. `unclaimed` holds that now. */
const RETIRED_WARNING = "Some Git changes could not be isolated to this session."

function advance(history: ReviewHistory, event: StoredFact): ReviewHistory {
  const fact = parseProjectionFact(event, parseReviewFact)
  const { view, sources, warnings, unclaimed } = history
  const revision = view.revision + 1
  const withComments = (comments: readonly ReviewComment[]) => ({ ...history, view: { ...view, revision, comments } })
  switch (fact.type) {
    case "review.source.recorded": {
      const updated = new Map(sources.map(source => [source.id, source]))
      updated.set(fact.payload.id, fact.payload)
      return { ...history, sources: [...updated.values()] }
    }
    case "review.warning.recorded":
      return fact.payload.warning === RETIRED_WARNING || warnings.includes(fact.payload.warning) ? history : { ...history, warnings: [...warnings, fact.payload.warning] }
    case "review.checkout.unclaimed":
      return { ...history, unclaimed: { ...unclaimed, checkouts: [...unclaimed.checkouts.filter(({ id }) => id !== fact.payload.id), fact.payload] } }
    case "review.commits.unclaimed":
      return { ...history, unclaimed: { ...unclaimed, commits: [...unclaimed.commits, fact.payload] } }
    case "review.finished":
      return { ...history, ...afterReview(history, fact.payload), unclaimed: { ...unclaimed, finished: unclaimed.commits.length }, view: { ...view, revision, checkpoint: revision } }
    case "review.comment.added":
      return withComments([...view.comments, { ...fact.payload, revision, sent: false, resolved: false }])
    case "review.comment.edited":
    case "review.comment.resolved":
      return withComments(view.comments.map(comment => comment.id === fact.payload.id ? { ...comment, ...fact.payload, revision } : comment))
    case "review.comment.removed":
      return { ...withComments(view.comments.filter(comment => comment.id !== fact.payload.id)), removed: new Set(history.removed).add(fact.payload.id) }
    case "review.sent": {
      const sent = new Map(fact.payload.drafts.map(draft => [draft.id, draft.revision]))
      return withComments(view.comments.map(comment => sent.get(comment.id) === comment.revision ? { ...comment, revision, sent: true } : comment))
    }
  }
}

/** Only the owning session aggregate carries these facts. Forks copy the conversation, not this history. */
export function heldReview(reader: AsyncEventStateReadSurface, sessionId: string) {
  const key = `review:${sessionId}`
  return heldProjection(reader, key, () => createEventProjection<ReviewHistory>(reader, {
    name: key, aggregateId: `session:${sessionId}`, factTypes: reviewFactTypes,
    initialState: () => ({ sources: [], warnings: [], unclaimed: { checkouts: [], commits: [], finished: 0 }, ...NOTHING_REVIEWED, removed: new Set(), view: { revision: 0, checkpoint: null, comments: [] } }),
    reduce: advance,
  }))
}

type Services = Pick<ModuleProtocolServices, "projectionReader" | "eventWriter" | "sendChat" | "enabled"> & {
  readonly manager: Pick<ModuleProtocolServices["manager"], "read">
}
type Result = ReviewResult<ReviewViewState>
const stale = { ok: false, kind: "stale", error: "Review changed. Refresh before trying again." } as const

function changeComment(history: ReviewHistory, action: ReviewAction, anchor?: ReviewAnchor): ReviewChange | Result {
  const { id } = action
  const current = history.view.comments.find(comment => comment.id === id)
  if (action.kind === "add") {
    if (current) return { ok: true, value: history.view }
    if (!anchor || history.removed.has(id) || !history.sources.some(source => source.repositoryId === action.repositoryId)) return stale
    return { type: "review.comment.added", payload: { id, anchor, repositoryId: action.repositoryId, body: action.body } }
  }
  if (!current || current.revision !== action.revision) return stale
  if (action.kind === "resolve") return { type: "review.comment.resolved", payload: { id, resolved: action.resolved } }
  if (current.sent) return stale
  if (action.kind === "edit") return { type: "review.comment.edited", payload: { id, body: action.body } }
  return { type: "review.comment.removed", payload: { id } }
}

/** One protocol instance serves every client. The lane is separate from the actor's lane: Send enters both. */
export function createReviewState(services: Services) {
  const lanes = createKeyedLanes()
  function run(sessionId: string, operation?: number | ((history: ReviewHistory) => ReviewChange | Result)): Promise<Result> {
    return lanes.run<Result>(sessionId, async () => {
      try {
        const session = await services.manager.read(sessionId)
        if (!services.enabled() || session?.kind !== "chat" || (operation !== undefined && session.lifecycleState !== "active")) {
          return { ok: false, kind: "unavailable", error: "Review needs an available chat." }
        }
        const projection = heldReview(services.projectionReader, sessionId)
        let history = await projection.replay()
        const send = typeof operation === "number" && operation === history.view.revision
        const delivery = await deliverDrafts(services, sessionId, session.conversationId, history.sources, history.view.comments, send ? "send" : "reconcile")
        if (delivery.sent) history = await projection.replay()
        if (typeof operation === "number") {
          if (!send) return stale
          if (!delivery.sent) return { ok: false, kind: "failed", error: delivery.error ?? "No drafts to send." }
        } else if (operation) {
          const change = operation(history)
          if ("ok" in change) return change
          await recordReview(services.eventWriter, sessionId, change)
          history = await projection.replay()
        }
        return { ok: true, value: history.view }
      } catch {
        return { ok: false, kind: "failed", error: "Could not read or save this review. Refresh and try again." }
      }
    })
  }
  return {
    snapshot: (sessionId: string) => run(sessionId),
    finish: (request: ReviewFinishRequest, finished: FinishedReview) => run(request.sessionId, ({ view }) =>
      view.checkpoint === request.checkpoint ? { type: "review.finished", payload: finished } : stale),
    comment: (sessionId: string, action: ReviewAction, anchor?: ReviewAnchor) => run(sessionId, history => changeComment(history, action, anchor)),
    sendReview: (sessionId: string, revision: number) => run(sessionId, revision),
  }
}
