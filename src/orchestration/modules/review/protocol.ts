import { Log } from "../../../infra/diagnostics/log.js"
import { reviewDomain, reviewTotalsDomain, type reviewProtocol, type ReviewResult, type ReviewViewState } from "../../../protocol/modules/review/index.js"
import { sessionDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { ModuleProtocolRuntime, ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import { reviewService, type createReviewService } from "./service.js"
import { createReviewState, heldReview } from "./state.js"

type Services = Parameters<typeof createReviewState>[0] & Pick<ModuleProtocolServices, "modules" | "onStored" | "onSelectionChanged" | "snapshotPosition" | "publish">
type Service = ReturnType<typeof createReviewService>
const cursor = (sessionId: string) => sessionDomainCursor(reviewDomain.domain, sessionId)
const unavailable = { ok: false, kind: "unavailable", error: "Review needs an open chat with Review turned on." } as const
const log = Log.create({ service: "review" })

/** The session cursor carries only committed comments and checkpoints, and its snapshot never starts Git. The totals
 *  have their own cursor, whose snapshot answers the last reading at once and starts a new one in the background. */
export function createReviewProtocol(services: Services): ModuleProtocolRuntime<typeof reviewProtocol> {
  const state = createReviewState(services)
  let disposed = false
  const enabled = () => !disposed && services.enabled()
  const current = () => enabled() ? services.modules.get(reviewService) : undefined
  // The sessions that clients show since before the module was on. A client takes a view only once, so they are
  // handed to the service here.
  const shownWhileOff = new Set<string>()

  const offSelection = services.onSelectionChanged(() => {
    const totals = current()?.totals
    if (!totals) return
    for (const sessionId of shownWhileOff) totals.take(sessionId)
    shownWhileOff.clear()
  })
  const offStored = services.onStored(facts => {
    if (!enabled()) return
    const totals = current()?.totals
    const changed = new Set<string>()
    const resized = new Set<string>()
    for (const fact of facts) {
      if (fact.type.startsWith("review.comment.") || fact.type === "review.finished" || fact.type === "review.sent") changed.add(fact.sessionId)
      if (fact.type === "review.finished" || fact.type === "review.source.recorded") resized.add(fact.sessionId)
    }
    for (const sessionId of resized) totals?.refresh(sessionId)
    for (const sessionId of changed) {
      void state.snapshot(sessionId).then(result => {
        if (enabled() && result.ok) services.publish({ cursor: cursor(sessionId), payload: { kind: "review.changed", view: result.value } })
      }).catch(() => log.warn("review update failed", { sessionId }))
    }
  })

  function read<T>(request: { sessionId: string; requestId: string; type: string }, run: (service: Service, signal: AbortSignal) => Promise<ReviewResult<T>>): Promise<ReviewResult<T>> {
    const service = current()
    if (!service) return Promise.resolve(unavailable)
    const { sessionId, requestId, type } = request
    return service.read(sessionId, requestId, type, async signal => {
      const session = await services.manager.read(sessionId)
      signal.throwIfAborted()
      if (session?.kind !== "chat" || session.lifecycleState !== "active" || !enabled()) return unavailable
      return run(service, signal)
    })
  }

  return {
    serve: {
      async reviewSnapshot({ sessionId }) {
        const snapshotPosition = services.snapshotPosition({ kind: "cursor", cursor: cursor(sessionId) })
        const result = enabled() ? await state.snapshot(sessionId) : unavailable
        return { snapshotPosition, view: result.ok && enabled() ? result.value : null }
      },
      async reviewTotalsSnapshot({ sessionId }) {
        const snapshotPosition = services.snapshotPosition({ kind: "cursor", cursor: sessionDomainCursor(reviewTotalsDomain.domain, sessionId) })
        const service = current()
        if (!service) shownWhileOff.add(sessionId)
        return { snapshotPosition, totals: service?.totals.take(sessionId) ?? null }
      },
      reviewFiles: request => read(request, async (service, signal) => {
        const { sessionId, scope } = request
        const history = await heldReview(services.projectionReader, sessionId).replay()
        const { sources, warnings, reviewed, points, view } = history
        signal.throwIfAborted()
        const result = await service.frames.open(sessionId, sources, { reviewed, points, checkpoint: view.checkpoint, comments: view.comments }, scope, signal)
        if (!result.ok) return result
        return { ok: true, value: { ...result.value, warnings: [...warnings, ...await service.unclaimed(history, signal), ...result.value.warnings] } }
      }),
      reviewPatch: request => read(request, (service, signal) => service.frames.patch(request, signal)),
      reviewFolder: request => read(request, (service, signal) => service.frames.folder(request, signal)),
    },
    mutate: {
      async "review.cancel"({ sessionId, requestId }) {
        current()?.cancel(sessionId, requestId)
        return { ok: true }
      },
      async "review.finish"(request) {
        const result = await read({ ...request, requestId: crypto.randomUUID() }, (service, signal) => service.frames.finish(request, signal))
        if (!result.ok) return result
        return state.finish(request, result.value)
      },
      async "review.comment"({ sessionId, action }): Promise<ReviewResult<ReviewViewState>> {
        if (!enabled()) return unavailable
        if (action.kind !== "add") return state.comment(sessionId, action)
        const result = await read({ sessionId, requestId: crypto.randomUUID(), type: "anchor" }, (service, signal) => service.frames.anchor(sessionId, action, signal))
        if (!result.ok) return result
        return state.comment(sessionId, action, result.value)
      },
      async "review.send"({ sessionId, revision }) {
        return enabled() ? state.sendReview(sessionId, revision) : unavailable
      },
    },
    dispose() {
      disposed = true
      offSelection()
      offStored()
      void services.modules.get(reviewService)?.clear()
    },
  }
}
