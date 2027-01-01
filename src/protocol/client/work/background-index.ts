import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { CANCELED_LABEL, PARENT_CANCELED_LABEL, PARTIAL_LABEL, STOPPED_LABEL, SUBAGENT_INTERRUPTED_LABEL } from "../../../infra/substrate/output/run-labels.js"
import { modelSeatLabel, sessionServingSelection, type RoleAssignmentView, type RuntimeRoleAssignmentEntry } from "../../auth/role-protocol-types.js"
import type { AttachedRuntimeClient } from "../../runtime/app-service-types.js"
import {
  backgroundCursor,
  isBackgroundPayload,
  type BackgroundPatchPayload,
  type BackgroundLinks,
  type BackgroundWorkProgress,
  type BackgroundWorkRow,
  type BackgroundWorkStatus,
} from "../../session/background-index-protocol-types.js"
import { lostWithLane } from "../runtime/connection-failures.js"
import { releaseAfterLastRead } from "../session/held-read-release.js"
import { formatDuration, formatElapsed } from "../format.js"
import { createSessionReadingFamily, type SessionReadingFamily, type SessionViewStore } from "../session/session-reading-family.js"
import { markdownPreview } from "./markdown-preview.js"
import { WAITING_ON_PARENT } from "./session-controls.js"

/** The background index of one followed session. Loading lasts only until
 *  the first read of the session answers; after that the client holds rows,
 *  and an error keeps the rows it held when a later read failed. */
export type BackgroundIndexState = BackgroundLinks & (
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly rows: readonly BackgroundWorkRow[] }
  | { readonly status: "error"; readonly error: string; readonly rows?: readonly BackgroundWorkRow[] })

/** What a client's store holds for a followed session once a read answered or failed. */
export type HeldBackgroundIndex = Exclude<BackgroundIndexState, { readonly status: "loading" }>

const LOADING: BackgroundIndexState = { status: "loading" }
const NO_ROWS: readonly BackgroundWorkRow[] = []

/** The tabs of the agents list, in the order they show. */
export const BACKGROUND_TABS = [{ id: "agents", label: "Agents" }, { id: "commands", label: "Commands" }] as const
export type BackgroundTab = (typeof BACKGROUND_TABS)[number]["id"]

/** The groups of a tab, in the order they show. Commands have only the first and the last (PI-INTERACTION-092, PI-INTERACTION-327). */
const WORK_GROUPS = ["working", "failed", "unfinished", "finished"] as const
type WorkGroupKind = (typeof WORK_GROUPS)[number]

const GROUP_LABELS = { working: "Working", failed: "Failed", unfinished: "Unfinished", finished: "Finished" } as const satisfies { readonly [G in WorkGroupKind]: string }

/** The group of an agent's own state. `ended` is a state of commands alone. */
const GROUP_OF = {
  running: "working", waiting_on_parent: "working", failed: "failed", interrupted: "unfinished", partial: "unfinished",
  completed: "finished", stopped: "finished", cancelled: "finished", ended: "finished",
} as const satisfies { readonly [S in BackgroundWorkStatus]: WorkGroupKind }

/** How many families of a long Finished group show before the person asks for the rest. */
const FINISHED_PREVIEW = 5

/** One cell of the line that joins a nested row to its parent: a line that
 *  passes the row, one that also turns to it, the last turn, or no line. */
export type AgentRail = "pass" | "tee" | "elbow" | "none"

/** One agent as a client lists it. */
export interface AgentEntry {
  readonly row: BackgroundWorkRow
  /** One cell for each level above the row, from its root. Empty for a root. */
  readonly rails: readonly AgentRail[]
  /** Whether a line leaves the row toward the rows that hang from it. */
  readonly opens: boolean
}

/** One group of a tab, whose entries are agents or commands. */
export interface WorkGroup<Entry> {
  readonly kind: WorkGroupKind
  readonly label: string
  /** The rows of the group that are in its state themselves. */
  readonly count: number
  readonly entries: readonly Entry[]
  /** The control at the end of a long group: what it says, and whether it shows the rest or folds it. */
  readonly more?: { readonly label: string; readonly shown: boolean }
}

/** One tab of the agents list. */
export interface WorkList<Entry> {
  /** The groups that hold a row. */
  readonly groups: readonly WorkGroup<Entry>[]
  /** How many rows the tab holds, also those that a preview leaves out. */
  readonly count: number
}

/** Puts what a tab lists, given in start order, in its groups. Finished starts with the newest, and the other groups
 *  keep start order. An empty group is left out. */
function workGroups<Item>(items: readonly Item[], groupOf: (item: Item) => WorkGroupKind) {
  const held = Map.groupBy(items, groupOf)
  return WORK_GROUPS.flatMap((kind) => {
    const members = held.get(kind)
    return members === undefined ? [] : [{ kind, label: GROUP_LABELS[kind], members: kind === "finished" ? members.toReversed() : members }]
  })
}

const isAgent = (row: BackgroundWorkRow): boolean => row.kind !== "command"

const byStart = (a: BackgroundWorkRow, b: BackgroundWorkRow): number => a.startedAtMs - b.startedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** The runtime leaves the order to its clients. A row whose parent is not in
 *  `rows` is a root. */
function agentFamilies(rows: readonly BackgroundWorkRow[]): readonly (readonly AgentEntry[])[] {
  const agents = rows.filter(isAgent).toSorted(byStart)
  const ids = new Set(agents.map((row) => row.id))
  const children = Map.groupBy(agents, (row) => row.parentRowId !== undefined && ids.has(row.parentRowId) ? row.parentRowId : undefined)
  const family = (row: BackgroundWorkRow, above: readonly AgentRail[], own: readonly AgentRail[]): readonly AgentEntry[] => {
    const nested = children.get(row.id) ?? []
    const below = [...above, ...own.map((rail): AgentRail => rail === "tee" ? "pass" : "none")]
    return [
      { row, rails: [...above, ...own], opens: nested.length > 0 },
      ...nested.flatMap((child, index) => family(child, below, [index === nested.length - 1 ? "elbow" : "tee"])),
    ]
  }
  return (children.get(undefined) ?? []).map((root) => family(root, [], []))
}

/** The agents under the subagent of a session's own whose family `rows` holds. An entry that did not change keeps the
 *  object of `shown`, and a list that did not change is `shown`, so a client redraws only what changed. */
function nestedAgents(rows: readonly BackgroundWorkRow[], shown: readonly AgentEntry[] | undefined): readonly AgentEntry[] | undefined {
  const family = agentFamilies(rows).findLast((entries) => entries.length > 1)
  if (family === undefined) return undefined
  const held = new Map(shown?.map((entry) => [entry.row, entry]))
  const nested = family.slice(1).map((entry) => {
    const before = held.get(entry.row)
    return before !== undefined && before.opens === entry.opens && before.rails.join(" ") === entry.rails.join(" ") ? before : entry
  })
  return nested.length === shown?.length && nested.every((entry, index) => entry === shown[index]) ? shown : nested
}

/** The nested agents of one transcript, read by the launching call of a line. A subagent that started none has no
 *  entry. A publication reaches only the lines whose family changed (ARCH-SUBSTRATE-017). */
export interface NestedAgentsFeed {
  get(toolUseId: string): readonly AgentEntry[] | undefined
  subscribe(toolUseId: string, listener: (nested: readonly AgentEntry[] | undefined) => void): () => void
}

export function createNestedAgentsFeed(): NestedAgentsFeed & { publish(rows: readonly BackgroundWorkRow[]): void } {
  let held: ReadonlySet<BackgroundWorkRow> = new Set()
  // Every row of a family names the card of its root, so one call groups a subagent with all that hangs under it.
  const families = new Map<string, Set<BackgroundWorkRow>>()
  const lines = new Map<string, readonly AgentEntry[]>()
  const listeners = new Map<string, Set<(nested: readonly AgentEntry[] | undefined) => void>>()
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

/** The Agents tab from the rows of an index in any order. A family, which is
 *  a root with every row under it, stands whole in the first group that one
 *  of its rows belongs to, so a working or failed child stays in view.
 *  Finished shows a preview until `showAll`. */
export function agentsList(rows: readonly BackgroundWorkRow[], showAll: boolean): WorkList<AgentEntry> {
  const grouped = workGroups(agentFamilies(rows), (family) =>
    WORK_GROUPS.find((group) => family.some(({ row }) => GROUP_OF[row.status] === group)) ?? "finished")
  const groups = grouped.map(({ kind, label, members }): WorkGroup<AgentEntry> => {
    const count = members.flat().filter(({ row }) => GROUP_OF[row.status] === kind).length
    const long = kind === "finished" && members.length > FINISHED_PREVIEW
    return {
      kind, label, count,
      entries: (long && !showAll ? members.slice(0, FINISHED_PREVIEW) : members).flat(),
      ...(long ? { more: { label: showAll ? "Show fewer" : `Show all ${count}`, shown: showAll } } : {}),
    }
  })
  return { groups, count: rows.filter(isAgent).length }
}

/** How many commands a client draws before the person asks for the rest. */
interface CommandsLimit {
  /** Running commands take their places first and always show. The newest finished ones take the places left. */
  readonly limit: number
  readonly showAll: boolean
  /** Whether a finished command stays drawn past the limit, such as one whose output is open. */
  readonly keeps: (rowId: string) => boolean
}

/** The Commands tab from the rows of an index in any order, also with the commands that subagents run
 *  (PI-INTERACTION-327). Without `drawn` it shows every command. */
export function commandsList(rows: readonly BackgroundWorkRow[], drawn?: CommandsLimit): WorkList<BackgroundWorkRow> {
  const commands = rows.filter((row) => !isAgent(row)).toSorted(byStart)
  const working = commands.filter((row) => row.status === "running").length
  const groups = workGroups(commands, (row) => row.status === "running" ? "working" : "finished").map(({ kind, label, members }): WorkGroup<BackgroundWorkRow> => {
    const whole = { kind, label, count: members.length, entries: members }
    if (drawn === undefined || kind === "working" || commands.length <= drawn.limit) return whole
    if (drawn.showAll) return { ...whole, more: { label: "Show fewer", shown: true } }
    const entries = members.filter((row, place) => working + place < drawn.limit || drawn.keeps(row.id))
    const older = members.length - entries.length
    return older === 0 ? whole : { ...whole, entries, more: { label: `Show ${older} older ${older === 1 ? "command" : "commands"}`, shown: false } }
  })
  return { groups, count: commands.length }
}

/** The subagent that runs a command, whose session streams its output, or
 *  undefined for a command of the session whose list it is in. */
function commandSubagent(row: BackgroundWorkRow): string | undefined {
  return row.target?.kind === "session" ? row.target.sessionId : undefined
}

/** How many commands run, as the terminal's prompt bar counts them (PI-INTERACTION-314). */
export function runningCommandCount(state: BackgroundIndexState | undefined): number {
  return backgroundRows(state).filter((row) => !isAgent(row) && row.status === "running").length
}

/** What the session header says of its agents (PI-INTERACTION-314). */
export interface AgentsHeader {
  /** The count beside the Working heading. */
  readonly working: number
  readonly label: string
  /** The count of the session shown before, until the index of this one is read (PI-INTERACTION-298). */
  readonly updating?: true
}

/** The header's count of the shown session, or undefined for a session that
 *  has no agent, pending question or pull request. `shown` is what the header says now. */
export function agentsHeader(state: BackgroundIndexState | undefined, shown?: AgentsHeader, hasQuestion = false): AgentsHeader | undefined {
  if (state?.status === "loading" && !hasQuestion) return shown && { ...shown, updating: true }
  const rows = backgroundRows(state)
  if (!hasQuestion && !state?.pullRequests?.length && !state?.pullRequestsFailed && !rows.some(isAgent)) return undefined
  const working = rows.filter((row) => isAgent(row) && GROUP_OF[row.status] === "working").length
  return { working, label: working === 0 ? "Agents" : `${working} working` }
}

const STATUS_LABELS = {
  running: "Running",
  waiting_on_parent: WAITING_ON_PARENT,
  interrupted: SUBAGENT_INTERRUPTED_LABEL,
  completed: "Completed",
  partial: PARTIAL_LABEL,
  failed: "Failed",
  stopped: CANCELED_LABEL,
  cancelled: PARENT_CANCELED_LABEL,
  ended: "Ended",
} as const satisfies { readonly [S in BackgroundWorkStatus]: string }

/** A person stops a command but cancels a child, whose run ends for its parent.
 *  The same words name the command on its transcript row. */
export const COMMAND_END_LABELS = { stopped: STOPPED_LABEL, cancelled: CANCELED_LABEL } as const

/** How many names of running agents a workflow row lists before it counts the rest. */
const ACTIVE_NAMES = 3

/** The agents of a workflow that run, by name. Only a running workflow names
 *  them: an interrupt holds the agents it cut. */
function activeNames({ active }: BackgroundWorkProgress): string | undefined {
  if (active.length === 0) return undefined
  const more = active.length > ACTIVE_NAMES ? ` +${active.length - ACTIVE_NAMES} more` : ""
  return `${active.slice(0, ACTIVE_NAMES).join(", ")}${more} running`
}

/** The mark before a row's title: one for each state that reads apart. */
export type BackgroundMark = "running" | "waiting" | "done" | "failed" | "held" | "ended"

const MARK_OF = {
  running: "running", waiting_on_parent: "waiting", completed: "done", failed: "failed", interrupted: "held", partial: "held",
  stopped: "ended", cancelled: "ended", ended: "ended",
} as const satisfies { readonly [S in BackgroundWorkStatus]: BackgroundMark }

/** The states whose mark needs a name, because no words beside it say the state. */
export const MARK_LABELS = { running: "Running", done: "Completed", failed: "Failed", waiting: undefined, held: undefined, ended: undefined } as const satisfies { readonly [M in BackgroundMark]: string | undefined }

/** What an agent's row shows with its title. Each client lays the parts out. */
export interface AgentRowWords {
  readonly mark: BackgroundMark
  readonly kind: "Subagent" | "Workflow"
  readonly persona?: string
  /** How far a workflow is, how long a finished subagent worked, or the state in words. */
  readonly state: string
  /** Whether the mark of the row already says all that `state` says. */
  readonly plain: boolean
  readonly failed?: string
  readonly active?: string
  readonly model?: string
  /** One part for each unit of a running workflow, for a client that draws a bar. */
  readonly parts?: readonly WorkflowPart[]
}

/** What stands on the row of either kind of agent and over an opened one, and its state in words. */
export function agentState(row: Pick<BackgroundWorkRow, "status" | "progress">) {
  return { mark: MARK_OF[row.status], word: STATUS_LABELS[row.status], plain: row.status === "running" && row.progress === undefined }
}

interface NestedAgentWords {
  readonly mark: BackgroundMark
  readonly goal: string
  readonly fact: string
  readonly failed: boolean
}

/** The mark, the goal and the one fact of an agent under a subagent's line: how long it ran, or its state in words.
 *  The index holds no current step (ARCH-PROTOCOL-069). */
export function nestedAgentWords(row: BackgroundWorkRow): NestedAgentWords {
  const { mark, word } = agentState(row)
  return { mark, goal: markdownPreview(row.title) || row.title, fact: row.status === "completed" && row.durationMs !== undefined ? formatElapsed(row.durationMs) : word, failed: row.status === "failed" }
}

function workflowRowWords(row: BackgroundWorkRow): AgentRowWords {
  const { mark, word, plain } = agentState(row)
  const { progress } = row
  if (progress === undefined) return { mark, kind: "Workflow", state: word, plain }
  const running = row.status === "running"
  const active = running ? activeNames(progress) : undefined
  // The count of failed agents says that the workflow failed.
  const named = running || (row.status === "failed" && progress.failed > 0)
  return {
    mark, kind: "Workflow", plain,
    state: [...(named ? [] : [word]), `${progress.done} of ${progress.total} done`].join(" · "),
    ...(progress.failed > 0 ? { failed: `${progress.failed} failed` } : {}),
    ...(active === undefined ? {} : { active }),
    ...(running ? { parts: workflowParts(progress) } : {}),
  }
}

/** The words of an agent's row. `roles` is the role reading of its child, under the row's `roleSessionId`, which can
 *  name a newer model than the row. */
export function agentRowWords(row: BackgroundWorkRow, roles?: RoleAssignmentView): AgentRowWords {
  if (row.kind === "workflow") return workflowRowWords(row)
  const { mark, word, plain } = agentState(row)
  const { model, effort, runsFast } = servedBackgroundRow(row, roles)
  // Whole seconds, as the agent's card states the same time.
  const ran = row.durationMs === undefined ? undefined : formatElapsed(row.durationMs)
  return {
    mark, kind: "Subagent", plain,
    ...(row.persona === undefined ? {} : { persona: row.persona }),
    state: row.status === "completed" && ran !== undefined ? ran : [word, ...(ran === undefined ? [] : [ran])].join(" · "),
    ...(model === undefined ? {} : { model: modelSeatLabel({ model, effort, ...(runsFast ? { runsFast } : {}) }) }),
  }
}

type WorkflowPart = "done" | "failed" | "running" | "waiting"

function workflowParts({ done, total, failed, doneFailed = 0, running }: BackgroundWorkProgress): readonly WorkflowPart[] {
  const passed = done - doneFailed
  const rest = total - passed - failed - running
  return [
    ...Array.from({ length: passed }, () => "done" as const), ...Array.from({ length: failed }, () => "failed" as const),
    ...Array.from({ length: running }, () => "running" as const), ...Array.from({ length: rest }, () => "waiting" as const),
  ]
}

/** A row that can also say that its child runs fast now (PI-MODEL-106). */
type ServedBackgroundRow = BackgroundWorkRow & Pick<RuntimeRoleAssignmentEntry, "runsFast">

/** The row with the model that serves its child now. It keeps the model that the child was launched with until the
 *  child's role reading, under the row's `roleSessionId`, names a serving selection. */
function servedBackgroundRow(row: BackgroundWorkRow, roles: RoleAssignmentView | undefined): ServedBackgroundRow {
  const serving = sessionServingSelection(roles)
  return serving === undefined ? row : { ...row, model: serving.model, effort: serving.effort, ...(serving.runsFast ? { runsFast: true } : {}) }
}

/** What a command's row shows with its title, and whose output it shows. */
interface CommandRowWords {
  readonly mark: BackgroundMark
  readonly detail: string
  /** The subagent that runs the command (`commandSubagent`). */
  readonly subagent: string | undefined
}

/** What a command's row states beside its title: its status, the mark of a
 *  watch, the exit code of a command that ended by itself, and how long it
 *  ran. A stopped or canceled command shows no exit code: the code is the
 *  command's reaction to the stop, such as 143 from a trapped SIGTERM or the
 *  1 that Windows job termination sets, not its outcome. */
export function commandRowWords(row: BackgroundWorkRow): CommandRowWords {
  const endedByStop = row.status === "stopped" || row.status === "cancelled"
  const detail = [
    endedByStop ? COMMAND_END_LABELS[row.status] : STATUS_LABELS[row.status],
    row.watch ? "watch" : undefined,
    row.exitCode === undefined || endedByStop ? undefined : `exit ${row.exitCode}`,
    row.durationMs === undefined ? undefined : formatDuration(row.durationMs),
  ].filter((part) => part !== undefined).join(" · ")
  return { mark: MARK_OF[row.status], detail, subagent: commandSubagent(row) }
}

/** Stops or cancels a row through its launching call. False when the
 *  row admits neither. Rejects with the runtime's reason when the runtime
 *  refuses the Stop or Cancel, so the person sees why the row did not end. */
export async function stopBackgroundRow(client: Pick<AttachedRuntimeClient, "dispatch">, row: BackgroundWorkRow): Promise<boolean> {
  if (row.stop === undefined) return false
  const result = await client.dispatch({ type: "background.terminate", sessionId: row.stop.sessionId, toolUseId: row.stop.toolUseId })
  if (!result.ok) throw new Error(result.error)
  return true
}

/** The rows that a client holds of an index, also while a later read failed. */
export function backgroundRows(state: BackgroundIndexState | undefined): readonly BackgroundWorkRow[] {
  return state === undefined || state.status === "loading" ? NO_ROWS : state.rows ?? NO_ROWS
}

/** The Agents title of a child, even before the client opens its session. */
export function subagentTitle(state: BackgroundIndexState | undefined, sessionId: string): string | undefined {
  return backgroundRows(state).find(row => row.kind === "subagent" && row.id === sessionId)?.title
}

/** The state of a followed session's index from what the client's store holds for it. */
export function backgroundIndexState(held: HeldBackgroundIndex | undefined): BackgroundIndexState {
  return held ?? LOADING
}

/** The rows held after one row patch: a changed row replaces the row with its id, or joins the index. */
function foldBackgroundPayload(rows: readonly BackgroundWorkRow[], payload: Exclude<BackgroundPatchPayload, { kind: "background.links.updated" }>): readonly BackgroundWorkRow[] {
  if (payload.kind === "background.row.removed") return rows.filter((row) => row.id !== payload.rowId)
  const at = rows.findIndex((row) => row.id === payload.row.id)
  return at === -1 ? [...rows, payload.row] : rows.with(at, payload.row)
}

/** Follows the background index of each session a client views
 *  (ARCH-PROTOCOL-069): one read when the client follows the session, then
 *  row patches that change the held rows in place. A read that fails keeps
 *  the rows held and states the error; the family's recovery reads again
 *  with backoff. The client's store holds the indexes, and `admits` names
 *  the sessions the client follows, so the patches of every other session
 *  the runtime broadcasts cost nothing. A read follows the session for this
 *  connection, so a retired session, and every session at `dispose`, sends
 *  `background.release` once its last read settled. */
export function createBackgroundIndexReadings(options: {
  readonly client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane">
  readonly views: SessionViewStore<HeldBackgroundIndex>
  readonly admits: (sessionId: string) => boolean
  readonly changed?: () => void
}): SessionReadingFamily {
  const { client, views } = options
  // The read that started last for each followed session. Only its failure
  // states an error, so a retired read that fails late never replaces the
  // rows that a newer read answered.
  const lastReads = new Map<string, Promise<unknown>>()
  const family: SessionReadingFamily = createSessionReadingFamily<"background", BackgroundPatchPayload, HeldBackgroundIndex>({
    domain: "background",
    cursor: backgroundCursor,
    client,
    readsOneSession: true,
    async query(sessionIds) {
      const sessionId = sessionIds[0]
      if (sessionId === undefined) return { snapshotPosition: 0, views: [] }
      const read = client.query({ type: "sessionBackgroundWork", sessionId })
      lastReads.set(sessionId, read)
      try {
        const { snapshotPosition, ...index } = await read
        const held = index.pullRequests === undefined ? views.get(sessionId) : undefined
        const view: HeldBackgroundIndex = {
          status: "ready", ...index,
          ...(held?.pullRequests ? { pullRequests: held.pullRequests } : {}),
          ...(held?.pullRequestsFailed ? { pullRequestsFailed: true } : {}),
        }
        return { snapshotPosition, views: [{ sessionId, view }] }
      } catch (cause) {
        // A read lost with its lane is read again on the next lane.
        if (!lostWithLane(cause) && lastReads.get(sessionId) === read) {
          const held = views.get(sessionId)
          views.set(sessionId, { ...held, status: "error", error: errorMessage(cause) })
          options.changed?.()
        }
        throw cause
      }
    },
    isPayload: isBackgroundPayload,
    payloadView: (payload, current) => {
      const rows = current?.rows ?? []
      if (payload.kind === "background.links.updated") {
        const { kind: _, ...links } = payload
        return { status: "ready", rows, ...links }
      }
      return { ...current, status: "ready", rows: foldBackgroundPayload(rows, payload) }
    },
    admits: options.admits,
    views,
    ...(options.changed === undefined ? {} : { changed: options.changed }),
  })

  function unfollow(sessionId: string): void {
    const lastRead = lastReads.get(sessionId)
    if (lastRead === undefined) return
    lastReads.delete(sessionId)
    releaseAfterLastRead({
      lastRead,
      // The client can follow the session again before its last read settles.
      free: () => !lastReads.has(sessionId),
      release: async () => { await client.dispatch({ type: "background.release", sessionId }) },
    })
  }

  return {
    ...family,
    retire(sessionId) {
      family.retire(sessionId)
      unfollow(sessionId)
    },
    dispose() {
      family.dispose()
      // A Map visits each entry once even when `unfollow` deletes the one it is on.
      for (const sessionId of lastReads.keys()) unfollow(sessionId)
    },
  }
}
