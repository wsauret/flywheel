import type { AttachedRuntimeClient, MutationResult } from "../../../runtime/app-service-types.js"
import type { PendingQuestionView, RuntimeQuestionSnapshotResult } from "../../../session/question-protocol-types.js"
import type { QuestionSkip } from "./question-settlement.js"
import { isLaneBreak } from "../../runtime/cursor-intake.js"

export interface DecisionState {
  readonly status: "checking" | "ready" | "sending" | "sent" | "stale" | "failed" | "uncertain"
  readonly question?: PendingQuestionView
  readonly error?: string
}

/** Open one listed question on its project's client. Close detaches the form, never skips it. */
export function watchDecision(client: Pick<AttachedRuntimeClient, "onLane" | "subscribe" | "query" | "dispatch">, sessionId: string, openedAt: number, publish: (state: DecisionState) => void) {
  let question: PendingQuestionView | undefined
  let status: DecisionState["status"] = "checking"
  let read: AbortController | undefined
  let closed = false

  function show(next: DecisionState["status"], error?: string) {
    if (closed) return
    status = next
    publish({ status, ...(question ? { question } : {}), ...(error ? { error } : {}) })
  }

  // A submitted tap belongs to this lane only. A new lane can refresh the
  // form, but cannot inherit a pending tap or replay an uncertain mutation.
  async function check(input?: QuestionSkip): Promise<boolean> {
    read?.abort()
    read = new AbortController()
    const { signal } = read
    if (status !== "failed") show("checking")
    let snapshot: RuntimeQuestionSnapshotResult
    try {
      snapshot = await client.query({ type: "questionSnapshot", sessionIds: [sessionId] }, { signal })
    } catch {
      if (!signal.aborted && status !== "failed") show("failed")
      return false
    }
    if (signal.aborted) return false
    const current = snapshot.views.find(view => view.sessionId === sessionId)?.view
    if (current?.timestamp !== openedAt || (question && current.toolUseId !== question.toolUseId)) {
      show("stale")
      return false
    }
    question ??= current
    if (!input) {
      show("ready")
      return false
    }
    const { toolUseId } = question
    show("sending")
    if (closed) return false
    let result: MutationResult
    try {
      result = await client.dispatch(input.kind === "answer"
        ? { type: "question.answer", sessionId, toolUseId, answers: input.answers }
        : { type: "question.cancel", sessionId, toolUseId })
    } catch {
      show("uncertain")
      return false
    }
    if (result.ok) show("sent")
    else show("failed", result.error)
    return result.ok && !closed
  }

  const watching = () => status === "checking" || status === "ready" || status === "failed"
  const stop = client.subscribe(event => {
    if (!watching()) return
    if (event.type === "patch" && isLaneBreak(event.patch)) {
      read?.abort()
      if (status !== "failed") show("checking")
    } else if (event.type === "runtime.health" && event.health.kind === "faulted") {
      read?.abort()
      show("failed", event.health.cause)
    }
  }, { currentHealth: true })
  const detach = client.onLane(() => { if (watching()) void check() })
  return {
    close() {
      closed = true
      read?.abort()
      detach()
      stop()
    },
    settle(input: QuestionSkip) {
      return !closed && status === "ready" ? check(input) : Promise.resolve(false)
    },
  }
}
