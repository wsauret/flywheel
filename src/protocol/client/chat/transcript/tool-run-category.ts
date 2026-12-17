import type { ToolEntry, ToolPresentation } from "../../../../infra/substrate/events/output-blocks.js"
import type { ToolAction } from "../../../../infra/definitions/workflow/workflow-types.js"
import { canonicalize } from "../../../../infra/providers/canonical-name.js"
import { fileName, readHeading, SKILL_ROW_NAMES, withoutSelector } from "../../../../infra/substrate/output/tools/tool-row-header.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../runtime/app-service-types.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import { isShellMutationEntry, presentsAsFileChange } from "./file-change-body.js"
import type { MutationFilesView } from "./mutation-evidence.js"
import type { StretchMember } from "./transcript-model.js"
import { isReviewNoticeEntry, isSkillChangeEntry, isStretchNoticeEntry } from "../../../transcript/notice-rows.js"
import { skillChangePresentation } from "../../../transcript/review-notice.js"

/** Shared transcript grouping and heading counts, plus the compact read
 *  rows used on agent cards. */
type ToolRunCategory = "explore" | "exec" | "execute"

type GroupTool = Pick<FrontendToolEntry, "name" | "declaresMutation" | "mutationEvidence" | "background" | "endedAt" | "watchCommand" | "fileChangeKind" | "personShell"> & {
  readonly status?: FrontendToolEntry["status"]
  readonly action?: ToolAction | undefined
  readonly runCategoryOverride?: "execute" | undefined
}

// A background launch completes before its command. Settlement records the
// end of that work, or the watch outcome, separately from the launch.
function shellEdit(tool: GroupTool): boolean {
  if (!isShellMutationEntry(tool)) return false
  if (tool.mutationEvidence || tool.status === "pending" || tool.status === "streaming") return true
  return tool.watchCommand ? tool.watchCommand.outcome === undefined : tool.background === true && tool.endedAt === undefined
}

/** A person's commands, file changes, handoffs and provisional questions sit outside routine calls.
 * Agent cards and the actual questions are separate block kinds. */
export function toolRunCategoryFor(tool: GroupTool): ToolRunCategory | null {
  if (shellEdit(tool) || tool.fileChangeKind || tool.action === "file_edit" || tool.action === "file_write") return null
  if (tool.personShell || tool.action === "handoff_write") return null
  if (tool.action === "ask_user" && (tool.status === "pending" || tool.status === "streaming")) return null
  if (tool.runCategoryOverride) return tool.runCategoryOverride
  // A lookup of the code tool's contract explores rather than runs a script.
  if (tool.action === "file_read" || tool.action === "list" || tool.action === "search" || tool.action === "web_search") return "explore"
  return tool.name === "code" ? "execute" : "exec"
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
  if (tool.name === "note_read") return true
  if (tool.action !== "file_read") return false
  return tool.presentation.name !== SKILL_ROW_NAMES.list && tool.presentation.name !== SKILL_ROW_NAMES.family
}

function readsFile(tool: ReadEntry): boolean {
  if (tool.name === undefined) return tool.linkUri !== undefined
  return canonicalize(tool.name) === "read" || tool.name === "note_read"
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

/** Consecutive reads of one kind. Repeated targets retain separate members
 * and reveal their individual ranges when the row opens. */
export interface ReadRun {
  readonly kind: "readRun"
  /** The first member's identity, so a single read and the run it grows into
   *  are one row for the life of the transcript. */
  readonly id: string
  readonly presentation: { readonly name: string; readonly detail: string }
  /** Active while a member still runs; the first member's error otherwise
   *  wins, then an interruption, then completed. */
  readonly status: "active" | "error" | "interrupted" | "completed"
  readonly errorMessage?: string
  readonly members: readonly FrontendToolEntry[]
}

export type RunRow = FrontendToolEntry | ReadRun

/** Folds consecutive reads in place. A message or notice breaks the sequence
 *  and keeps its native identity, as does a call that did not merge. */
export function foldReadRuns<Entry extends FrontendOutputBlock>(children: readonly Entry[]): (Entry | ReadRun)[] {
  const rows: (Entry | ReadRun)[] = []
  for (let index = 0; index < children.length;) {
    const first = children[index]
    if (first === undefined) break
    if (first.kind !== "tool" || !mergeableRead(first)) {
      rows.push(first)
      index += 1
      continue
    }
    const members: FrontendToolEntry[] = []
    for (let cursor = index; cursor < children.length; cursor += 1) {
      const candidate = children[cursor]
      if (candidate?.kind !== "tool" || !mergeableRead(candidate) || candidate.presentation.name !== first.presentation.name
        || candidate.presentation.readKind !== first.presentation.readKind) break
      members.push(candidate)
    }
    index += members.length
    if (members.length === 1) {
      rows.push(first)
      continue
    }
    const failed = members.find((member) => member.status === "error")
    const status = members.some((member) => member.status === "pending" || member.status === "streaming")
      ? "active"
      : failed !== undefined ? "error" : members.some((member) => member.status === "interrupted") ? "interrupted" : "completed"
    rows.push({
      kind: "readRun",
      id: blockIdentity(first),
      presentation: { name: first.presentation.name, detail: members.map(readSummaryLabel).join(", ") },
      status,
      ...(failed?.status === "error" ? { errorMessage: failed.errorMessage } : {}),
      members,
    })
  }
  return rows
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? one : `${n} ${many}`
}

/** Counts displayed calls and unique project file mutations, not child work. */
export function toolWorkCounts(rows: readonly FrontendToolEntry[], metadata: ReadonlyMap<string, MutationFilesView> = new Map()) {
  const children = rows.filter((row) => !isStretchNoticeEntry(row) || isSkillChangeEntry(row))
  const commands = children.filter((child) => child.action === "shell_exec" && !shellEdit(child)).length
  const tools = children.length - commands
  const failed = children.filter((child) => child.status === "error" || (child.exitCode !== undefined && child.exitCode !== 0)).length
  const interrupted = children.filter((child) => child.status === "interrupted").length
  const fileCalls = children.filter(presentsAsFileChange)
  const complete = fileCalls.every(child => (child.mutationEvidence === undefined && !metadata.has(child.id))
    || (metadata.get(child.id)?.status === "ready" && metadata.get(child.id)?.nextOffset === null))
  const editedFiles = new Set(fileCalls.flatMap(child =>
    metadata.get(child.id)?.files.flatMap(entry => entry.kind === "applied" || entry.kind === "display" ? [entry.file.path] : entry.kind === "omitted" ? [entry.path] : []) ?? [])).size
  return { commands, tools, failed, interrupted, editedFiles, complete }
}

/** The counting heading of a run, such as "Ran 2 commands, used 3 tools",
 *  with the counts a client shows after it as "(1 failed, 1 interrupted)".
 *  A shell edit counts as a tool. Nonzero command exits count as
 *  failures; blocked calls do not, since their own rows state why they wait. */
export function toolGroupSummaryParts(members: readonly StretchMember[]) {
  const children = members.filter(member => member.kind === "tool")
  const counts = toolWorkCounts(children)
  const { commands, failed, interrupted } = counts
  const tools = counts.tools + members.filter(member => member.kind === "userMessage" || (member.kind === "system" && skillChangePresentation(member))).length
  const parts: string[] = []
  if (commands > 0) parts.push(`ran ${count(commands, "a command", "commands")}`)
  if (tools > 0) parts.push(`used ${count(tools, "1 tool", "tools")}`)
  if (parts.length === 0) {
    const updates = members.filter(member => member.kind === "system" ? member.watch !== undefined : member.kind === "tool" && !isReviewNoticeEntry(member)).length
    if (updates > 0) parts.push(count(updates, "1 watch update", "watch updates"))
  }
  const tally = parts.join(", ")
  return { heading: tally.charAt(0).toUpperCase() + tally.slice(1), commands, tools, failed, interrupted }
}
