import { emptyPrefixView, prefixAppend, prefixGet, type PrefixView } from "../../../../infra/substrate/output/text/prefix-view.js"
import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { parseStoredSessionRuntimeFact } from "../../../session/runtime-facts/session-runtime-event-types.js"

/** A Resume call of a parent: the child session it names and the call's position. */
export interface ResumeCall {
  readonly childSessionId: string
  readonly position: number
}

/** An accepted acknowledgement of a Resume call. */
export interface ResumeAcknowledgement {
  readonly toolUseId: string
  readonly position: number
  /** The run that the acknowledgement names. A legacy acknowledgement can name none. */
  readonly childRunId?: string
}

/** Prefix views, so a fact of a Resume call publishes a new state for the
 *  cost of one entry, never a copy of every earlier Resume. */
interface ResumeCalls {
  /** Each Resume call by call id. */
  readonly calls: PrefixView<ResumeCall>
  /** The acknowledgements of `calls` in position order, each keyed by its ordinal. */
  readonly acknowledgements: PrefixView<ResumeAcknowledgement>
}

/** The Resume calls of `sessionId` and their acknowledgements. It is the only
 *  fold of the parent's tool history that the parent's run owner needs, and
 *  it holds nothing of an ordinary call, so a reopen restores it from the
 *  saved fold instead of reading every tool fact of the parent again. Every
 *  build folds the calls the same, so a new build reuses the saved fold:
 *  change `foldVersion` with any change to this fold, to `resumedChildSessionId`,
 *  or to how it decodes `tool.input.completed` and `tool.result.recorded`. */
export function heldResumeCalls(reader: AsyncEventReadSurface, sessionId: string) {
  return heldProjection(reader, `subagent-resume-calls:${sessionId}`, () => createEventProjection<ResumeCalls>(reader, {
    aggregateId: `session:${sessionId}`, factTypes: ["tool.input.completed", "tool.result.recorded"], foldVersion: 1,
    initialState: () => ({ calls: emptyPrefixView(), acknowledgements: emptyPrefixView() }),
    reduce: reduceResumeCalls,
    // A row this release cannot read loses only the Resume it would name.
    reduceUnreadableFact: (state) => state,
    reduceCorruptRow: (state) => state,
  }))
}

/** The acknowledgement at `ordinal` and the call it acknowledges, or
 *  undefined past the newest acknowledgement. */
export function resumeAcknowledgementAt(state: ResumeCalls, ordinal: number): { readonly call: ResumeCall; readonly acknowledgement: ResumeAcknowledgement } | undefined {
  const acknowledgement = prefixGet(state.acknowledgements, String(ordinal))
  const call = acknowledgement && prefixGet(state.calls, acknowledgement.toolUseId)
  return call && acknowledgement ? { call, acknowledgement } : undefined
}

function reduceResumeCalls(state: ResumeCalls, event: StoredFact): ResumeCalls {
  const fact = parseProjectionFact(event, parseStoredSessionRuntimeFact)
  if (fact.type === "tool.input.completed") {
    const childSessionId = resumedChildSessionId(fact.payload.toolName, fact.payload.input)
    // A call's input is recorded once; its first record names the call.
    if (!childSessionId || prefixGet(state.calls, fact.payload.toolUseId)) return state
    return { ...state, calls: prefixAppend(state.calls, fact.payload.toolUseId, { childSessionId, position: event.position }) }
  }
  if (fact.type !== "tool.result.recorded" || fact.payload.outcome !== "ok" || !prefixGet(state.calls, fact.payload.toolUseId)) return state
  let childRunId: string | undefined
  try {
    const value: unknown = JSON.parse(fact.payload.contentPreview ?? "")
    if (typeof value === "object" && value !== null && "id" in value && typeof value.id === "string") childRunId = value.id
  } catch {
    // Historical acknowledgements can have only a truncated preview.
  }
  const acknowledgement: ResumeAcknowledgement = { toolUseId: fact.payload.toolUseId, position: event.position, ...(childRunId ? { childRunId } : {}) }
  return { ...state, acknowledgements: prefixAppend(state.acknowledgements, String(state.acknowledgements.size), acknowledgement) }
}

/** The child that a parent's call resumes: `process` resume names it by
 *  its session id. A retired `subagent` resume named it by `session_id`;
 *  remove that branch after 2027-04-08, with a new `foldVersion`. */
function resumedChildSessionId(toolName: string, input: { readonly [key: string]: unknown }): string | undefined {
  if (toolName === "process" && input.action === "resume" && typeof input.process_id === "string") return input.process_id
  if (toolName === "subagent" && input.kind === "resume" && typeof input.session_id === "string") return input.session_id
  return undefined
}
