import { Schema } from "effect"
import type { QuestionAnswerRecord, QuestionBlock } from "../../infra/substrate/events/output-blocks.js"
import type { RuntimePosition, RuntimeSessionCursorIdentity, RuntimeSessionViewsResult, RuntimeUiPatchPayload } from "../runtime/runtime-ui-protocol-types.js"

export type PendingQuestionView = QuestionBlock

/** One question's answer, resolved against the choices declared by the question. */
export const AgentInputAnswerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("choice"),
    selections: Schema.Array(Schema.Struct({
      choiceId: Schema.String,
      text: Schema.optionalKey(Schema.String),
    })),
    /** Complete model-visible rendering of the selected named options. */
    text: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("freeform"), text: Schema.String }),
])

export type AgentInputAnswer = typeof AgentInputAnswerSchema.Type

export type AgentInputChoiceSelection = Extract<AgentInputAnswer, { kind: "choice" }>["selections"][number]

/** Derives the model-visible text for selected named options in selection order. */
export function formatQuestionChoiceAnswer(question: { readonly choices: readonly ({ readonly kind: "option"; readonly choiceId?: string; readonly label: string } | { readonly kind: "freeform" })[] }, selections: readonly AgentInputChoiceSelection[]): string {
  const options = new Map(question.choices.flatMap((choice) => choice.kind === "option" && choice.choiceId ? [[choice.choiceId, choice] as const] : []))
  return selections.map((selection) => {
    const option = options.get(selection.choiceId)
    if (!option) throw new Error(`Question does not declare choice "${selection.choiceId}".`)
    const text = selection.text?.trim()
    return text ? `${option.label}: ${text}` : option.label
  }).join(", ")
}
export interface AgentInputAnswers { readonly [question: string]: AgentInputAnswer }

/** Converts canonical answers into what a settled question block records: the
 *  text rendered below each question, and the options picked for each
 *  question answered with options. */
export function questionAnswerRecord(answers: AgentInputAnswers): QuestionAnswerRecord {
  const entries = Object.entries(answers)
  return {
    answers: Object.fromEntries(entries.map(([question, answer]) => [question, answer.kind === "freeform" ? `Other: ${answer.text}` : answer.text])),
    chosen: Object.fromEntries(entries.flatMap(([question, answer]) => answer.kind === "choice" ? [[question, answer.selections.map((selection) => selection.choiceId)]] : [])),
  }
}

/** Reads the bytes of one image of one question that an agent asked, pending
 *  or answered (PI-INTERACTION-195). `question` is the question's index in its
 *  block; a `choiceId` names one option's image, and without it the query
 *  reads the image of the question itself. A question row states only the
 *  image's media type and size (ARCH-PROTOCOL-059). */
export const QuestionImageQuerySchema = Schema.Struct({
  type: Schema.Literal("questionImage"),
  sessionId: Schema.NonEmptyString,
  toolUseId: Schema.NonEmptyString,
  question: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  choiceId: Schema.optionalKey(Schema.NonEmptyString),
})
export type QuestionImageQuery = typeof QuestionImageQuerySchema.Type

/** The image's base64 bytes, or `missing` when the session holds no such
 *  question image or its stored content is gone. A client never keeps a
 *  missing result as an image. */
export const QuestionImageResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("image"), mediaType: Schema.String, data: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("missing") }),
])
export type QuestionImageResult = typeof QuestionImageResultSchema.Type

export type RuntimeQuestionSnapshotResult = RuntimeSessionViewsResult<PendingQuestionView>

export type QuestionPatchPayload =
  | { readonly kind: "question.updated"; readonly question: PendingQuestionView }
  | { readonly kind: "question.removed" }

export function questionCursor(sessionId: string): RuntimeSessionCursorIdentity & { readonly domain: "question" } {
  return { scope: "session", domain: "question", sessionId }
}

export function isQuestionPayload(payload: RuntimeUiPatchPayload): payload is QuestionPatchPayload {
  return payload.kind === "question.updated" || payload.kind === "question.removed"
}

/** A session that waits on a question, with the opening time and a single
 *  line of up to 300 characters from the first question in its dock. */
export interface WaitingSession {
  readonly sessionId: string
  readonly openedAt: number
  readonly question?: string
}

/** The sessions of the project that wait on a question, closed ones included
 *  (ARCH-PROTOCOL-068). A client joins them with the rows it lists, so a
 *  deleted session, a subagent, or a workflow agent in the set shows nowhere. */
export interface WaitingSessionsView {
  readonly sessions: readonly WaitingSession[]
}

export interface RuntimeWaitingSessionsSnapshotResult extends WaitingSessionsView {
  readonly snapshotPosition: RuntimePosition
}

/** One patch carries the whole set, so the newest supersedes any it overtook. */
export type WaitingSessionsPatchPayload = { readonly kind: "waitingSessions.changed"; readonly sessions: readonly WaitingSession[] }

export function waitingSessionsCursor() {
  return { scope: "workspace", domain: "waitingSessions" } as const
}
