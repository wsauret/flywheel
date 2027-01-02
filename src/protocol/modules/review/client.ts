import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { AttachedRuntimeClient } from "../../runtime/app-service-types.js"
import { currentOf, hold, IDLE, newestAttempt, READING, shownOf, type Held } from "../../runtime/reading.js"
import type {
  ReviewAction, ReviewFilesRequest, ReviewFinishRequest, ReviewFolder, ReviewFolderRequest,
  ReviewFrame, ReviewPatch, ReviewPatchRequest, ReviewResult, ReviewScope, ReviewViewState,
} from "./index.js"

type Reply<T> = Promise<ReviewResult<T>>

export interface ReviewTransport {
  retryRead?<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T>
  snapshot?(sessionId: string): Promise<ReviewViewState | null>
  files(request: ReviewFilesRequest): Reply<ReviewFrame>
  folder(request: ReviewFolderRequest): Reply<ReviewFolder>
  patch(request: ReviewPatchRequest): Reply<ReviewPatch>
  cancel(request: { sessionId: string; requestId: string }): Promise<void | { readonly ok: boolean }>
  finish(request: ReviewFinishRequest): Reply<ReviewViewState>
  comment(request: { sessionId: string; action: ReviewAction }): Reply<ReviewViewState>
  send(request: { sessionId: string; revision: number }): Reply<ReviewViewState>
}

/** Both surfaces issue the same requests, using the event lane that also supplies their session cursor. */
export function reviewTransport(client: Pick<AttachedRuntimeClient, "query" | "dispatch">, retryRead: NonNullable<ReviewTransport["retryRead"]>): ReviewTransport {
  return {
    retryRead,
    snapshot: async sessionId => (await client.query({ type: "reviewSnapshot", sessionId })).view,
    files: input => client.query({ type: "reviewFiles", ...input }),
    patch: input => client.query({ type: "reviewPatch", ...input }),
    folder: input => client.query({ type: "reviewFolder", ...input }),
    cancel: input => client.dispatch({ type: "review.cancel", ...input }),
    comment: input => client.dispatch({ type: "review.comment", ...input }),
    send: input => client.dispatch({ type: "review.send", ...input }),
    finish: input => client.dispatch({ type: "review.finish", ...input }),
  }
}

export type ReviewClient = ReturnType<typeof createReviewClient>

const patchKey = (repositoryId: string, fileId: string, whole: boolean) => JSON.stringify([repositoryId, fileId, whole])
const stale = { ok: false, kind: "stale", error: "This review has changed. Refresh and try again." } as const

/** One open surface. Feed receive only the selected session's cursor. Refresh keeps the selected scope;
 *  a new session starts with the runtime's default. Closing cancels reads, never a submitted mutation. */
export function createReviewClient(transport: ReviewTransport, changed: () => void) {
  let session: { id: string; scope?: ReviewScope } | undefined
  let reading: Held<ReviewFrame> = IDLE
  let view: ReviewViewState | null = null
  let generation = new AbortController()

  async function read<T>(signal: AbortSignal, query: (ids: { sessionId: string; requestId: string }) => Reply<T>) {
    if (!session) return stale
    const sessionId = session.id
    async function attempt() {
      const ids = { sessionId, requestId: crypto.randomUUID() }
      // A cancellation can lose its own lane. The aborted generation still discards the answer.
      const cancel = () => { void transport.cancel(ids).catch(() => {}) }
      signal.addEventListener("abort", cancel, { once: true })
      try {
        return await query(ids)
      } finally {
        signal.removeEventListener("abort", cancel)
      }
    }
    return transport.retryRead ? transport.retryRead(attempt, signal) : attempt()
  }

  async function refresh(scope = session?.scope) {
    if (!session) return
    generation.abort()
    generation = new AbortController()
    const { signal } = generation
    session.scope = scope
    const wanted = scope ?? "default"
    reading = hold(reading, wanted, READING)
    const pending = read(signal, ids => transport.files(scope ? { ...ids, scope } : ids))
    changed()
    try {
      const answer = await pending
      if (signal.aborted) return
      if (answer.ok) {
        // A session attached while the module was off has an empty cursor until the next change.
        if (!view && transport.snapshot) {
          const restored = await transport.snapshot(session.id)
          if (signal.aborted) return
          receive(restored)
        }
        session.scope = answer.value.scope
        reading = hold(reading, answer.value.scope, { kind: "ready", value: answer.value })
      } else {
        reading = hold(reading, wanted, { kind: "failed", cause: answer.error })
      }
    } catch (cause) {
      if (signal.aborted) return
      reading = hold(reading, wanted, { kind: "failed", cause })
    }
    changed()
  }

  function readyFrame() {
    return newestAttempt(reading) ? undefined : currentOf(reading)?.value
  }

  function receive(next: ReviewViewState | null) {
    if (!session || !next || (view && next.revision <= view.revision)) return
    view = next
    changed()
  }

  async function mutate(call: (sessionId: string) => Reply<ReviewViewState>): Reply<ReviewViewState> {
    const owner = session
    if (!owner) return stale
    const answer = await result(() => call(owner.id))
    if (owner !== session) return stale
    if (answer.ok) receive(answer.value)
    return answer
  }

  const patches = new Map<string, { promise: Reply<ReviewPatch>; cancel: () => void }>()
  const queue = new Set<() => void>()
  let active = 0

  function pump() {
    for (const start of queue) {
      if (active >= 4) return
      queue.delete(start)
      start()
    }
  }

  function patch(repositoryId: string, fileId: string, whole = false): Reply<ReviewPatch> {
    const frame = readyFrame()
    if (!frame) return Promise.resolve(stale)
    const key = patchKey(repositoryId, fileId, whole)
    const existing = patches.get(key)
    if (existing) return existing.promise

    const { promise, resolve } = Promise.withResolvers<ReviewResult<ReviewPatch>>()
    const controller = new AbortController()
    const { signal } = generation
    function settle(answer: ReviewResult<ReviewPatch>) {
      signal.removeEventListener("abort", cancel)
      patches.delete(key)
      resolve(answer)
    }
    function cancel() {
      clearTimeout(timer)
      queue.delete(start)
      controller.abort()
      settle(stale)
    }
    const start = () => {
      active++
      void result(() => read(controller.signal, ids =>
        transport.patch({ ...ids, snapshot: frame.snapshot, repositoryId, fileId, whole }))).then(answer => {
        if (!controller.signal.aborted) settle(answer)
        active--
        pump()
      })
    }
    const timer = setTimeout(() => { queue.add(start); pump() }, 150)
    patches.set(key, { promise, cancel })
    signal.addEventListener("abort", cancel, { once: true })
    return promise
  }

  return {
    open(id: string) {
      if (session?.id !== id) {
        session = { id }
        reading = IDLE
        view = null
      }
      return refresh()
    },
    refresh,
    close() {
      generation.abort()
      session = undefined
      reading = IDLE
      view = null
      changed()
    },
    receive,
    patch,
    cancelPatch(repositoryId: string, fileId: string) {
      for (const whole of [false, true]) patches.get(patchKey(repositoryId, fileId, whole))?.cancel()
    },
    async folder(repositoryId: string, folderId: string): Reply<ReviewFolder> {
      const frame = readyFrame()
      if (!frame) return stale
      const { signal } = generation
      const answer = await result(() => read(signal, ids =>
        transport.folder({ ...ids, snapshot: frame.snapshot, repositoryId, folderId })))
      return signal.aborted ? stale : answer
    },
    async comment(action: ReviewAction): Reply<ReviewViewState> {
      if (action.kind === "add" && action.snapshot !== readyFrame()?.snapshot) return stale
      return mutate(sessionId => transport.comment({ sessionId, action }))
    },
    /** Marks the whole shown frame as reviewed, not only what the client displayed. */
    async finish(): Reply<ReviewViewState> {
      const frame = readyFrame()
      if (!frame) return stale
      return mutate(sessionId => transport.finish({ sessionId, snapshot: frame.snapshot, checkpoint: frame.checkpoint }))
    },
    async send(): Reply<ReviewViewState> {
      if (!view) return stale
      const { revision } = view
      return mutate(sessionId => transport.send({ sessionId, revision }))
    },
    state() {
      const attempt = newestAttempt(reading)
      return {
        reading, frame: shownOf(reading) ?? null, view,
        loading: attempt?.kind === "reading",
        error: attempt?.kind === "failed" ? errorMessage(attempt.cause) : null,
      }
    },
  }
}

async function result<T>(call: () => Reply<T>): Reply<T> {
  try {
    return await call()
  } catch (cause) {
    return { ok: false, kind: "failed", error: errorMessage(cause) }
  }
}
