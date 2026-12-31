import type { ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { AnyBlock, WatchCommand } from "../../../../infra/substrate/events/output-blocks.js"
import type { MessageEntry } from "../conversation-entry-types.js"
import type { OrderedSubagentCall, SubagentCardCall, SubagentCardCalls } from "./subagent-card-ownership.js"
import { toolSourceTable } from "./tool-source-index.js"
import { WatchDeliveries } from "./tool-result-display-meta.js"
import { blockEntryKeys } from "../../../../protocol/transcript/block-identity.js"
import type { ResultTextDigest } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"
import type { RowImage } from "../../../../infra/substrate/output/tools/row-images.js"

type PersistedContent = Extract<MessageEntry["message"], { kind: "user" }>["content"]
export type ToolUsePart = Extract<Exclude<PersistedContent, string>[number], { type: "tool_use" }>
export type ToolResultMessage = Extract<MessageEntry["message"], { kind: "toolResult" }>

/** One row of the base fold, kept as the inputs that render it. A row reads
 *  its entry again when it renders, so the fold stores no rendered row and no
 *  copy of entry content. */
export type SlotSource =
  /** A row that the entry alone renders. `resumed` is the fold state before
   *  the entry: a resumed turn's first entry also renders its Resumed row. */
  | { readonly kind: "entry"; readonly identity: string; readonly entryId: string; readonly resumed?: true }
  /** The notice of a blocked result, rendered from the result entry. */
  | { readonly kind: "blocked"; readonly identity: string; readonly entryId: string }
  /** A row that is its own source: a degraded record or an unreadable question gap. */
  | { readonly kind: "block"; readonly identity: string; readonly block: AnyBlock }
  /** A tool call, rendered from its call, its result, and the current run summaries. */
  | { readonly kind: "tool"; readonly identity: string; readonly source: ToolSource }

/** A call that Flywheel made, with no call entry: a runtime workflow invocation. */
export interface RuntimeCall {
  readonly part: ToolUsePart
  readonly timestamp: number
  readonly result: ToolResultMessage
  readonly resultTimestamp?: number
}

/** One occurrence of a tool call in the branch. */
export interface ToolSource {
  readonly blockId: string
  /** The directory in effect when the fold reached the call (ARCH-DIRECTORIES-027). */
  readonly executionCwd: string
  readonly call: { readonly entryId: string; readonly part: number } | { readonly runtime: RuntimeCall }
  readonly resultEntryId?: string
  /** A result that holds images, or whose text a row shows over the live cap,
   *  measured when it folded, so a row read for a range reads no result entry. */
  readonly collapsedResult?: CollapsedResult
  /** The call renders as a tool row before any run summary, so a blocked result adds its notice. */
  readonly row: boolean
  /** The slot of a displayed call. A call hidden from the transcript has none. */
  readonly slot?: number
  /** The call's subagent card fields, when the call can own a subagent card. */
  readonly subagent?: OrderedSubagentCall
  /** A Code call: its operations follow it as transcript rows. */
  readonly inline?: true
}

/** What a tool row states from a result that it leaves unread: the text's
 *  digest, what the row names each image by, the result's flags, and the
 *  status or error line the text gives. */
export interface CollapsedResult {
  readonly digest: ResultTextDigest
  readonly images?: readonly RowImage[]
  readonly interrupted?: true
  readonly blocked?: true
  readonly isError?: true
  readonly line?: string
}

/** The scalar state of the fold. Collections hold everything else. */
export interface DisplaySourceFrontier {
  readonly slots: number
  readonly visibleMessages: number
  readonly executionCwd: string
  /** How often the directory in effect changed. */
  readonly moves: number
  readonly awaitingResume: boolean
  readonly subagents: number
  readonly cards: number
  readonly tipEntryId: string | null
  /** The slots once the tip and the runtime invocations that follow it were folded. */
  readonly tipSlots: number
}

/** Slots per stored chunk. A range reads one chunk per this many rows,
 *  because the page store spreads single keys over its leaves. */
export const SLOT_CHUNK = 64

/** One published revision of the fold. Later folds never change what it reads. */
export interface DisplaySourceView {
  readonly frontier: DisplaySourceFrontier
  slot(index: number): SlotSource
  tool(blockId: string): ToolSource | undefined
  /** The latest occurrence of each provider tool use id. */
  readonly latest: ReadonlyMap<string, string>
  readonly occurrences: ReadonlyMap<string, number>
  /** The slot of each row identity. */
  readonly ids: ReadonlyMap<string, number>
  /** The first slot of each entry key (`blockEntryKeys`). */
  readonly entries: ReadonlyMap<string, number>
  /** The calls that can own subagent cards, in fold order. */
  readonly subagentCalls: SubagentCardCalls
  /** The slots of calls that can render as cards, by ordinal. */
  readonly cards: ReadonlyMap<string, number>
  /** The directory in effect when the fold reached the row of `slot` (ARCH-DIRECTORIES-007). */
  executionCwdAt(slot: number): string
}

/** A change of the directory in effect, which holds from `slot` on. */
interface DirectoryMove {
  readonly slot: number
  readonly executionCwd: string
}

type Table<T> = ReturnType<typeof toolSourceTable<T>>
type Lookup<T> = Pick<ReadonlyMap<string, T>, "get">
type Frontier = { -readonly [K in keyof DisplaySourceFrontier]: DisplaySourceFrontier[K] }

/** One call occurrence as the fold classifies it before any run summary. */
export interface ToolRegistration {
  readonly blockId: string
  readonly call: ToolSource["call"]
  /** The identity of the call's row. A call that the transcript hides has none. */
  readonly identity?: string
  /** The call renders as a tool row before any run summary. */
  readonly row: boolean
  /** A Code call, whose operations follow it as transcript rows. */
  readonly inline: boolean
  /** A displayed call that can render as a card. */
  readonly card: boolean
  /** The subagent card the call can own, before a result accepts it. */
  readonly subagent?: Omit<SubagentCardCall, "accepted">
}

/** The persisted state of the base transcript fold: page-backed collections
 *  when `pages` is given, otherwise memory. Values are immutable and only
 *  replaced. A revision published by `publish` keeps reading the values it
 *  saw. Slots are stored in chunks, with each displayed call's source in its
 *  slot, so a range of rows reads few pages. */
export class DisplaySources {
  private readonly chunks: Table<readonly SlotSource[]>
  private readonly toolSlots: Table<number>
  private readonly hiddenTools: Table<ToolSource>
  private readonly latest: Table<string>
  private readonly occurrences: Table<number>
  private readonly ids: Table<number>
  private readonly entries: Table<number>
  /** The block ids of the subagent calls that name each session link, in fold order. */
  private readonly subagentTargets: Table<readonly string[]>
  private readonly cards: Table<number>
  private readonly moves: Table<DirectoryMove>
  private readonly watchProgress: Table<WatchCommand>
  private readonly watchCounts: Table<number>
  private readonly state: Frontier

  /** The fold begins in `startExecutionCwd`, and a launch returns there. It
   *  continues the fold saved at `frontier` in `pages`. Without a frontier
   *  the fold begins empty, in collections that replace the saved ones, so a
   *  revision published before keeps reading its own. The collection names
   *  belong to the page format version. */
  constructor(private readonly startExecutionCwd: string, pages?: ProjectionPages, frontier?: DisplaySourceFrontier, invalidate: () => void = () => {}) {
    const open = <T>(name: string) => toolSourceTable(frontier ? pages?.map<T>(name) : pages?.replaceMap<T>(name), invalidate)
    this.chunks = open("slots")
    this.toolSlots = open("tool-slots")
    this.hiddenTools = open("hidden-tools")
    this.latest = open("latest")
    this.occurrences = open("occurrences")
    this.ids = open("ids")
    this.entries = open("entries")
    this.subagentTargets = open("subagent-targets")
    this.cards = open("cards")
    this.moves = open("moves")
    this.watchProgress = open("watch-progress")
    this.watchCounts = open("watch-counts")
    this.state = {
      slots: 0, visibleMessages: 0, executionCwd: startExecutionCwd, moves: 0, awaitingResume: false, subagents: 0, cards: 0, tipEntryId: null, tipSlots: 0,
      ...frontier,
    }
  }

  /** The directory in effect where the fold is now. */
  get executionCwd(): string {
    return this.state.executionCwd
  }

  /** The next entry begins a resumed turn. */
  get awaitingResume(): boolean {
    return this.state.awaitingResume
  }

  slot(index: number): SlotSource {
    return slotIn(this.chunks, index)
  }

  tool(blockId: string): ToolSource | undefined {
    return toolIn(this.chunks, this.toolSlots, this.hiddenTools, blockId)
  }

  /** Every occurrence of a provider tool use, oldest first. */
  toolOccurrences(toolUseId: string): ToolSource[] {
    return Array.from({ length: this.occurrences.get(toolUseId) ?? 0 }, (_, index) => this.tool(occurrenceId(toolUseId, index + 1)))
      .flatMap((source) => source ? [source] : [])
  }

  /** The fold has a call with this provider tool use id. */
  hasCall(toolUseId: string): boolean {
    return this.latest.get(toolUseId) !== undefined
  }

  /** The watch deliveries of the fold, kept in its collections. */
  watches(): WatchDeliveries {
    return new WatchDeliveries(this.watchProgress, this.watchCounts)
  }

  /** A launch puts the calls after it in the start directory again. */
  launch(): void {
    this.moveTo(this.startExecutionCwd)
  }

  /** Ends the fold of an entry: the entry becomes the tip, and the next entry resumes a turn when `awaitingResume`. */
  finishEntry(entryId: string, awaitingResume: boolean): void {
    this.state.awaitingResume = awaitingResume
    this.state.tipEntryId = entryId
    this.state.tipSlots = this.state.slots
  }

  /** The entry folded last is `entryId`, and no row follows its rows. */
  endsWith(entryId: string): boolean {
    return this.state.tipEntryId === entryId && this.state.tipSlots === this.state.slots
  }

  /** Appends a row and indexes its identity and the first row of each of
   *  its entry keys. A displayed call's source lives in its slot. */
  appendRow(slot: SlotSource, visibleMessage: boolean): void {
    const index = this.state.slots
    const key = String(Math.floor(index / SLOT_CHUNK))
    this.chunks.set(key, [...(index % SLOT_CHUNK ? this.chunks.get(key) ?? [] : []), slot])
    if (slot.kind === "tool") this.toolSlots.set(slot.source.blockId, index)
    this.state.slots = index + 1
    this.ids.set(slot.identity, index)
    for (const entryKey of blockEntryKeys(slot.identity)) if (this.entries.get(entryKey) === undefined) this.entries.set(entryKey, index)
    if (visibleMessage) this.state.visibleMessages += 1
  }

  /** Counts an occurrence of a provider tool use, which later results of
   *  that id settle, and returns its block id. A damaged branch can repeat a
   *  provider toolUseId, so list identity stays unique while durable-fact
   *  joins continue to use the raw provider id. */
  addOccurrence(toolUseId: string): string {
    const occurrence = (this.occurrences.get(toolUseId) ?? 0) + 1
    this.occurrences.set(toolUseId, occurrence)
    const blockId = occurrenceId(toolUseId, occurrence)
    this.latest.set(toolUseId, blockId)
    return blockId
  }

  /** Registers a call occurrence in the current directory. A call that can
   *  own a subagent card takes the next subagent ordinal, also when hidden.
   *  A hidden call has no slot; a displayed card candidate takes the next
   *  card ordinal. A call row never counts as a visible message. */
  registerTool(tool: ToolRegistration): void {
    const subagent = tool.subagent ? { ...tool.subagent, accepted: false, order: this.state.subagents } : undefined
    if (subagent) {
      const target = subagent.target
      if (target !== undefined) this.subagentTargets.set(target, [...this.subagentTargets.get(target) ?? [], tool.blockId])
      this.state.subagents += 1
    }
    const source: ToolSource = {
      blockId: tool.blockId, executionCwd: this.state.executionCwd, call: tool.call, row: tool.row,
      ...(tool.identity === undefined ? {} : { slot: this.state.slots }),
      ...(subagent ? { subagent } : {}),
      ...(tool.inline ? { inline: true as const } : {}),
    }
    if (tool.identity === undefined) {
      this.hiddenTools.set(source.blockId, source)
      return
    }
    if (tool.card) {
      this.cards.set(String(this.state.cards), this.state.slots)
      this.state.cards += 1
    }
    this.appendRow({ kind: "tool", identity: tool.identity, source }, false)
  }

  /** Settles the latest occurrence of the result's call with the result
   *  entry and the result that `collapse` states for that call, and returns
   *  the call as it was before. A result that is no error
   *  accepts a subagent call, and the calls after a move run in its
   *  directory. Throws when no call has the result's tool use id. */
  recordResult(entryId: string, message: ToolResultMessage, collapse: (call: ToolSource) => CollapsedResult | undefined): ToolSource {
    const blockId = this.latest.get(message.toolUseId)
    const source = blockId === undefined ? undefined : this.tool(blockId)
    if (!source) {
      throw new Error(`Malformed session tree toolResult ${entryId}: missing/mismatched toolUseId ${message.toolUseId}`)
    }
    const { collapsedResult: _earlier, ...unsettled } = source
    const collapsedResult = collapse(source)
    this.replaceTool({
      ...unsettled, resultEntryId: entryId, ...(collapsedResult ? { collapsedResult } : {}),
      ...(source.subagent ? { subagent: { ...source.subagent, accepted: message.isError !== true } } : {}),
    })
    if (message.executionDirectory !== undefined) this.moveTo(message.executionDirectory)
    return source
  }

  /** Restates the call of a folded runtime workflow invocation, such as
   *  with its result. Its row keeps its place. Throws when the fold has no
   *  such invocation. */
  restateRuntimeCall(runtime: RuntimeCall): void {
    const blockId = this.latest.get(runtime.part.id)
    const source = blockId === undefined ? undefined : this.tool(blockId)
    if (!source || !("runtime" in source.call)) throw new Error(`Transcript source has no runtime invocation ${runtime.part.id}`)
    this.replaceTool({ ...source, call: { runtime } })
  }

  frontier(): DisplaySourceFrontier {
    return { ...this.state }
  }

  publish(): DisplaySourceView {
    const frontier = this.frontier()
    const chunks = this.chunks.publish()
    const toolSlots = this.toolSlots.publish()
    const hiddenTools = this.hiddenTools.publish()
    const tool = (blockId: string) => toolIn(chunks, toolSlots, hiddenTools, blockId)
    const occurrences = this.occurrences.publish()
    const subagentTargets = this.subagentTargets.publish()
    const moves = this.moves.publish()
    const cards = (blockIds: readonly string[]) => blockIds.flatMap((blockId) => tool(blockId)?.subagent ?? [])
    return {
      frontier,
      slot: (index) => {
        if (!Number.isInteger(index) || index < 0 || index >= frontier.slots) throw new Error("Transcript block index is out of bounds")
        return slotIn(chunks, index)
      },
      tool,
      latest: this.latest.publish(),
      occurrences,
      ids: this.ids.publish(),
      entries: this.entries.publish(),
      subagentCalls: {
        cardsOf: (toolUseId, known) => {
          const count = occurrences.get(toolUseId) ?? 0
          return count === 1 && known?.toolUseId === toolUseId ? [known] : cards(Array.from({ length: count }, (_, index) => occurrenceId(toolUseId, index + 1)))
        },
        targeting: (linkUri) => cards(subagentTargets.get(linkUri) ?? []),
      },
      cards: this.cards.publish(),
      executionCwdAt: (slot) => {
        for (let index = frontier.moves - 1; index >= 0; index -= 1) {
          const move = required(moves.get(String(index)), `move ${index}`)
          if (move.slot <= slot) return move.executionCwd
        }
        return this.startExecutionCwd
      },
    }
  }

  private moveTo(executionCwd: string): void {
    if (executionCwd === this.state.executionCwd) return
    this.moves.set(String(this.state.moves), { slot: this.state.slots, executionCwd })
    this.state.moves += 1
    this.state.executionCwd = executionCwd
  }

  private replaceTool(source: ToolSource): void {
    if (source.slot === undefined) {
      this.hiddenTools.set(source.blockId, source)
      return
    }
    const key = String(Math.floor(source.slot / SLOT_CHUNK))
    const chunk = [...required(this.chunks.get(key), key)]
    const offset = source.slot % SLOT_CHUNK
    const slot = required(chunk[offset], key)
    if (slot.kind !== "tool") throw new Error(`Transcript slot ${source.slot} holds no call`)
    chunk[offset] = { ...slot, source }
    this.chunks.set(key, chunk)
  }
}

function occurrenceId(toolUseId: string, occurrence: number): string {
  return occurrence === 1 ? toolUseId : `${toolUseId}#${occurrence}`
}

function required<T>(value: T | undefined, key: string): T {
  if (value === undefined) throw new Error(`Transcript source ${key} is missing`)
  return value
}

function slotIn(chunks: Lookup<readonly SlotSource[]>, index: number): SlotSource {
  return required(chunks.get(String(Math.floor(index / SLOT_CHUNK)))?.[index % SLOT_CHUNK], `slot ${index}`)
}

function toolIn(chunks: Lookup<readonly SlotSource[]>, toolSlots: Lookup<number>, hiddenTools: Lookup<ToolSource>, blockId: string): ToolSource | undefined {
  const index = toolSlots.get(blockId)
  if (index === undefined) return hiddenTools.get(blockId)
  const slot = slotIn(chunks, index)
  return slot.kind === "tool" ? slot.source : undefined
}
