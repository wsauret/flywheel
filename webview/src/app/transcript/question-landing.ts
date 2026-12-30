import { createEffect, createMemo, on, onCleanup, type Accessor } from "solid-js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { useClient } from "../client-context.js"

/** A list opening belongs to one showing of a chat. The phone keeps the
 *  transcript mounted behind its list, so Back ends a showing too. */
export function createQuestionLanding(front: Accessor<string | undefined>, resumeRestore: () => void) {
  const client = useClient()
  const { readingPlaces, state } = client
  const target = client.host.initialAccountTarget
  const arrival = target?.kind === "session" && !target.action && !client.host.initialAtNewest ? target.sessionId : undefined
  // The account target carries only the session id. Take the first waiting
  // set, not one that appears when a new question arrives in the open pane.
  const arrivedAt = createMemo<number | null | undefined>(first => {
    if (!arrival || first !== undefined) return first
    const waiting = state().waitingById
    return waiting && (waiting.get(arrival)?.openedAt ?? null)
  })
  let arriving = arrival
  let lookup: AbortController | undefined
  let mark: string | undefined
  let since: number | undefined
  const cancel = () => {
    since = undefined
    arriving = undefined
    lookup?.abort()
    lookup = undefined
    if (mark !== undefined && client.markedBlock() === mark) client.markBlock(undefined)
    mark = undefined
  }
  const visible = createMemo(front)
  const docked = createMemo(() => state().windowCurrent ? state().pendingQuestion?.toolUseId : undefined)
  createEffect(on([visible, docked], ([session, id], previous) => {
    if ((previous?.[0] && session !== previous[0]) || lookup || mark) cancel()
    if (!session) return
    if (session !== previous?.[0]) since = readingPlaces.takeQuestion(session)
    const question = state().pendingQuestion
    if (!id || !question) return
    const first = arrivedAt()
    const listed = arriving === session ? (first === undefined ? question.timestamp : first) : since
    arriving = undefined
    since = undefined
    if (!readingPlaces.showQuestion(session, id) || listed !== question.timestamp) return
    lookup = new AbortController()
    const { signal } = lookup
    const result = client.actions.questionExplanation(question, signal)
    if (!result) {
      lookup = undefined
      return
    }
    // Even resident text waits for the composer to measure the docked panel
    // in this update. A microtask still lands before the browser paints.
    void Promise.resolve(result).then(text => {
      if (signal.aborted) return
      lookup = undefined
      if (!text) return resumeRestore()
      mark = blockIdentity(text)
      client.markBlock(mark)
    })
  }))
  onCleanup(cancel)
  return {
    cancel,
    pending: () => lookup !== undefined || mark !== undefined,
    /** Whether this block starts the explanation that is about to land. */
    marks: (blockId: string) => mark === blockId,
    landed() {
      // A search or a watch can land while a question read is still out.
      mark = undefined
      cancel()
    },
  }
}
