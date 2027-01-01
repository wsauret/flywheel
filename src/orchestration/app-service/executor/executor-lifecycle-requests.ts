import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { SavedWorkResult } from "./execution/saved-work-continuation.js"
import type { ProjectExecutorCommand, ProjectExecutorEvent } from "./project-executor-protocol.js"

/** The executor's answer to one request of the account. */
type ExecutorReply = Extract<ProjectExecutorEvent, { readonly kind: "saved_work_continued" }>

/** The commands whose answer comes later, under the command's id. */
const ANSWERED_LATER = new Set(["continue_saved_work"])

type Send = (message: ProjectExecutorCommand) => Promise<void>

/** The requests between the account and one executor generation whose
 *  answers arrive later on the lifecycle channel, each under the id it was
 *  sent with: the continuation of saved work, and the executor's
 *  capacity wake, which the account answers once it holds it. */
export interface ExecutorLifecycleRequests {
  /** Asks the executor to continue what the project saved. */
  continueSavedWork(send: Send, failure: Promise<never>): Promise<SavedWorkResult>
  /** One lifecycle frame: an answer settles the request it names, a
   *  failed command rejects it, and a capacity wake is recorded and
   *  answered through `send`. */
  hear(frame: ProjectExecutorEvent, send: Send): void
  /** The lifecycle transport was lost. A continuation in flight on
   *  it has an unknown outcome, so it rejects, and the account's wake tries
   *  it again; a repeated continuation finds what it started running. */
  detached(reason: Error): void
}

/** Requests reject when the executor reports that it could not do the
 *  command or when `failure` rejects first, such as when the generation ends.
 *  `recordWake` records the project's capacity wake in the account. */
export function createExecutorLifecycleRequests(recordWake: ((at: number | null, source?: string) => Promise<void>) | undefined): ExecutorLifecycleRequests {
  let lastId = 0
  const waiting = new Map<number, PromiseWithResolvers<ExecutorReply>>()
  const ask = async (send: Send, message: (id: number) => ProjectExecutorCommand, failure: Promise<never>): Promise<ExecutorReply> => {
    const id = ++lastId
    const reply = Promise.withResolvers<ExecutorReply>()
    waiting.set(id, reply)
    try {
      await send(message(id))
      return await Promise.race([reply.promise, failure])
    } finally {
      waiting.delete(id)
    }
  }
  return {
    async continueSavedWork(send, failure) {
      const reply = await ask(send, (id) => ({ kind: "continue_saved_work", id }), failure)
      return { pending: reply.pending, at: reply.at, next: reply.next }
    },
    hear(frame, send) {
      if (frame.kind === "saved_work_continued") waiting.get(frame.id)?.resolve(frame)
      else if (frame.kind === "command_failed" && frame.id !== undefined && frame.command !== undefined && ANSWERED_LATER.has(frame.command)) {
        waiting.get(frame.id)?.reject(new Error(frame.reason))
      } else if (frame.kind === "capacity_wake") {
        const { id } = frame
        void Promise.resolve(recordWake?.(frame.at, frame.source)).then(
          () => send({ kind: "capacity_wake_recorded", id }),
          (error: unknown) => send({ kind: "capacity_wake_recorded", id, error: errorMessage(error) || "the capacity wake was not recorded" }),
        ).catch(() => {})
      }
    },
    detached(reason) {
      for (const reply of waiting.values()) reply.reject(reason)
    },
  }
}
