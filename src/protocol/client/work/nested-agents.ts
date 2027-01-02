import { modelSeatLabel } from "../../auth/role-protocol-types.js"
import type { BackgroundWorkRow } from "../../session/background-index-protocol-types.js"
import { formatClock, formatElapsed } from "../format.js"
import { agentChildren, agentState, agentWorks, hangingRows, isAgent, type AgentRail, type BackgroundMark } from "./background-index.js"
import { markdownPreview } from "./markdown-preview.js"
import { activeTimeMs } from "./session-time.js"

/** Where a line under a subagent stands. */
interface NestedPlace {
  /** Stays the same while the line stands, so a client keeps what it drew. */
  readonly key: string
  /** One cell for each level between the subagent's second line and this line. */
  readonly rails: readonly AgentRail[]
  /** Whether a line leaves this one toward the lines that hang from it. */
  readonly opens: boolean
}

/** One agent under a subagent. */
export interface NestedAgentLine extends NestedPlace {
  readonly kind: "agent"
  readonly row: BackgroundWorkRow
  /** Whether the line stands under a group line, which says its type and model. */
  readonly grouped: boolean
}

/** The line over the agents of one parent that share type and model. */
export interface NestedGroupLine extends NestedPlace {
  readonly kind: "group"
  readonly count: number
  readonly persona: string
  readonly model: string
}

export type NestedLine = NestedAgentLine | NestedGroupLine

/** All that hangs under one subagent's line (PI-INTERACTION-330). */
export interface NestedAgents {
  /** In the order they show. No change of state moves a line. */
  readonly lines: readonly NestedLine[]
  /** How many agents at any depth work, completed and failed. */
  readonly working: number
  readonly done: number
  readonly failed: number
}

/** The type and the model that a group line can say once. An older run can lack either, and a workflow has neither. */
function sharedSeat(row: BackgroundWorkRow): { readonly persona: string; readonly model: string } | undefined {
  const model = rowModel(row)
  return row.persona === undefined || model === undefined ? undefined : { persona: row.persona, model }
}

const rowModel = ({ model, effort }: BackgroundWorkRow): string | undefined => model === undefined ? undefined : modelSeatLabel({ model, effort })

type Unplaced = Omit<NestedAgentLine, keyof NestedPlace> | Omit<NestedGroupLine, keyof NestedPlace> & { readonly members: readonly BackgroundWorkRow[] }

/** The groups and the single agents of one parent, in the order of their first agent. */
function groupedLines(rows: readonly BackgroundWorkRow[]): readonly Unplaced[] {
  const groups = Map.groupBy(rows, (row) => {
    const seat = sharedSeat(row)
    return seat === undefined ? row.id : `${seat.persona}\n${seat.model}`
  })
  return [...groups.values()].flatMap((members): readonly Unplaced[] => {
    const seat = members[0] && sharedSeat(members[0])
    return seat === undefined || members.length === 1
      ? members.map((row) => ({ kind: "agent", row, grouped: false }))
      : [{ kind: "group", count: members.length, ...seat, members }]
  })
}

function sameLine(a: NestedLine | undefined, b: NestedLine): boolean {
  return a !== undefined && a.opens === b.opens && a.rails.join(" ") === b.rails.join(" ")
    && (a.kind === "agent" ? b.kind === "agent" && a.row === b.row && a.grouped === b.grouped : b.kind === "group" && a.count === b.count)
}

/** What hangs under the subagent of a session's own whose family `rows` holds. A line that did not change keeps the
 *  object of `shown`, and agents that did not change are `shown`, so a client redraws only what changed. */
function nestedAgents(rows: readonly BackgroundWorkRow[], shown: NestedAgents | undefined): NestedAgents | undefined {
  const children = agentChildren(rows)
  const root = children.get(undefined)?.findLast((row) => children.has(row.id))
  if (root === undefined) return undefined
  const under = (row: BackgroundWorkRow) => groupedLines(children.get(row.id) ?? [])
  const held = new Map(shown?.lines.map((line) => [line.key, line]))
  const lines = hangingRows(under(root), (item) => item.kind === "agent" ? under(item.row) : item.members.map((row) => ({ kind: "agent", row, grouped: true })))
    .map(({ item, rails, opens }): NestedLine => {
      const line: NestedLine = item.kind === "agent"
        ? { ...item, key: item.row.id, rails, opens }
        : { kind: "group", count: item.count, persona: item.persona, model: item.model, key: `${item.members[0]?.parentRowId}\n${item.persona}\n${item.model}`, rails, opens }
      const before = held.get(line.key)
      return before !== undefined && sameLine(before, line) ? before : line
    })
  if (lines.length === shown?.lines.length && lines.every((line, index) => line === shown.lines[index])) return shown
  const agents = lines.flatMap((line) => line.kind === "agent" ? [line.row] : [])
  const count = (holds: (row: BackgroundWorkRow) => boolean) => agents.filter(holds).length
  return { lines, working: count(agentWorks), done: count(({ status }) => status === "completed"), failed: count(({ status }) => status === "failed") }
}

/** The nested agents of one transcript, read by the launching call of a line. A subagent that started none has no
 *  entry. A publication reaches only the lines whose family changed (ARCH-SUBSTRATE-017). */
export interface NestedAgentsFeed {
  get(toolUseId: string): NestedAgents | undefined
  subscribe(toolUseId: string, listener: (nested: NestedAgents | undefined) => void): () => void
}

export function createNestedAgentsFeed(): NestedAgentsFeed & { publish(rows: readonly BackgroundWorkRow[]): void } {
  let held: ReadonlySet<BackgroundWorkRow> = new Set()
  // Every row of a family names the card of its root, so one call groups a subagent with all that hangs under it.
  const families = new Map<string, Set<BackgroundWorkRow>>()
  const lines = new Map<string, NestedAgents>()
  const listeners = new Map<string, Set<(nested: NestedAgents | undefined) => void>>()
  return {
    get: (toolUseId) => lines.get(toolUseId),
    subscribe(toolUseId, listener) {
      const line = listeners.get(toolUseId) ?? new Set()
      listeners.set(toolUseId, line.add(listener))
      return () => {
        line.delete(listener)
        if (line.size === 0 && listeners.get(toolUseId) === line) listeners.delete(toolUseId)
      }
    },
    // A changed row is a new object, so the rows that kept their identity are not read.
    publish(rows) {
      const next = new Set(rows)
      const changed = new Set<string>()
      for (const row of held) {
        if (next.has(row) || !isAgent(row)) continue
        families.get(row.cardToolUseId)?.delete(row)
        changed.add(row.cardToolUseId)
      }
      for (const row of rows) {
        if (held.has(row) || !isAgent(row)) continue
        const family = families.get(row.cardToolUseId) ?? new Set()
        families.set(row.cardToolUseId, family.add(row))
        changed.add(row.cardToolUseId)
      }
      held = next
      const told: string[] = []
      for (const toolUseId of changed) {
        const family = families.get(toolUseId)
        if (family?.size === 0) families.delete(toolUseId)
        const shown = lines.get(toolUseId)
        const nested = nestedAgents([...family ?? []], shown)
        if (nested === shown) continue
        if (nested === undefined) lines.delete(toolUseId)
        else lines.set(toolUseId, nested)
        told.push(toolUseId)
      }
      for (const toolUseId of told) for (const listener of listeners.get(toolUseId) ?? []) listener(lines.get(toolUseId))
    },
  }
}

/** Whether the time of a line grows now. A client ticks only while a shown line's does. */
export function nestedClockRuns(line: NestedLine): boolean {
  return line.kind === "agent" && line.row.status === "running" && line.row.activeTime?.openedAtMs !== undefined
}

/** What one agent under a subagent's line shows. A client joins the parts with " · " and cuts only the goal. */
interface NestedAgentWords {
  readonly mark: BackgroundMark
  readonly persona?: string
  readonly goal: string
  readonly model?: string
  /** The state in words, where the mark and the time do not say it. */
  readonly state?: { readonly text: string; readonly failed: boolean }
  /** How long it worked. `room` is as wide as the text gets before its next larger unit, so a client that reserves it
   *  moves nothing while the seconds pass or when the clock stops. */
  readonly time?: { readonly text: string; readonly room: string }
}

/** The words of an agent under a subagent's line, at `now`. */
export function nestedAgentWords({ row, grouped }: Pick<NestedAgentLine, "row" | "grouped">, now: number): NestedAgentWords {
  const { mark, word } = agentState(row)
  const model = rowModel(row)
  const ms = row.status === "running" ? row.activeTime && activeTimeMs(row.activeTime.recordedMs, row.activeTime.openedAtMs, now)
    : row.status === "completed" || row.status === "failed" ? row.durationMs : undefined
  const failed = row.status === "failed"
  return {
    mark, goal: markdownPreview(row.title) || row.title,
    ...(grouped || row.persona === undefined ? {} : { persona: row.persona }),
    ...(grouped || model === undefined ? {} : { model }),
    ...(failed || ms === undefined ? { state: { text: word, failed } } : {}),
    ...(ms === undefined ? {} : { time: { text: formatElapsed(ms), room: formatClock(ms) } }),
  }
}

/** The words of a group line around its type, before the model. */
export function nestedGroupWords({ count, persona, model }: NestedGroupLine) {
  return { count: String(count), persona, noun: "agents", model } as const
}

/** What the second line of a subagent says while an agent under it works, one part for each count that is not zero. */
export function nestedTally({ working, done, failed }: Pick<NestedAgents, "working" | "done" | "failed">): readonly { readonly text: string; readonly failed: boolean }[] {
  return [
    { text: `${working} ${working === 1 ? "agent" : "agents"} working`, failed: false },
    ...(done === 0 ? [] : [{ text: `${done} done`, failed: false }]),
    ...(failed === 0 ? [] : [{ text: `${failed} failed`, failed: true }]),
  ]
}
