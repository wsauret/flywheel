import type { AsyncEventReadSurface, AsyncEventStateReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createBackgroundLane } from "../../../../infra/diagnostics/operation-log.js"
import { AGENT_INPUT_FACT_TYPES } from "../../../session/agent-input/agent-input-facts.js"
import { loadAgentInputProjection, questionRows } from "../../../session/agent-input/agent-input-projection.js"
import { questionCursor, type PendingQuestionView, type QuestionImageQuery, type QuestionImageResult } from "../../../../protocol/session/question-protocol-types.js"
import type { RuntimeUiPatch, RuntimeUiPatchInput } from "../../../../protocol/runtime/runtime-ui-protocol-types.js"

const log = Log.create({ service: "question-protocol-projection" })

export interface QuestionProtocolProjection {
  snapshot(sessionId: string): Promise<PendingQuestionView | null>
  /** The bytes of one image of one question, pending or answered, from the
   *  question's request fact and the session content tree it references. */
  image(query: QuestionImageQuery): Promise<QuestionImageResult>
  dispose(): void
}

export interface QuestionProtocolProjectionDeps {
  readonly reader: AsyncEventReadSurface & Pick<AsyncEventStateReadSurface, "readSessionContentText">
  readonly onStored: (listener: (events: readonly StoredFact[]) => void) => () => void
  readonly publish: (input: RuntimeUiPatchInput) => RuntimeUiPatch
}

const EVENT_TYPES = new Set<string>(AGENT_INPUT_FACT_TYPES)

/** Pending questions are a fold over durable agent-input facts, not over the
 *  session store: a question outlives runner liveness, so this projection is
 *  push-driven by committed facts and never sweeps on store departure. Each
 *  push publishes the session's whole current value, so it holds no record of
 *  what the clients have, and a snapshot that reads a fact before its push
 *  takes nothing from the other clients. */
export function createQuestionProtocolProjection(deps: QuestionProtocolProjectionDeps): QuestionProtocolProjection {
  /** The dock serves pending questions in the order the agent asked them, so
   *  an answer goes to the first one the transcript shows. The projection
   *  keeps its entries in the commit order of their requests. */
  async function read(sessionId: string): Promise<PendingQuestionView | null> {
    const entries = await loadAgentInputProjection(deps.reader, sessionId)
    for (const entry of entries.values()) {
      if (entry.kind === "pending") return { kind: "question", toolUseId: entry.toolUseId, questions: questionRows(entry.request), timestamp: entry.openedAt }
    }
    return null
  }

  let disposed = false
  // Pushes resolve in commit order.
  const lane = createBackgroundLane(log, "question-protocol")
  // The sessions whose last push failed. The next push or snapshot of one
  // publishes to every client what the failed push owed them.
  const unpublished = new Set<string>()

  async function push(sessionId: string): Promise<PendingQuestionView | null> {
    if (disposed) return null
    unpublished.add(sessionId)
    const question = await read(sessionId)
    if (disposed) return question
    deps.publish({ cursor: questionCursor(sessionId), payload: question ? { kind: "question.updated", question } : { kind: "question.removed" } })
    unpublished.delete(sessionId)
    return question
  }

  const unsubscribeStored = deps.onStored((events) => {
    const touched = new Set(events.filter((event) => EVENT_TYPES.has(event.type)).map((event) => event.sessionId))
    for (const sessionId of touched) lane.runInBackground("question push", async () => { await push(sessionId) })
  })
  return {
    async snapshot(sessionId) {
      await lane.settled()
      return unpublished.has(sessionId) ? lane.run(() => push(sessionId)) : read(sessionId)
    },
    async image(query) {
      const entry = (await loadAgentInputProjection(deps.reader, query.sessionId)).get(query.toolUseId)
      const question = entry?.request[query.question]
      const reference = query.choiceId === undefined
        ? question?.image
        : question?.choices.flatMap((choice) => choice.kind === "option" && choice.choiceId === query.choiceId && choice.image ? [choice.image] : [])[0]
      if (reference === undefined) return MISSING_IMAGE
      const data = await deps.reader.readSessionContentText?.(query.sessionId, reference.attachment.content)
      return typeof data === "string" ? { kind: "image", mediaType: reference.attachment.mediaType, data } : MISSING_IMAGE
    },
    dispose() {
      disposed = true
      unsubscribeStored()
    },
  }
}

const MISSING_IMAGE: QuestionImageResult = { kind: "missing" }
