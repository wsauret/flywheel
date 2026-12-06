import type { ContentBlock, ConversationMessage, UnknownFields } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { AssistantMetadata, ToolCall } from "../../../agent-runtime/llm/types.js"
import type { EditableTranscript } from "./transcript.js"

/** What one provider attempt used, in the upstream accounting: `input` is the whole prompt, `cached` the part read
 *  from the cache, `cacheWrite` the part written to it. `billing` is the spend mode of the account that served it,
 *  where `included` is subscription usage that bills no dollars. `estimatedCostUsd` is Flywheel's own price estimate,
 *  undefined when the model has no rate card or the provider reported no usage (`coverage` `unmeasured`). */
export interface RequestUsage {
  readonly input: number
  readonly cached: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
  readonly coverage: "complete" | "partial" | "unmeasured"
  readonly billing: string
  readonly provider: string | undefined
  readonly model: string
  readonly estimatedCostUsd: number | undefined
}

/** One response. `incomplete` marks a response that the output limit cut off. `context` is the size of the prompt
 *  that the response answered, when the provider reported it. `entries` are the messages that the serving route added
 *  to the end of the request's history, which the transcript keeps in place. */
interface ModelReply {
  readonly content: ContentBlock[]
  readonly toolCalls: readonly ToolCall[]
  readonly metadata: AssistantMetadata | undefined
  readonly incomplete: boolean
  readonly context: number | undefined
  readonly entries: readonly ConversationMessage[]
}

/** The result of one model call: the reply or the failure, the usage of every attempt that served the call (a retry
 *  or a failover makes more than one), and the context window of the model that served it. A failed call with an
 *  `editRejection` is one that an edited transcript can have caused, and the rejection names how the provider refused
 *  it, such as `HTTP 400`. */
export type ModelOutcome = { readonly usage: readonly RequestUsage[]; readonly window: number | undefined } & (
  | { readonly kind: "reply"; readonly reply: ModelReply }
  | { readonly kind: "failed"; readonly message: string; readonly editRejection: string | undefined; readonly contextFull: boolean }
)

type StopStatus = "done" | "stopped_max_turns" | "stopped_max_cost" | "context_full" | "error"

export interface LoopOptions {
  readonly transcript: EditableTranscript
  /** The first items, the task, as the transcript holds them. */
  readonly items: readonly ConversationMessage[]
  readonly callModel: (items: readonly ConversationMessage[]) => Promise<ModelOutcome>
  /** Runs one bash call, the `call`th of turn `turn` (from 1), and returns the tool result text. */
  readonly runBash: (args: UnknownFields, turn: number, call: number) => Promise<string>
  readonly maxTurns?: number
  readonly maxCostUsd?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** Called once for each attempt of a model call, accepted or failed, with the turn it served. */
  readonly onUsage?: (turn: number, usage: RequestUsage) => void
}

export interface LoopResult {
  readonly status: StopStatus
  /** The final reply when the agent finished, else why it stopped. */
  readonly summary: string
  readonly turns: number
}

const MAX_TURNS = 1_000
const EMPTY_REPLY_LIMIT = 3
const RETRY_DELAY_MS = 200

interface Totals {
  turn: number
  input: number
  cached: number
  output: number
  costUsd: number
  costKnown: boolean
  lastContext: number
  window: number | undefined
}

const count = (value: number): string => value.toLocaleString("en-US")

/** The upstream status line, with Flywheel's cost labeled as the estimate that it is. */
function footer(totals: Totals, elapsedMs: number): string {
  const cost = totals.costKnown ? ` | $${totals.costUsd.toFixed(2)} (estimate)` : ""
  const window = totals.window === undefined ? "" : ` / ${count(totals.window)}`
  return `[harness] turn ${totals.turn} | context ${count(totals.lastContext)}${window} tokens | total in ${count(totals.input)} `
    + `(cached ${count(totals.cached)}) out ${count(totals.output)}${cost} | ${(elapsedMs / 60_000).toFixed(1)} min elapsed`
}

const note = (text: string) => ({ kind: "user" as const, content: text })
const result = (call: ToolCall, text: string) => ({ kind: "toolResult" as const, toolUseId: call.id, content: [{ type: "text" as const, text }] })

/**
 * The upstream headless loop: call the model with the transcript, run the bash calls of its reply in order, append
 * their results and a status line, and repeat until a reply calls no tool or a stop condition holds. An edited
 * transcript.json is adopted before every call and after the tools of a turn ran; when a provider refuses an edited
 * transcript, the last accepted one is restored with a note and the call is made again.
 */
export async function runLoop(options: LoopOptions): Promise<LoopResult> {
  const { transcript } = options
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? Bun.sleep
  const maxTurns = options.maxTurns ?? MAX_TURNS
  const startedAt = now()
  const totals: Totals = { turn: 0, input: 0, cached: 0, output: 0, costUsd: 0, costKnown: true, lastContext: 0, window: undefined }
  let items = [...options.items]
  let notes: string[] = []
  const adopt = () => {
    const adopted = transcript.adoptEdit(items)
    if (adopted === undefined) return
    items = adopted.items
    notes.push(adopted.note)
  }
  const flushNotes = () => {
    if (notes.length === 0) return
    items.push(note(notes.join("\n")))
    notes = []
  }
  const stop = (status: StopStatus, summary: string): LoopResult => ({ status, summary, turns: totals.turn })
  let emptyReplies = 0
  for (;;) {
    if (totals.turn >= maxTurns) return stop("stopped_max_turns", `max_turns=${maxTurns} reached`)
    if (options.maxCostUsd !== undefined && totals.costUsd >= options.maxCostUsd) return stop("stopped_max_cost", `max_cost_usd=${options.maxCostUsd} reached`)
    adopt()
    flushNotes()
    totals.turn += 1
    const outcome = await options.callModel(items)
    totals.window = outcome.window ?? totals.window
    for (const usage of outcome.usage) {
      account(totals, usage)
      options.onUsage?.(totals.turn, usage)
    }
    if (outcome.kind === "failed") {
      const lastGood = outcome.editRejection === undefined ? undefined : transcript.revertEdit()
      if (lastGood !== undefined) {
        items = [...lastGood, note(`[harness] the API rejected your edited transcript (${outcome.editRejection}); the last accepted transcript was restored. Error: ${outcome.message.slice(0, 1500)}`)]
        transcript.save(items)
        continue
      }
      if (outcome.contextFull) {
        const window = totals.window === undefined ? "" : ` of ${count(totals.window)}`
        return stop("context_full", `the context no longer fits the model's window${window} tokens (last request: ${count(totals.lastContext)} tokens before this turn)`)
      }
      return stop("error", outcome.message)
    }
    const { reply } = outcome
    items.push(...reply.entries)
    transcript.accepted(items)
    totals.lastContext = reply.context ?? totals.lastContext
    const text = reply.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("")
    if (reply.toolCalls.length === 0 && text.trim() === "" && !reply.incomplete) {
      emptyReplies += 1
      transcript.save(items)
      if (emptyReplies >= EMPTY_REPLY_LIMIT) return stop("error", "the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received")
      await sleep(RETRY_DELAY_MS)
      continue
    }
    emptyReplies = 0
    if (reply.content.length > 0) items.push({ kind: "assistant", content: reply.content, ...reply.metadata })
    if (reply.incomplete) notes.push("[harness] the model response was cut off: {\"reason\": \"max_output_tokens\"}")
    for (const [index, call] of reply.toolCalls.entries()) items.push(result(call, await toolResult(options.runBash, call, reply.incomplete, totals.turn, index + 1)))
    adopt()
    flushNotes()
    items.push(note(footer(totals, now() - startedAt)))
    transcript.save(items)
    if (reply.toolCalls.length === 0 && !reply.incomplete) return stop("done", text)
  }
}

/** The result of one call, as upstream words each case. A failure of the tool itself is the model's to see. */
async function toolResult(runBash: LoopOptions["runBash"], call: ToolCall, incomplete: boolean, turn: number, index: number): Promise<string> {
  if (incomplete) return "the response was cut off before this call was complete; it was not run"
  if (call.inputParseError !== undefined) return `${call.name}: arguments are not valid JSON (${call.inputParseError})`
  if (call.name !== "bash") return `unknown tool ${call.name}`
  try {
    return await runBash(call.input, turn, index)
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error"
    return `bash: the tool call failed (${name}: ${error instanceof Error ? error.message : String(error)})`
  }
}

/** Adds one attempt's usage. The cost stays known while every measured attempt has a price; an attempt that the
 *  provider reported no usage for adds nothing. */
function account(totals: Totals, usage: RequestUsage): void {
  totals.input += usage.input
  totals.cached += usage.cached
  totals.output += usage.output
  if (usage.estimatedCostUsd !== undefined) totals.costUsd += usage.estimatedCostUsd
  else if (usage.coverage !== "unmeasured") totals.costKnown = false
}
