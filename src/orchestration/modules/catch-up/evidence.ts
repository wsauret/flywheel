import { CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { yieldToNextTask } from "../../../infra/process/task-scheduling.js"
import { isRecord } from "../../../infra/guards/record.js"
import type { CatchUpAnchor, CatchUpSource } from "../../../protocol/modules/catch-up/index.js"
import { workflowRunOwner, workflowRunReader } from "../../module-contract/module-catalog.js"
import { installedChildSessionHistory } from "../../session/control/module-session-operations.js"
import { answerOf, finalMessageFirstLine } from "../../session/control/chat-turn-stops.js"
import { parseConversationTreeFact } from "../../session/conversation/conversation-facts.js"
import type { StoredConversationEntry } from "../../session/conversation/conversation-entry-schemas.js"
import { sessionDisplayName } from "../../session/metadata/schemas.js"
import { decodeSessionMetadataFactForReplay } from "../../session/metadata/session-metadata-facts.js"

export const ENTRIES_FACT_TYPE = "chat.entries.appended"
const PAGE_ROWS = 64

/** The evidence that one request holds. Of 20 tested absences the longest had 238 messages in 50,000 characters, and a
 *  bound of 16,000 lost results. Past the bound the newest win, because they say where the work stands now. */
const LIMITS = { asked: 3_000, message: 3_000, messages: 60_000, agents: 40 } as const

/** The entries of one batch, or none when this build cannot read it. */
export function entriesOf(fact: StoredFact): readonly StoredConversationEntry[] {
  try {
    const appended = parseProjectionFact(fact, parseConversationTreeFact)
    return appended.type === ENTRIES_FACT_TYPE ? appended.payload.entries : []
  } catch {
    return []
  }
}

type Message = Extract<StoredConversationEntry, { kind: "message" }>["message"]

export function isPersonMessage(entry: StoredConversationEntry): boolean {
  return entry.kind === "message" && entry.message.kind === "user" && (entry.message.origin === "human" || entry.message.producer?.kind === "human")
}

/** The message's own text. Progress updates stay out: in the tests, catch-ups that read them had twice as many outdated
 *  statements, because an update says what the agent does next and not what came of it. */
function textOf({ content }: Extract<Message, { kind: "user" | "assistant" }>): string {
  if (typeof content === "string") return content.trim()
  return content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n").trim()
}

/** The text that the agent wrote to the person in `entry`, and whether the agent ended its work with it. */
export function agentMessage(entry: StoredConversationEntry): { readonly entryId: string; readonly text: string; readonly final: boolean } | undefined {
  if (entry.kind !== "message" || entry.message.kind !== "assistant") return undefined
  const text = textOf(entry.message)
  return text === "" ? undefined : { entryId: entry.id, text, final: (answerOf(entry)?.text.trim() ?? "") !== "" }
}

/** The transcript row that `entry` ends with. A tool result has the row of its call, which its own message names. */
function anchorOf(entry: StoredConversationEntry): CatchUpAnchor | undefined {
  if (entry.kind !== "message" || entry.message.kind === "toolResult") return undefined
  const { content } = entry.message
  const call = entry.message.kind === "assistant" && typeof content !== "string" ? content.findLast((block) => block.type === "tool_use") : undefined
  return { entryId: call?.type === "tool_use" ? call.id : entry.id, at: Date.parse(entry.timestamp) }
}

/** Whether the session is a conversation of the person, which alone gets a catch-up, and not one of an agent. */
export async function isChat(reader: Pick<AsyncEventStateReadSurface, "readLatestByAggregateAndTypes">, sessionId: string): Promise<boolean> {
  const [created] = await reader.readLatestByAggregateAndTypes(`session:${sessionId}`, ["session.created"])
  const metadata = created && decodeSessionMetadataFactForReplay(created)
  return metadata?.type === "session.created" && metadata.payload.kind === "chat"
}

/** What happened in a session since the person's last message, or since the last dismissal. */
export interface AbsenceEvidence {
  /** The person's last message: its text, its store position, and when it was stored. */
  readonly person: { readonly text: string; readonly position: number; readonly at: number }
  readonly anchor: CatchUpAnchor
  readonly messages: number
  /** The one stop in the range is its newest message, so that message already covers the absence. */
  readonly covered: boolean
  /** The newest messages within the bound, oldest first. */
  readonly kept: readonly { readonly entryId: string; readonly text: string }[]
}

/** Reads the conversation back from `upper` to the person's last message. A session with no message of the person, or
 *  with no message since `after`, has no evidence. One read for each catch-up, never for a change. */
export async function readAbsence(reader: Pick<AsyncEventStateReadSurface, "readSlice">, sessionId: string, upper: number, after = 0): Promise<AbsenceEvidence | undefined> {
  const kept: { entryId: string; text: string }[] = []
  let room: number = LIMITS.messages
  let messages = 0
  let finals = 0
  let newestIsFinal = false
  let anchor: CatchUpAnchor | undefined
  for (let before = upper + 1; ;) {
    const { facts } = await reader.readSlice({ sessionId, types: [ENTRIES_FACT_TYPE], beforePosition: before, order: "desc", limit: PAGE_ROWS }, true)
    for (const fact of facts) {
      if (fact instanceof CorruptEventRowError) continue
      for (const entry of entriesOf(fact).toReversed()) {
        anchor ??= anchorOf(entry)
        if (isPersonMessage(entry) && entry.kind === "message" && entry.message.kind === "user") {
          if (anchor === undefined || messages === 0) return undefined
          return {
            person: { text: textOf(entry.message).slice(0, LIMITS.asked), position: fact.position, at: fact.timestamp },
            anchor, messages, covered: finals === 1 && newestIsFinal, kept: kept.toReversed(),
          }
        }
        const message = fact.position > after ? agentMessage(entry) : undefined
        if (message === undefined) continue
        if (messages === 0) newestIsFinal = message.final
        messages += 1
        if (message.final) finals += 1
        const text = message.text.slice(0, LIMITS.message)
        if (room > 0) kept.push({ entryId: message.entryId, text: text.slice(0, room) })
        room -= text.length
      }
    }
    const last = facts.at(-1)
    if (last === undefined || facts.length < PAGE_ROWS) return undefined
    before = last instanceof CorruptEventRowError ? last.row.position : last.position
    await yieldToNextTask()
  }
}

/** An agent that the session started and that ended in the range, with the first line of its result. */
interface EndedAgent {
  readonly source: CatchUpSource
  readonly name: string
  readonly status: string
  readonly line: string
}

/** The result's own words: a handoff states them in its `summary`. */
function resultLine(result: string | undefined): string {
  if (result === undefined) return ""
  try {
    const handoff: unknown = JSON.parse(result)
    if (isRecord(handoff) && typeof handoff.summary === "string") return finalMessageFirstLine(handoff.summary)
  } catch { /* A plain result is its own words. */ }
  return finalMessageFirstLine(result)
}

/** The agents of `sessionId` that ended after `after`, newest first, each once by its newest end. */
export async function readEndedAgents(reader: AsyncEventStateReadSurface, sessionId: string, upper: number, after: number): Promise<readonly EndedAgent[]> {
  const history = installedChildSessionHistory()
  const workflowEnds = workflowRunOwner().endFactTypes
  const newest = new Map<string, { readonly position: number; readonly status: string; readonly workflow: boolean }>()
  for (let position = after; ;) {
    const page = await reader.readPage({ types: [...history.endFactTypes, ...workflowEnds] }, upper, position, true, "deferred")
    for (const fact of page.facts) {
      if (fact instanceof CorruptEventRowError) continue
      newest.set(fact.sessionId, { position: fact.position, status: fact.type.slice(fact.type.lastIndexOf(".") + 1), workflow: workflowEnds.includes(fact.type) })
    }
    if (page.continuationPosition === null) break
    position = page.continuationPosition
    await yieldToNextTask()
  }
  if (newest.size === 0) return []
  const children = [...newest].flatMap(([id, end]) => end.workflow ? [] : [id])
  const created = new Map<string, string>()
  for (let index = 0; index < children.length; index += PAGE_ROWS) {
    const ids = children.slice(index, index + PAGE_ROWS).map((id) => `session:${id}`)
    const { facts } = await reader.readSlice({ aggregateIds: ids, types: ["session.created"], limit: ids.length }, true)
    for (const fact of facts) {
      if (fact instanceof CorruptEventRowError) continue
      const metadata = decodeSessionMetadataFactForReplay({ type: fact.type, version: fact.version, actor: fact.actor, payload: fact.payload })
      if (metadata?.type !== "session.created" || metadata.payload.kind !== "subagent" || metadata.payload.launchedFrom.parentSessionId !== sessionId) continue
      created.set(fact.sessionId, sessionDisplayName({ id: fact.sessionId, session: metadata.payload }))
    }
  }
  const work = created.size === 0 ? undefined : await history.readWorkOfEach(reader, [...created.keys()])
  const ownRuns = newest.size === children.length ? [] : await workflowRunReader(reader).listForParent(sessionId).catch(() => [])
  const runs = new Map(ownRuns.map(({ workflowId, run }) => [workflowId, run]))
  const agents: (EndedAgent & { readonly position: number })[] = []
  for (const [id, end] of newest) {
    if (end.workflow) {
      const run = runs.get(id)
      if (run) agents.push({ source: { kind: "workflow", workflowId: id }, name: run.shortLabel ?? run.label, status: end.status, line: "", position: end.position })
      continue
    }
    const name = created.get(id)
    const outcome = work?.get(id)
    const run = outcome?.status === "fulfilled" ? outcome.value.runs.at(-1) : undefined
    if (name === undefined || run === undefined) continue
    agents.push({ source: { kind: "session", sessionId: id }, name, status: run.status, line: resultLine(run.result), position: end.position })
  }
  return agents.sort((first, second) => second.position - first.position).slice(0, LIMITS.agents)
}

interface CatchUpRequest {
  readonly text: string
  readonly sources: ReadonlyMap<string, CatchUpSource>
}

/** The user message of the request, and what each of its source ids names. */
export function catchUpRequest({ person, kept }: Pick<AbsenceEvidence, "person" | "kept">, agents: readonly EndedAgent[]): CatchUpRequest {
  const sources = new Map<string, CatchUpSource>()
  const ended = agents.map(({ source, name, status, line }, index) => {
    sources.set(`a${index + 1}`, source)
    return `[a${index + 1}] ${name} (${status})${line === "" ? "" : `: ${line}`}`
  })
  const written = kept.map(({ entryId, text }, index) => {
    sources.set(`m${index + 1}`, { kind: "message", entryId })
    return `[m${index + 1}] ${text}`
  })
  return {
    sources,
    text: [
      `The person's last message before leaving:\n${person.text}`,
      ...(ended.length === 0 ? [] : [`Agents that ended, newest first:\n${ended.join("\n")}`]),
      `Messages that the main agent wrote to the person while they were away, oldest first:\n${written.join("\n\n")}`,
    ].join("\n\n"),
  }
}
