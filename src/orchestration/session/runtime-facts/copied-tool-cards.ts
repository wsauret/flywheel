import { Schema } from "effect"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { AgentFailureDisplaySchema, InterruptionSchema, WorkflowCardSchema } from "../../../infra/substrate/events/output-blocks.js"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { parseSessionLink } from "../../../protocol/client/session/session-links.js"
import type { SessionToolSummaryReader, SessionToolSummarySnapshot, ToolHistorySummary } from "../../module-contract/module-seams.js"

const log = Log.create({ service: "session.copied-cards" })

/** What the card of one run states once nothing changes it: `ToolHistorySummary` without its live members. */
const StatedRun = {
  toolUseId: Schema.NonEmptyString,
  duration: Schema.optionalKey(Schema.Number),
  totalTokens: Schema.optionalKey(Schema.Number),
  totalToolCount: Schema.Number,
  model: Schema.optionalKey(Schema.String),
  linkUri: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  agentType: Schema.optionalKey(Schema.String),
  card: Schema.optionalKey(WorkflowCardSchema),
  label: Schema.optionalKey(Schema.String),
  ownsSettlement: Schema.Boolean,
}
const SettledState = { status: Schema.Literals(["completed", "partial", "cancelled", "stopped"]) }
/** A record that a fork wrote before it kept the reason, and a run that the fork itself cut, have no `interruption`. */
const InterruptedState = { status: Schema.Literal("interrupted"), interruption: Schema.optionalKey(InterruptionSchema) }
const FailedState = { status: Schema.Literal("error"), failure: AgentFailureDisplaySchema }
const CopiedRunSchema = Schema.Union([Schema.Struct({ ...StatedRun, ...SettledState }), Schema.Struct({ ...StatedRun, ...InterruptedState }), Schema.Struct({ ...StatedRun, ...FailedState })])
const Attempts = {
  attempts: Schema.optionalKey(Schema.Array(Schema.Struct({
    summary: CopiedRunSchema,
    resumes: Schema.Array(Schema.Struct({ toolUseId: Schema.String, sameRun: Schema.Boolean })),
  }))),
}

/** What the card of one copied call showed at the fork. It holds the words that the card shows, never a whole result,
 *  so the erase of the run still removes its work (PI-INTERACTION-228). */
const ToolCardCopiedFactSchema = defineFact({
  type: "tool.card.copied",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Union([Schema.Struct({ ...StatedRun, ...Attempts, ...SettledState }), Schema.Struct({ ...StatedRun, ...Attempts, ...InterruptedState }), Schema.Struct({ ...StatedRun, ...Attempts, ...FailedState })]),
})

export type CopiedRun = typeof CopiedRunSchema.Type
type ToolCardCopiedFact = typeof ToolCardCopiedFactSchema.Type
export type CopiedCard = ToolCardCopiedFact["payload"]

const COPIED_CARD_FACT_TYPES = ["tool.card.copied"] as const

export function buildToolCardCopiedFact(payload: CopiedCard): ToolCardCopiedFact {
  return parseToolCardCopiedFact({ type: "tool.card.copied", version: 1, actor: "flywheel", payload })
}

export function parseToolCardCopiedFact(value: unknown): ToolCardCopiedFact {
  return Schema.decodeUnknownSync(ToolCardCopiedFactSchema, { onExcessProperty: "error" })(value)
}

/** The cards that a forked chat copied, from the chat's own records alone (ARCH-SESSIONS-057). The fork writes them
 *  before it is published and nothing writes one later, so the first replay reads them once and no later replay reads
 *  again. A record that this build cannot read leaves its card without figures, and one warning counts them. */
export function createCopiedCardReader(reader: AsyncEventStateReadSurface, sessionId: string): SessionToolSummaryReader {
  let copied: Omit<SessionToolSummarySnapshot, "changedToolUseIds"> | undefined
  return {
    async replay() {
      if (copied) return { ...copied, changedToolUseIds: new Set() }
      const { summaries, position } = await readCopiedCards(reader, sessionId)
      const bySession = new Map<string, { readonly first: string; latest: string }>()
      for (const { toolUseId, linkUri } of summaries.values()) {
        const linked = parseSessionLink(linkUri)?.sessionId
        const calls = linked === undefined ? undefined : bySession.get(linked)
        if (calls) calls.latest = toolUseId
        else if (linked !== undefined) bySession.set(linked, { first: toolUseId, latest: toolUseId })
      }
      copied = { position, summaries, measure: async (summary) => summary, sessionCalls: (childSessionId) => bySession.get(childSessionId) ?? {} }
      return { ...copied, changedToolUseIds: new Set(summaries.keys()) }
    },
  }
}

async function readCopiedCards(reader: AsyncEventStateReadSurface, sessionId: string): Promise<Pick<SessionToolSummarySnapshot, "summaries" | "position">> {
  const summaries = new Map<string, ToolHistorySummary>()
  let unreadable: { readonly cards: number; readonly firstError: string } | undefined
  let upper: number | undefined
  let position = 0
  for (let after: number | null = 0; after !== null;) {
    const page = await reader.readPage({ aggregateId: `session:${sessionId}`, types: COPIED_CARD_FACT_TYPES }, upper, after, true, "deferred")
    for (const event of page.facts) {
      try {
        if (event instanceof Error) throw event
        const { attempts, ...run } = parseProjectionFact(event, parseToolCardCopiedFact).payload
        summaries.set(run.toolUseId, {
          ...run, copied: true,
          ...(attempts ? { attempts: attempts.map(({ summary, resumes }) => ({ summary: { ...summary, copied: true as const }, resumes })) } : {}),
        })
        position = event.position
      } catch (error) {
        unreadable = { cards: (unreadable?.cards ?? 0) + 1, firstError: unreadable?.firstError ?? errorMessage(error) }
      }
    }
    upper = page.upperPosition
    after = page.continuationPosition
    if (after !== null) await yieldToNextTask()
  }
  if (unreadable) log.warn("copied cards do not read; they show no figures", { sessionId, ...unreadable })
  return { summaries, position }
}
