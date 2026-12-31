import type { MutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import type { AgentFailureDisplay, AnyBlock, SystemWatch, ToolEntry, WatchCommand } from "../../../../infra/substrate/events/output-blocks.js"
import { advanceWatchCommand, commandEnd, recordedWatchCommand, personShellTiming } from "../../../../infra/substrate/output/projector/structured-output-state.js"
import { rowEndedAt, type BackgroundCommandRecord } from "../../../../infra/substrate/runtime-facts/runtime-fact-types.js"
import { isPersonShellId } from "../../../../infra/substrate/person-shell.js"
import type { ToolResultAction } from "../../../../infra/substrate/events/tool-result-action.js"
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"
import { LIVE_TOOL_BODY_BYTES, outputTail, resultDisplayText, resultTextDigest, type ResultTextDigest } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"
import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import type { StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { elideToolContentFact } from "../../../../infra/substrate/store/tool-content-hydration.js"
import { InvariantViolation } from "../../../../infra/guards/invariant.js"
import { resolveToolContentReference, TOOL_TEXT_SITES, type ContentResolver, type ToolTextSite } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { parseSessionRuntimeFact } from "../../runtime-facts/session-runtime-event-types.js"

/** Display meta a completed tool's `tool.result.recorded` fact carried.
 *  The evidence of a change lives in the result `details`, not in the
 *  tool_use input the chat tree persists, so derived-history projections read
 *  this map to render the same changes the live stream did. */
export interface ToolResultDisplayMeta {
  /** Terminal outcome from the real execution result. Deferred acknowledgements
   * in the conversation tree are not terminal evidence. */
  readonly terminalOutcome?: ToolOutcome
  /** Full user-facing result body, independent of model-context budgeting. */
  readonly displayContent?: string
  readonly exitCode?: number
  readonly noMatch?: true
  readonly background?: boolean
  readonly executionOutput?: string
  readonly resultAction?: ToolResultAction
  readonly agentFailure?: AgentFailureDisplay
  /** Canonical artifact of the durable mutation the tool published, from its
   *  result or, for a mutating command that settled later, its settled record. */
  readonly mutationEvidence?: MutationEvidence
  /** The name of the session or web page the call addressed, whatever its outcome. */
  readonly targetName?: string
  /** The nested call that made each image of a script's result, whatever the script's outcome. */
  readonly imageCalls?: readonly string[]
  /** The line of an ok result whose work now waits, such as a held message:
   *  its row settles as waiting with this line. */
  readonly statusMessage?: string
  /** The call read a short-form tool's contract (PI-AGENT-131). */
  readonly contractRead?: true
  /** When the background command the call started ended, from its settled
   *  background index record. */
  readonly endedAt?: number
  readonly endedAs?: ToolEntry["endedAs"]
  /** How long the call's own work ran. */
  readonly ranMs?: number
  readonly watchCommand?: WatchCommand
  readonly personShell?: ReturnType<typeof personShellTiming>
}

/** An agent's background launch is reported by its result. A watch or a
 *  person's command has display evidence even before its first output. */
export function recordCommandMeta(meta: Map<string, ToolResultDisplayMeta>, record: BackgroundCommandRecord): void {
  const id = record.toolUseId
  const person = isPersonShellId(id)
  if (!person && !record.watch && record.state === "running") return
  meta.set(id, {
    ...meta.get(id),
    ...(person ? { personShell: personShellTiming(record) } : {}),
    ...(record.watch ? { watchCommand: recordedWatchCommand(record) } : {}),
    ...(record.state !== "settled" ? {} : person || record.watch ? { endedAt: rowEndedAt(record) } : commandEnd(record)),
  })
}

/** The digests of the texts over the live cap that a call's result meta
 *  shows: its display text and its execution output. A text whose fact
 *  could not be read leaves the call `unmeasured`, so its rows read it. */
export interface ResultBodyDigests {
  readonly display?: ResultTextDigest
  readonly output?: ResultTextDigest
  readonly unmeasured?: true
}

/** Result meta as a row that omits its texts over the live cap reads it:
 *  each such text is its digest. */
export type RowResultMeta = Omit<ToolResultDisplayMeta, "displayContent" | "executionOutput"> & {
  readonly displayContent?: string | ResultTextDigest
  readonly executionOutput?: string | ResultTextDigest
}

interface DeliveryTable<T> {
  get(key: string): T | undefined
  set(key: string, value: T): void
}

/** The conversation owns deliveries, the command facts own identities. Fold
 *  deliveries as entries arrive, then join only calls on the selected branch.
 *  A page can read either side without reading the other. */
export class WatchDeliveries {
  /** The tables can be page-backed, so a restored fold keeps the deliveries it read. */
  constructor(
    private readonly progress: DeliveryTable<WatchCommand> = new Map(),
    private readonly counts: DeliveryTable<number> = new Map(),
  ) {}

  add(id: string, watch: SystemWatch, message: string): void {
    const { processId } = watch
    const next = advanceWatchCommand(this.progress.get(processId) ?? { processId, lineCount: 0 }, watch, message)
    this.progress.set(processId, next)
    this.counts.set(id, next.lineCount)
  }

  snapshot(records: ReadonlyMap<string, WatchCommand>, hasCall: (id: string) => boolean) {
    const commands = new Map<string, WatchCommand>()
    const calls = new Map<string, string>()
    const pending: string[] = []
    for (const [id, record] of records) {
      if (!hasCall(id)) continue
      calls.set(record.processId, id)
      const delivery = this.progress.get(record.processId)
      commands.set(id, { ...record, ...delivery })
      if (delivery?.outcome === undefined) pending.push(id)
    }
    const decorate = (block: AnyBlock): AnyBlock => {
      if (block.kind === "tool") {
        const watchCommand = commands.get(block.id)
        if (watchCommand) return { ...block, watchCommand }
      }
      if (block.kind === "system" && block.watch) {
        const toolUseId = calls.get(block.watch.processId)
        if (toolUseId) return { ...block, watch: { ...block.watch, toolUseId, lineCount: this.counts.get(block.id) } }
      }
      return block
    }
    return { pending, decorate }
  }
}

/** The digests a source holds after `event`, merged as its meta merges: the
 *  newest result with a display text, and the newest execution output. A
 *  text that a row shows at or under the live cap has no digest. A row reads
 *  without its stored texts, so a stored text that it shows within the cap
 *  leaves the source `unmeasured`. */
export function measuredBodies(bodies: ResultBodyDigests | undefined, event: StoredFact, toolContent: ContentResolver): ResultBodyDigests | undefined {
  const site = measuredSite(event)
  if (!site) return bodies
  let text: string | undefined
  let person = false
  try {
    const fact = salvageToolResultDisplayFact(elideToolContentFact(event))
    const shown = fact?.type === "tool.execution_output.recorded" || (fact?.type === "tool.result.recorded" && (fact.payload.outcome === "ok" || fact.payload.outcome === "error"))
    person = fact?.type === "tool.execution_output.recorded" && isPersonShellId(fact.payload.toolUseId)
    const stored = !shown || typeof site.text === "string" ? undefined
      : site.replace(resolveToolContentReference(toolContent, event.sessionId, site.text, { eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId }))
    text = !shown ? undefined
      : fact.type === "tool.execution_output.recorded" ? typeof stored === "string" ? stored : fact.payload.output
      : resultDisplayText(stored ?? fact.payload.details)
  } catch (error) {
    // The row that shows the text reads it, and reports the damage itself.
    if (error instanceof InvariantViolation) return { ...bodies, unmeasured: true }
    throw error
  }
  if (text === undefined) return bodies
  const key = site.field === "output" ? "output" : "display"
  const { [key]: _replaced, ...others } = bodies ?? {}
  const digest = Buffer.byteLength(text, "utf8") > LIVE_TOOL_BODY_BYTES ? resultTextDigest(text) : undefined
  // The row shows the output as recorded, so its tail is cut from that text.
  const next = digest && digest.bytes > LIVE_TOOL_BODY_BYTES ? { ...others, [key]: person ? { ...digest, tail: outputTail(text) } : digest }
    : typeof site.text === "string" ? others : { ...others, unmeasured: true as const }
  return Object.keys(next).length > 0 ? next : undefined
}

/** The site of the one text of `event` that its result meta shows: a
 *  command's output or a result's display text. Only that text is read to
 *  measure it, never the full result text a nested call records. */
export function measuredSite(event: StoredFact): ToolTextSite | undefined {
  if (event.type === "tool.execution_output.recorded") return TOOL_TEXT_SITES[event.type](event.payload).find(({ field }) => field === "output")
  return event.type === "tool.result.recorded" ? TOOL_TEXT_SITES[event.type](event.payload).find(({ field }) => field === "details") : undefined
}

export function salvageToolResultDisplayFact(event: StoredFact): ReturnType<typeof parseSessionRuntimeFact> | undefined {
  try {
    return parseProjectionFact(event, parseSessionRuntimeFact)
  } catch {
    return undefined
  }
}
