import type { ToolEntry, ToolPresentation } from "../../../../infra/substrate/events/output-blocks.js"
import type { ToolAction } from "../../../../infra/definitions/workflow/workflow-types.js"
import { canonicalize } from "../../../../infra/providers/canonical-name.js"
import { fileName, readHeading, SKILL_ROW_NAMES, withoutSelector } from "../../../../infra/substrate/output/tools/tool-row-header.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../runtime/app-service-types.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import { isRefusedLaunchEntry } from "../../../transcript/refused-launch.js"
import { isShellMutationEntry, landedNothing, rowHeadline } from "./file-change-body.js"
import type { StretchMember } from "./transcript-model.js"
import { isReviewNoticeEntry, isSkillChangeEntry, isStretchNoticeEntry } from "../../../transcript/notice-rows.js"
import { skillChangePresentation } from "../../../transcript/review-notice.js"

/** Shared transcript grouping and heading counts, plus the compact read
 *  rows used on agent cards. */
type ToolRunCategory = "explore" | "exec" | "execute"

type GroupTool = Pick<FrontendToolEntry, "name" | "action" | "declaresMutation" | "mutationEvidence" | "background" | "endedAt" | "watchCommand" | "fileChangeKind" | "personShell"> & {
  readonly status?: FrontendToolEntry["status"]
  readonly runCategoryOverride?: "execute" | undefined
}

// A background launch completes before its command. Settlement records the
// end of that work, or the watch outcome, separately from the launch.
function shellEdit(tool: GroupTool): boolean {
  if (!isShellMutationEntry(tool)) return false
  if (tool.mutationEvidence || tool.status === "pending" || tool.status === "streaming") return true
  return tool.watchCommand ? tool.watchCommand.outcome === undefined : tool.background === true && tool.endedAt === undefined
}

/** An edit, a write or a handoff, whose outcome a reader follows call by call. */
function producesFile(tool: GroupTool): boolean {
  return tool.fileChangeKind !== undefined || tool.action === "file_edit" || tool.action === "file_write" || tool.action === "handoff_write"
}

/** A person's commands, file changes, handoffs and provisional questions sit outside routine calls.
 * A file change or handoff that failed and landed nothing is a routine call (PI-INTERACTION-224).
 * Agent cards and the actual questions are separate block kinds. */
export function toolRunCategoryFor(tool: GroupTool): ToolRunCategory | null {
  if (shellEdit(tool) || tool.personShell) return null
  if (producesFile(tool) && !(tool.status === "error" && landedNothing(tool.mutationEvidence))) return null
  if (tool.action === "ask_user" && (tool.status === "pending" || tool.status === "streaming")) return null
  if (tool.runCategoryOverride) return tool.runCategoryOverride
  // A lookup of the code tool's contract explores rather than runs a script.
  if (tool.action === "file_read" || tool.action === "list" || tool.action === "search" || tool.action === "web_search") return "explore"
  return tool.name === "code" ? "execute" : "exec"
}

/** The call wrote a picture, which its row shows without a click (PI-INTERACTION-223). Any other row with images,
 * such as a screenshot or a read, starts closed. */
export function showsMadePicture(tool: { readonly action: ToolAction; readonly imageCount?: number | undefined }): boolean {
  return tool.action === "file_write" && (tool.imageCount ?? 0) > 0
}

interface ReadEntry {
  readonly name?: string
  readonly action?: ToolAction | undefined
  readonly presentation: ToolPresentation
  readonly linkUri?: string | undefined
}

/** A read can merge as soon as it names its target. Eager file reads can
 * join before their path arrives. A checkpoint without a section reads the overview. */
export function mergeableRead(tool: ReadEntry & {
  readonly status: ToolEntry["status"]
}): boolean {
  if (tool.presentation.readKind !== undefined || tool.name === "checkpoint_read") return true
  if (tool.presentation.detail === "" && tool.status !== "streaming") return false
  if (tool.action !== "file_read") return false
  return tool.presentation.name !== SKILL_ROW_NAMES.family
}

function readsFile(tool: ReadEntry): boolean {
  if (tool.name === undefined) return tool.linkUri !== undefined
  return canonicalize(tool.name) === "read"
}

/** The expanded target retains line ranges and the full skill resource id. */
export function readRowLabel(tool: ReadEntry): string {
  const { detail } = tool.presentation
  if (tool.name === "checkpoint_read" && !detail) return "Overview"
  return readsFile(tool) ? fileName(detail) : detail
}

/** The closed target, without a file selector or a skill resource's directory. */
export function readSummaryLabel(tool: FrontendToolEntry): string {
  return readHeading(tool) ?? tool.presentation.detail
}

/** Only file reads link to project files. Skill resource calls also supply
 * a path, but that path is relative to the package, not the project. */
export function readRowPath(tool: Pick<ReadEntry, "name" | "action" | "linkUri">): string | undefined {
  if (tool.action !== "file_read" || tool.linkUri?.startsWith("file:") !== true) return undefined
  if (tool.name !== undefined && canonicalize(tool.name) !== "read") return undefined
  const path = withoutSelector(decodeURIComponent(new URL(tool.linkUri).pathname))
  // A Windows file URL keeps a slash before its drive letter.
  return /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path
}

/** Repeated calls of one tool on one line (PI-INTERACTION-254). A line of
 *  reads names each target and opens every read together. A line of other
 *  calls states their count and what their rows share, and opens to those rows. */
export interface CallLine<Call extends FrontendToolEntry = FrontendToolEntry> {
  readonly kind: "callLine"
  /** The first member's identity, so a single call and the line it grows into
   *  are one row for the life of the transcript. */
  readonly id: string
  readonly reads: boolean
  /** The tool's name, then the targets of the reads, the words that the
   *  rows share, or the first call's own text when they share none. */
  readonly presentation: { readonly name: string; readonly detail: string }
  /** The number of calls, such as `×50`.
   *  Absent for reads, which name every target. */
  readonly count?: string
  /** What every row ends with, such as the model in parentheses. */
  readonly ending?: string
  /** How many calls failed, as `(31 failed)`. Absent when none did. */
  readonly failures?: string
  /** Active while a member still runs; the first read's error otherwise
   *  wins, then an interruption, then completed. Other calls state their
   *  failures in `failures` alone. */
  readonly status: "active" | "error" | "interrupted" | "completed"
  readonly errorMessage?: string
  /** The only member that still runs. A closed line offers its controls. */
  readonly running?: FrontendToolEntry
  readonly members: readonly Call[]
}

export type RunRow = FrontendToolEntry | CallLine

/** A message or a notice that a client shows as a call keeps its native
 *  identity in `disclosureId`. It is not a call, so it never joins a line. */
type FoldEntry = FrontendOutputBlock & { readonly disclosureId?: string }

function callFailed(call: FrontendToolEntry): boolean {
  return call.status === "error" || (call.exitCode !== undefined && call.exitCode !== 0 && !call.noMatch)
}

/** A subagent or workflow launch. One that a script makes is a call of its tool. */
function launchesChild(call: FrontendToolEntry): boolean {
  return isRefusedLaunchEntry(call) || call.action === "task_subagent" || call.name === "workflow"
}

/** The tool that a call shares a line with, or undefined for a row of its own.
 *  There a waiting call states its reason, a failed edit, write, handoff,
 *  question or launch does too (PI-INTERACTION-224), and a background command its
 *  state and Stop (PI-INTERACTION-139). */
function lineTool(call: FrontendToolEntry): string | undefined {
  const { name, readKind } = call.presentation
  if (mergeableRead(call)) return `read:${name}:${readKind}`
  if (call.status === "blocked" || call.background || call.watchCommand) return undefined
  if (callFailed(call) && (producesFile(call) || call.action === "ask_user" || launchesChild(call))) return undefined
  return `${call.name}:${name}`
}

/** A quoted or bracketed part is one word, so shared text never ends inside it. */
const WORDS = /"[^"]*"|\([^()]*\)|\[[^[\]]*\]|\S+/g

/** The text of a row on one line. The parentheses that end it are apart,
 *  because a result adds them, such as the model that answered. */
function rowText(call: FrontendToolEntry) {
  const whole = rowHeadline(call.presentation).replace(/\s+/g, " ").trim()
  const [, body = whole, result] = /^(.*\S) (\([^()]*\))$/.exec(whole) ?? []
  return { body, result }
}

function sharedWords(left: string, right: string): string {
  const others = right.matchAll(WORDS)
  let end = 0
  for (const word of left.matchAll(WORDS)) {
    if (others.next().value?.[0] !== word[0]) break
    end = word.index + word[0].length
  }
  return left.slice(0, end)
}

function sharedLastWords(texts: readonly string[]): string {
  const [first = [], ...others] = texts.map(text => text.match(WORDS) ?? [])
  let length = 0
  while (length < first.length && others.every(words => words.at(-1 - length) === first.at(-1 - length))) length += 1
  return first.slice(first.length - length).join(" ")
}

/** Compare the name, not the iteration number or the hex id of the item. */
function mask(body: string): string {
  return body.replace(/\b(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{4,})\b|\d+/gi, part => /\d/.test(part) ? "#" : part)
}

/** Bounded Levenshtein test. After skipping equal ends, the first mismatch
 *  costs one substitution, insertion or deletion. At most two levels branch. */
function repeats(a: string, b: string, edits = Math.min(2, Math.floor(Math.min(a.length, b.length) / 4))): boolean {
  if (a === b) return true
  if (!edits || Math.abs(a.length - b.length) > edits) return false
  let start = 0
  while (a[start] === b[start]) start++
  let left = a.length
  let right = b.length
  while (left > start && right > start && a[left - 1] === b[right - 1]) {
    left--
    right--
  }
  if (Math.max(left, right) - start <= edits) return true
  if (edits === 1) return false
  return repeats(a.slice(start + 1, left), b.slice(start + 1, right), edits - 1)
    || repeats(a.slice(start + 1, left), b.slice(start, right), edits - 1)
    || repeats(a.slice(start, left), b.slice(start + 1, right), edits - 1)
}

interface LineDraft<Call extends FrontendToolEntry = FrontendToolEntry> {
  readonly tool: string
  readonly members: [Call, ...Call[]]
  readonly reads: boolean
  /** The first named member. A call can still be waiting for its input. */
  first: { body: string; masked: string } | undefined
}

function matches(line: LineDraft, next: LineDraft): boolean {
  if (line.tool !== next.tool) return false
  if (!line.first || !next.first) return true
  const { body, masked } = next.first
  if (next.members[0].status === "streaming" && (body || line.members.length > 1) && line.first.body.startsWith(body)) return true
  return repeats(line.first.masked, masked)
}

/** Keep the first round in display order. No more than eight calls can
 *  participate, and a match consumes both rounds. */
function foldCycle<Call extends FrontendToolEntry>(recent: readonly LineDraft<Call>[]): LineDraft<Call>[] | undefined {
  for (let size = 2; size <= 4 && recent.length >= 2 * size; size++) {
    const first = recent.slice(-2 * size, -size)
    const second = recent.slice(-size)
    // SAFETY: the two slices have the same length.
    if (!first.every((line, i) => matches(line, second[i]!))) continue
    if (first.some((line, i) => first.slice(0, i).some(other => matches(other, line)))) continue
    for (const [i, line] of first.entries()) {
      // SAFETY: the second round holds one single call per first-round line.
      const next = second[i]!
      line.members.push(next.members[0])
      line.first ??= next.first
    }
    return first
  }
}

function callLine<Call extends FrontendToolEntry>({ members, reads, first: nameText }: LineDraft<Call>): CallLine<Call> {
  const first = members[0]
  const { name } = first.presentation
  const running = members.filter(member => member.status === "pending" || member.status === "streaming")
  const failed = members.filter(callFailed).length
  const failedRead = reads ? members.find(member => member.status === "error") : undefined
  const base = {
    kind: "callLine", id: blockIdentity(first), members, reads,
    status: running.length > 0 ? "active" : failedRead ? "error" : members.some(member => member.status === "interrupted") ? "interrupted" : "completed",
    ...(failedRead?.status === "error" ? { errorMessage: failedRead.errorMessage } : {}),
    ...(failed > 0 ? { failures: `(${failed} failed)` } : {}),
    ...(running.length === 1 && running[0] ? { running: running[0] } : {}),
  } as const
  if (reads) return { ...base, presentation: { name, detail: members.map(readSummaryLabel).join(", ") } }
  const texts = members.map(member => ({ ...rowText(member), status: member.status }))
  const bodies = texts.flatMap(({ body, status }) =>
    !body || (status === "streaming" && nameText?.body.startsWith(body)) ? [] : [body])
  const prefix = bodies.length ? bodies.reduce(sharedWords) : nameText?.body ?? ""
  const suffix = sharedLastWords(bodies.map(body => body.slice(prefix.length)))
  const detail = prefix && suffix ? `${prefix} … ${suffix}` : prefix || suffix || nameText?.body || ""
  const results = new Set(texts.flatMap(({ result, status }) => status === "completed" || result ? [result] : []))
  const ending = results.size === 1 ? [...results][0] : undefined
  return { ...base, presentation: { name, detail }, count: `×${members.length}`, ...(ending ? { ending } : {}) }
}

/** Fold adjacent repeats and short, repeated cycles in first-round order.
 *  An unrelated call ends the cycle. Reads of one kind share every target. */
export function foldCallRows<Entry extends FoldEntry>(entries: readonly Entry[]): (Entry | CallLine<Entry & FrontendToolEntry>)[] {
  return foldRows(entries, false)
}

/** Compact cards cannot disclose calls. Only adjacent reads share a row there. */
export function foldReadRows(entries: readonly FrontendToolEntry[]): RunRow[] {
  return foldRows(entries, true)
}

function isCall(entry: FoldEntry): entry is FrontendToolEntry {
  return entry.kind === "tool" && entry.disclosureId === undefined
}

function foldRows<Entry extends FoldEntry>(entries: readonly Entry[], readsOnly: boolean): (Entry | CallLine<Entry & FrontendToolEntry>)[] {
  type Draft = LineDraft<Entry & FrontendToolEntry>
  const rows: { readonly entry: Entry; readonly line?: Draft }[] = []
  let cycle: Draft[] | undefined
  let position = 0
  let previous: Draft | undefined
  const recent: Draft[] = []
  for (const entry of entries) {
    const call = isCall(entry) ? entry : undefined
    const tool = call && lineTool(call)
    if (!call || tool === undefined || (readsOnly && !mergeableRead(call))) {
      rows.push({ entry })
      previous = undefined
      cycle = undefined
      recent.length = 0
      continue
    }
    const body = rowText(call).body
    const unnamed = body === "" && (call.status === "pending" || call.status === "error")
    const next: Draft = { tool, reads: mergeableRead(call), members: [call], first: unnamed ? undefined : { body, masked: mask(body) } }
    const expected = cycle?.[position]
    if (cycle && expected && matches(expected, next)) {
      previous = expected
      position = (position + 1) % cycle.length
    } else if (previous && (matches(previous, next) || (previous.reads && previous.tool === tool))) {
      // An adjacent repeat can start a new cycle, but cannot complete a round.
      recent.length = 0
      if (!cycle) recent.push(previous)
    } else {
      rows.push({ entry, line: next })
      recent.push(next)
      if (recent.length > 8) recent.shift()
      cycle = foldCycle(recent)
      if (cycle) {
        rows.length -= cycle.length
        recent.length = 0
        position = 0
      }
      previous = cycle?.at(-1) ?? next
      continue
    }
    previous.first ??= next.first
    previous.members.push(call)
  }
  return rows.map(({ entry, line }) => line && line.members.length > 1 ? callLine(line) : entry)
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? one : `${n} ${many}`
}

/** Bind the active and settled headings to one count of operations, not distinct files.
 * A shell edit counts as a tool. A nonzero exit counts as a failure except
 * for a search that found nothing (PI-INTERACTION-238). */
export function toolGroupTally(members: readonly StretchMember[]) {
  let commands = 0
  let reads = 0
  let searches = 0
  let listings = 0
  let other = 0
  let failed = 0
  let interrupted = 0
  let updates = 0
  for (const member of members) {
    if (member.kind === "system") {
      if (member.watch) updates++
      else if (skillChangePresentation(member)) other++
      continue
    }
    if (member.kind === "userMessage") {
      other++
      continue
    }
    if (isStretchNoticeEntry(member) && !isSkillChangeEntry(member)) {
      if (!isReviewNoticeEntry(member)) updates++
      continue
    }
    if (callFailed(member)) failed++
    if (member.status === "interrupted") interrupted++
    if (member.action === "shell_exec" && !shellEdit(member)) commands++
    else if (member.action === "file_read" || mergeableRead(member)) reads++
    else if (member.action === "search" || member.action === "web_search") searches++
    else if (member.action === "list") listings++
    else other++
  }
  const tools = reads + searches + listings + other
  const parts: string[] = []
  if (commands) parts.push(count(commands, "1 command", "commands"))
  if (reads) parts.push(count(reads, "1 read", "reads"))
  if (searches) parts.push(count(searches, "1 search", "searches"))
  if (listings) parts.push(count(listings, "1 listing", "listings"))
  if (other) parts.push(count(other, "1 tool", "tools"))
  if (!parts.length && updates) parts.push(count(updates, "1 watch update", "watch updates"))
  const label = parts.join(", ")
  const past: string[] = []
  if (!reads && !searches && !listings) {
    if (commands) past.push(`Ran ${count(commands, "a command", "commands")}`)
    if (other) past.push(`${commands ? "used" : "Used"} ${count(other, "1 tool", "tools")}`)
  }
  const settled = past.join(", ") || label
  const outcomes: string[] = []
  if (failed) outcomes.push(`${failed} failed`)
  if (interrupted) outcomes.push(`${interrupted} interrupted`)
  const outcome = outcomes.length ? `(${outcomes.join(", ")})` : ""
  const compactOutcome = interrupted ? `(${interrupted} interrupted)` : ""
  return (active: boolean) => ({
    commands, tools, failed, interrupted, heading: active ? label : settled, outcome, compactOutcome,
  })
}

/** The heading and outcome counts for settled work, including folded turns. */
export function toolGroupSummaryParts(members: readonly StretchMember[]) {
  const { outcome: _outcome, compactOutcome: _compactOutcome, ...summary } = toolGroupTally(members)(false)
  return summary
}
