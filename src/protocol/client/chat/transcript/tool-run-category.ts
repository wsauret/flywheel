import type { ToolEntry, ToolPresentation } from "../../../../infra/substrate/events/output-blocks.js"
import type { ToolAction } from "../../../../infra/definitions/workflow/workflow-types.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../runtime/app-service-types.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import { isShellMutationEntry, presentsAsFileChange } from "./file-change-body.js"
import type { MutationFilesView } from "./mutation-evidence.js"
import type { StretchMember } from "./transcript-model.js"
import { isReviewNoticeEntry, isStretchNoticeEntry } from "../../../transcript/notice-rows.js"

/** The one rule for which tool calls fold into a run, which reads merge into
 *  one row, and how a run is counted in its heading, so the terminal and the
 *  web client group and head a transcript the same way. */

type ToolRunCategory = "explore" | "exec" | "execute"

/** The group of one call, decided by the display action on its row (each
 *  tool's `action` in the tool display registry), in this order:
 *
 *  | Row                                       | Group   |
 *  |-------------------------------------------|---------|
 *  | edit, write, or declared shell mutation   | none    |
 *  | inside a `code` script, or `code` itself  | execute |
 *  | `shell_exec`, `ui_meta` (bookkeeping),    | exec    |
 *  | `benchmark_run`, `handoff_write`          |         |
 *  | `file_read`, `list`, `search`             | explore |
 *  | any other action                          | none    |
 *
 *  Consecutive calls with a group form one run under one counting heading
 *  (`toolGroupSummaryParts`); a call with no group is a row of its own. The
 *  group decides only membership and the heading, not spacing: the terminal
 *  keeps every row of a run compact and spaces apart only a row that shows a
 *  body, such as disclosed output, an inline script, or a diff.
 *
 *  Any other action is Ask User, or a subagent steer or
 *  resume. A subagent dispatch and a workflow call
 *  never reach here: they project as agent blocks first. A row with no
 *  action, from a runtime older than its client, is a row of its own. */
export function toolRunCategoryFor(tool: {
  readonly name: string
  readonly action?: ToolAction | undefined
  readonly runCategoryOverride?: "execute" | undefined
  readonly declaresMutation?: FrontendToolEntry["declaresMutation"]
}): ToolRunCategory | null {
  if (isShellMutationEntry(tool) || tool.action === "file_edit" || tool.action === "file_write") return null
  if (tool.runCategoryOverride) return tool.runCategoryOverride
  // A lookup explores whatever its tool is, so a read of the code tool's
  // contract is a compact read, not a script call (PI-AGENT-131).
  if (tool.action === "file_read" || tool.action === "list" || tool.action === "search") return "explore"
  // The code tool folds as an execute carrier in every path, including one
  // that passes the raw block without an override.
  if (tool.name === "code") return "execute"
  if (tool.action === "shell_exec" || tool.action === "ui_meta" || tool.action === "benchmark_run" || tool.action === "handoff_write") return "exec"
  return null
}

/** A read that names something can merge with its neighbours. An eager read
 *  also merges before its name arrives so the existing row grows in place.
 *  Completed argument-less rows have nothing to fold. */
export function mergeableRead(tool: {
  readonly action?: ToolAction | undefined
  readonly presentation: ToolPresentation
  readonly status: ToolEntry["status"]
}): boolean {
  return tool.action === "file_read" && (tool.presentation.detail !== "" || tool.status === "streaming")
}

/** A file-linked row abbreviates to its basename; a row that names a resource
 *  (skill ids, `skill_id/path`) carries no link and keeps its identifier whole. */
export function readRowLabel(tool: { readonly presentation: ToolPresentation; readonly linkUri?: string | undefined }): string {
  const detail = tool.presentation.detail
  return tool.linkUri ? detail.slice(detail.lastIndexOf("/") + 1) : detail
}

/** The absolute path of the file a read row read, from the file link the
 *  runtime put on it, so a client can open that file. A read that names a
 *  resource, such as a skill, carries no file link and has no path. */
export function readRowPath(tool: { readonly action?: ToolAction | undefined; readonly linkUri?: string | undefined }): string | undefined {
  if (tool.action !== "file_read" || tool.linkUri?.startsWith("file:") !== true) return undefined
  const path = decodeURIComponent(new URL(tool.linkUri).pathname)
  // A Windows file URL keeps a slash before its drive letter.
  return /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path
}

/** Two or more consecutive reads by one tool, shown as one row that names
 *  each thing read, so a transcript that read twelve files in a row is one
 *  line of file names and not twelve rows of "Read". A repeated file with
 *  different ranges shows each range, which is why the agent read it twice. */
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
      if (candidate?.kind !== "tool" || !mergeableRead(candidate) || candidate.presentation.name !== first.presentation.name) break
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
      presentation: { name: first.presentation.name, detail: members.map(readRowLabel).join(", ") },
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

/** Counts displayed calls and unique project file mutations, not child work
 *  and not a stretch notice's row, which is no call of the agent. */
export function toolWorkCounts(rows: readonly FrontendToolEntry[], metadata: ReadonlyMap<string, MutationFilesView> = new Map()) {
  const children = rows.filter((row) => !isStretchNoticeEntry(row))
  const commands = children.filter((child) => child.action === "shell_exec" && !isShellMutationEntry(child)).length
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
 *  A shell mutation counts as a tool. Nonzero command exits count as
 *  failures; blocked calls do not, since their own rows state why they wait. */
export function toolGroupSummaryParts(members: readonly StretchMember[]) {
  const children = members.filter(member => member.kind === "tool")
  const counts = toolWorkCounts(children)
  const { commands, failed, interrupted } = counts
  const tools = counts.tools + members.filter(member => member.kind === "userMessage").length
  const parts: string[] = []
  if (commands > 0) parts.push(`ran ${count(commands, "a command", "commands")}`)
  if (tools > 0) parts.push(`used ${count(tools, "a tool", "tools")}`)
  if (parts.length === 0) {
    const updates = members.filter(member => member.kind === "system" ? member.watch !== undefined : member.kind === "tool" && !isReviewNoticeEntry(member)).length
    if (updates > 0) parts.push(count(updates, "1 watch update", "watch updates"))
  }
  const tally = parts.join(", ")
  return { heading: tally.charAt(0).toUpperCase() + tally.slice(1), commands, tools, failed, interrupted }
}
