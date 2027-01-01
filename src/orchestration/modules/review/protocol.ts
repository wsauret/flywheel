import { Log } from "../../../infra/diagnostics/log.js"
import { reviewDomain, type reviewProtocol, type ReviewResult, type ReviewViewState } from "../../../protocol/modules/review/index.js"
import { sessionDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { ModuleProtocolRuntime, ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import { reviewService, type createReviewService } from "./service.js"
import { createReviewState, heldReview } from "./state.js"

type Services = Parameters<typeof createReviewState>[0] & Pick<ModuleProtocolServices, "modules" | "onStored" | "snapshotPosition" | "publish">
type Service = ReturnType<typeof createReviewService>
const cursor = (sessionId: string) => sessionDomainCursor(reviewDomain.domain, sessionId)
const unavailable = { ok: false, kind: "unavailable", error: "Review needs an open chat with Review turned on." } as const
const log = Log.create({ service: "review" })

/** The session cursor carries only committed comments and checkpoints. A snapshot never starts Git. */
export function createReviewProtocol(services: Services): ModuleProtocolRuntime<typeof reviewProtocol> {
  const state = createReviewState(services)
  let disposed = false
  const enabled = () => !disposed && services.enabled()
  const current = () => enabled() ? services.modules.get(reviewService) : undefined

  const unsubscribe = services.onStored(facts => {
    if (!enabled()) return
    const changed = new Set<string>()
    for (const fact of facts) {
      if (fact.type.startsWith("review.comment.") || fact.type === "review.finished" || fact.type === "review.sent") changed.add(fact.sessionId)
    }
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
      reviewFiles: request => read(request, async (service, signal) => {
        const { sessionId, scope } = request
        const { sources, warnings, reviewed, view } = await heldReview(services.projectionReader, sessionId).replay()
        signal.throwIfAborted()
        const result = await service.frames.open(sessionId, sources, { reviewed, checkpoint: view.checkpoint, comments: view.comments }, scope, signal)
        if (!result.ok) return result
        return { ok: true, value: { ...result.value, warnings: [...warnings, ...result.value.warnings] } }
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
        return state.finish(request, result.value.files, result.value.packs)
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
      unsubscribe()
      services.modules.get(reviewService)?.clear()
    },
  }
}
