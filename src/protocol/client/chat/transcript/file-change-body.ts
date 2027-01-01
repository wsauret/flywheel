import type { MutationEvidence, MutationFileEvidence, MutationDisplayFileEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import { MUTATION_EVIDENCE_BUDGET } from "../../../../infra/substrate/file-mutations/mutation-evidence-schema.js"
import { changeHeading, mutationFileNames, mutationPresentation, mutationRunning, proposedFileNames } from "../../../../infra/substrate/output/tools/tool-row-header.js"
import { formatConflictMarkers, formatNotAppliedFiles } from "../../../../infra/substrate/file-mutations/not-applied-files.js"
import { TOOL_PREVIEW_LINE_LIMIT, type ProvisionalDiff, type ProvisionalDiffFile, type ToolPresentation } from "../../../../infra/substrate/events/output-blocks.js"
import type { FrontendToolEntry, FrontendToolStreamingText } from "../../../runtime/app-service-types.js"
import type { HydratedOutputBlockBody } from "../../../transcript/transcript-protocol-types.js"
import { MUTATION_FILE_PREVIEW_BYTES, type MutationFilesEntry } from "../../../session/mutation-evidence-protocol-types.js"
import { lineCountWords } from "../../../git/diff/line-counts.js"
import { parsePatch } from "../../../git/diff/patch.js"
import { formatBytes } from "../attachments.js"
import type { MutationFilesView, MutationPatchView } from "./mutation-evidence.js"
import { isSkillChangeEntry } from "../../../transcript/notice-rows.js"

export type FileChangeBody =
  | { readonly kind: "actual"; readonly mutationEvidence: MutationEvidence; readonly pendingProposal?: Extract<FileChangeBody, { kind: "proposed" }> }
  | { readonly kind: "advisory"; readonly message: string }
  | { readonly kind: "proposed"; readonly proposedDiff: ProvisionalDiff }
  | { readonly kind: "unavailable" }

interface FileDiffRow {
  readonly id: string
  readonly kind: "add" | "remove" | "context"
  readonly text: string
  readonly partial: boolean
  readonly oldLine?: number
  readonly newLine?: number
}

export interface FileDiffFile {
  readonly id: string
  readonly path?: string
  readonly action: "add" | "delete" | "update"
  readonly presentation: "write" | "edit"
  readonly movePath?: string
  readonly rows: readonly FileDiffRow[]
  readonly renderedLines: number
  /** Source omissions plus retained rows outside the selected window. */
  readonly omittedLines: number
  readonly sourceOmittedLines: number
  readonly expanded: boolean
  readonly evidence?: MutationFileEvidence | MutationDisplayFileEvidence
  readonly evidenceStatus?: MutationPatchView["status"] | "omitted"
  readonly omissionReason?: OmissionReason
}

/** The qualifier after a changed path. A move shows its destination instead. */
export function diffFileAnnotation(file: { readonly action?: FileDiffFile["action"]; readonly movePath?: string }): string | undefined {
  if (file.movePath !== undefined) return undefined
  return file.action === "add" ? "(new)" : file.action === "delete" ? "(deleted)" : undefined
}

/** Whether the preview hides retained content, from a proposal row count or a metadata page entry.
 * The patch reader can still be idle when the preview already shows every row. */
export function diffPreviewTruncated(source: number | Extract<MutationFilesEntry, { kind: "applied" | "display" }>): boolean {
  if (typeof source === "number") return source > TOOL_PREVIEW_LINE_LIMIT
  const { file, preview } = source
  if (file.patch.kind !== "retained" || file.retainedLines === 0) return false
  if (file.retainedLines > TOOL_PREVIEW_LINE_LIMIT || !preview) return true
  if (patchDiffRows(preview).length < file.retainedLines) return true
  // The byte bound drops incomplete rows except when it cuts the very first one.
  if (file.retainedLines !== 1 || preview.endsWith("\n")) return false
  // A JSON escape can leave up to five unused bytes when the next character does not fit.
  const longestEscape = 6
  return file.patch.reference.bytes > MUTATION_FILE_PREVIEW_BYTES
    || new TextEncoder().encode(JSON.stringify(preview)).length + longestEscape > MUTATION_FILE_PREVIEW_BYTES
}

export type OmissionReason = Extract<MutationFileEvidence["patch"], { readonly kind: "omitted" }>["reason"]

/** How every client names the reason that a file's diff is not shown. */
export const OMISSION_REASON_TEXT = {
  sensitive: "sensitive",
  target_over_bound: "too large to record",
  call_over_budget: "over the call's diff limit",
} as const satisfies { readonly [reason in OmissionReason]: string }

/** The size of the content that a change wrote or removed, such as `293 KB written`, when its evidence holds it. */
function changedSizeText({ evidence }: Pick<FileDiffFile, "evidence">): string | undefined {
  const written = evidence?.after
  const size = written ?? evidence?.before
  return size ? `${formatBytes(size.bytes)} ${written ? "written" : "removed"}` : undefined
}

/** What every client states in place of the diff of a file whose evidence holds none, such as a binary file. */
export function missingDiffText(file: Pick<FileDiffFile, "evidence">): string {
  const size = file.evidence?.patch.kind === "unavailable" ? changedSizeText(file) : undefined
  return size === undefined ? "Change evidence is unavailable" : `${size}, no diff to show`
}

/** Why every client shows no diff of a file whose patch was omitted, with the size of its change. */
export function omittedDiffText(file: Pick<FileDiffFile, "evidence">, reason: OmissionReason): string {
  return [OMISSION_REASON_TEXT[reason], changedSizeText(file)].filter((part) => part !== undefined).join(", ")
}

/** The line every client shows below the files of a change that lists only part of them, or undefined when it lists
 *  them all. It states them as part of all changed files, because a removed directory's own count includes the files
 *  it held that are not listed. */
export function unlistedFilesText({ applied, unknownChanges = 0, unlistedFiles }: MutationEvidence): string | undefined {
  if (unlistedFiles === undefined) return undefined
  return `${unlistedFiles} of ${applied + unknownChanges} changed files not listed (limit ${MUTATION_EVIDENCE_BUDGET.files} per call)`
}

/** Selects actual metadata without reading patches. A pendingProposal remains explicitly
 * proposed until the caller has actual bytes to show; it is never an applied diff.
 * Any row with evidence discloses it, such as a memory call its saved text and a review notice its skill files. */
export function selectFileChangeBody(
  tool: FrontendToolEntry,
  streaming: FrontendToolStreamingText | undefined,
  hydrated?: HydratedOutputBlockBody,
): FileChangeBody {
  const body = hydrated?.blockId === `tool:${tool.id}` ? hydrated : undefined
  const mutationEvidence = body?.mutationEvidence ?? tool.mutationEvidence
  if (mutationEvidence !== undefined && presentsEvidence(tool)) {
    const proposedDiff = streaming !== undefined && "proposedDiff" in streaming
      ? streaming.proposedDiff : tool.proposedDiff ?? body?.proposedDiff
    return {
      kind: "actual", mutationEvidence,
      ...(proposedDiff === undefined ? {} : { pendingProposal: { kind: "proposed" as const, proposedDiff } }),
    }
  }
  if (isShellMutationEntry(tool)) return { kind: "unavailable" }
  if (tool.fileChangeKind === undefined || tool.status === "error") return { kind: "unavailable" }
  if (tool.status === "completed") return { kind: "unavailable" }
  if (streaming?.previewCheck !== undefined) {
    return { kind: "advisory", message: streaming.previewCheck }
  }
  const proposedDiff = streaming !== undefined && "proposedDiff" in streaming
    ? streaming.proposedDiff
    : tool.proposedDiff ?? body?.proposedDiff
  if (proposedDiff !== undefined) return { kind: "proposed", proposedDiff }
  return { kind: "unavailable" }
}

/** Whether a row is a shell command whose input declared that it mutates project
 *  files. It is one from the moment that declaration streams, before its
 *  changes land, and stays one when it settles without changing a file. */
export function isShellMutationEntry(tool: Pick<FrontendToolEntry, "declaresMutation">): boolean {
  return tool.declaresMutation === true
}

/** Whether a settled call changed no file. Its evidence can still name the files that it did not apply. */
export function landedNothing(evidence: MutationEvidence | undefined): boolean {
  return evidence === undefined || (evidence.applied === 0 && evidence.omissions === 0)
}

/** Shows settled command output when a declared mutation has no landed evidence.
 * Active foreground or managed work keeps its existing running presentation. */
export function showsShellMutationOutput(
  tool: FrontendToolEntry,
  active: boolean,
  hydrated?: HydratedOutputBlockBody,
): boolean {
  if (!isShellMutationEntry(tool) || tool.status === "pending" || tool.status === "streaming"
    || active) return false
  const body = selectFileChangeBody(tool, undefined, hydrated)
  return body.kind !== "actual" || landedNothing(body.mutationEvidence)
}

/** Whether a row renders as a file-change card, with per-file evidence leading its
 *  body: a registered file change, or a shell command that declared mutations.
 *  Every client routes a row to its file-change presentation through this. */
export function presentsAsFileChange(tool: Pick<FrontendToolEntry, "declaresMutation" | "fileChangeKind">): boolean {
  return tool.fileChangeKind !== undefined || isShellMutationEntry(tool)
}

/** Whether a row opens to the recorded evidence of what its call wrote. False for a call that wrote something other
 *  than text, such as a picture: its evidence has no diff. */
export function presentsEvidence(tool: Pick<FrontendToolEntry, "action" | "declaresMutation" | "fileChangeKind">): boolean {
  return presentsAsFileChange(tool) || tool.action !== "file_write"
}

type ShellMutationRow = Pick<FrontendToolEntry, "declaresMutation" | "mutationEvidence" | "presentation" | "status">

/** Whether a shell mutation's row still shows the running line: its input is
 *  arriving, or `active` foreground or managed work runs it, and no change has
 *  landed. A compact row retains the same bounded evidence metadata. */
export function isShellMutationRunning(tool: Omit<ShellMutationRow, "presentation">, active: boolean): boolean {
  return isShellMutationEntry(tool) && mutationRunning(tool, active)
}

/** Names a running shell mutation as an Edit headed by its summary or else
 *  the running line, never its command (PI-AGENT-017), landed shell files as
 *  Write when all were added and otherwise Edit, and a shell mutation that
 *  settled with nothing landed as the plain command it ran. */
export function rowPresentation(tool: ShellMutationRow, active: boolean = false): ToolPresentation {
  return isShellMutationEntry(tool) ? mutationPresentation(tool, active) : tool.presentation
}

/** What a row's header shows after its name: the summary of a call that
 *  states one, in place of its detail (PI-INTERACTION-198), else the detail. */
export function rowHeadline(presentation: ToolPresentation): string {
  return presentation.summary ?? presentation.detail
}

/** The command that opening a row shows above its output: the command of a
 *  call whose row shows its summary in place of it (PI-INTERACTION-198),
 *  absent until the command arrives. It reads the call's own presentation,
 *  not the row's, so a shell mutation discloses its command also while it
 *  runs and after its files land, when its row names an edit. */
export function disclosedCommand(tool: Pick<FrontendToolEntry, "presentation">): string | undefined {
  const { summary, detail } = tool.presentation
  return summary === undefined || detail === "" ? undefined : detail
}

export type FileWritePolicy = "all" | "added" | "none"

/** Selects source presentation for Write tools and landed shell or skill additions, never patch additions. Landed evidence
 *  shows source only for an added file under either policy; "all" also covers a streaming Write proposal. */
export function rowWritePolicy(tool: Pick<FrontendToolEntry, "fileChangeKind" | "declaresMutation"> & { readonly name?: string }): FileWritePolicy {
  return tool.fileChangeKind === "create" ? "all" : isShellMutationEntry(tool) || isSkillChangeEntry(tool) ? "added" : "none"
}

/** The files a shell mutation changed, as one line, once its changes land; the
 *  row's detail then names files rather than a command. */
export function shellMutationFiles(tool: Pick<FrontendToolEntry, "mutationEvidence">): string | undefined {
  return tool.mutationEvidence !== undefined ? fileChangeDetail({ kind: "actual", mutationEvidence: tool.mutationEvidence })
    : undefined
}

/** The line a row shows, open or folded, for files a mutating command changed
 *  on the same lines as a concurrent project change: the published file holds
 *  conflict markers around those lines. The command's model-facing result
 *  states them with the same line. */
export function conflictMarkersNotice(evidence: MutationEvidence): string {
  return formatConflictMarkers({ total: evidence.conflictMarkers,
    samples: evidence.samples.filter(sample => sample.kind === "applied" && sample.conflictMarkers).map(sample => sample.path) }, "client")
}

/** The line a row shows, open or folded, for files whose change a mutating
 *  command made but Flywheel kept out of the project, with each reason. The
 *  command's model-facing result states them with the same line. */
export function notAppliedNotice(evidence: MutationEvidence): string {
  // SAFETY: buildMutationEvidence copies the required reason from every not_applied entry into its sample.
  return formatNotAppliedFiles({ total: evidence.notApplied,
    samples: evidence.samples.flatMap(sample => sample.kind === "not_applied" ? [{ path: sample.path, reason: sample.reason! }] : []) }, "client")
}

/** The warning lines a row shows, open or folded, for its mutation evidence:
 *  the files that got conflict markers, then the files kept out of the
 *  project. A row with neither shows none. */
export function mutationEvidenceNotices(evidence: MutationEvidence | undefined): readonly string[] {
  if (evidence === undefined) return []
  return [
    ...(evidence.conflictMarkers > 0 ? [conflictMarkersNotice(evidence)] : []),
    ...(evidence.notApplied > 0 ? [notAppliedNotice(evidence)] : []),
  ]
}

/** The files a change touches, as the one line a collapsed row can say about
 *  it. A file tool's presentation has no detail of its own: the paths sit in
 *  the diff, and a row whose diff is folded away then reads as a bare "Edit".
 *  Actual and proposed bodies both know their files; an advisory or an
 *  unavailable body names none. */
export function fileChangeDetail(body: FileChangeBody): string | undefined {
  if (body.kind === "actual") return mutationFileNames(body.mutationEvidence)
  return body.kind === "proposed" ? proposedFileNames(body.proposedDiff) : undefined
}

/** The names on a closed file change, or undefined to keep the ordinary
 * heading. Compact rows retain evidence even when they omit the body. */
export function fileChangeHeading(tool: FrontendToolEntry, body: FileChangeBody): string | undefined {
  const evidence = body.kind === "actual" ? body.mutationEvidence : tool.mutationEvidence
  return changeHeading(tool, evidence, body.kind === "proposed" ? body.proposedDiff : undefined)
}

/** The lines that an applied file change added and removed, for the row that names its files, with the words that a
 *  screen reader says for them. Undefined when nothing landed or no line changed, and when the evidence holds only part
 *  of the diff, because its totals then count too few lines. */
export function fileChangeLines(tool: FrontendToolEntry, body: FileChangeBody): (ReturnType<typeof lineCountWords> & { readonly spoken: string }) | undefined {
  const evidence = body.kind === "actual" ? body.mutationEvidence : tool.mutationEvidence
  if (evidence === undefined || evidence.applied === 0 || evidence.omissions > 0
    || tool.watchCommand || fileChangeHeading(tool, body) === undefined) return undefined
  const { addedLines, removedLines } = evidence
  if (addedLines === 0 && removedLines === 0) return undefined
  const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`
  return {
    ...lineCountWords(addedLines, removedLines),
    spoken: addedLines === 0 ? `${lines(removedLines)} removed`
      : `${lines(addedLines)} added${removedLines === 0 ? "" : `, ${removedLines} removed`}`,
  }
}

type RemovedDirectoryEntry = Extract<MutationFilesEntry, { kind: "removed_directory" }>

/** One removed directory's line: `scratch/dl/ (delete, 454 files, 12 MB)`. */
function removedDirectoryLabel(directory: Pick<RemovedDirectoryEntry, "displayPath" | "files" | "bytes">): string {
  return `${directory.displayPath}/ (delete, ${directory.files} file${directory.files === 1 ? "" : "s"}, ${formatBytes(directory.bytes)})`
}

interface RemovedDirectoryGroup {
  readonly directory: RemovedDirectoryEntry
  readonly label: string
  readonly members: readonly number[]
}

/** The loaded removed directories of a manifest page and where each file shows. */
export interface RemovedDirectoryGroups {
  /** Each directory with its line, such as `scratch/dl/ (delete, 454 files, 12 MB)`, and the indexes of the
   *  `files` it held, which show only under it. */
  readonly directories: readonly RemovedDirectoryGroup[]
  /** The indexes of the `files` that show at their own place. */
  readonly ungrouped: readonly number[]
}

/** Group `files` under the removed directory that holds them. Canonical paths decide, because a display
 *  path relative to an execution directory inside or above the directory loses the prefix relation. */
export function removedDirectoryGroups(entries: readonly MutationFilesEntry[], files: readonly { readonly path: string }[]): RemovedDirectoryGroups {
  const directories = entries.flatMap(entry => entry.kind === "removed_directory" ? [{ directory: entry, label: removedDirectoryLabel(entry), members: new Array<number>() }] : [])
  const ungrouped: number[] = []
  for (const [index, file] of files.entries()) {
    const group = directories.find(({ directory }) => file.path.startsWith(`${directory.path}/`) || file.path.startsWith(`${directory.path}\\`))
    if (group) group.members.push(index)
    else ungrouped.push(index)
  }
  return { directories, ungrouped }
}

/** The rows of one file's canonical unified diff, without its hunk heads. */
function patchDiffRows(unifiedDiff: string): Omit<FileDiffRow, "id" | "partial">[] {
  return parsePatch(unifiedDiff).rows.flatMap((row) => row.kind === "hunk" ? [] : [{
    kind: row.change === "same" ? "context" : row.change,
    text: row.text,
    ...(row.old === undefined ? {} : { oldLine: row.old }),
    ...(row.new === undefined ? {} : { newLine: row.new }),
  }])
}

/** Preserves producer row identities and unknown coordinates without inventing line numbers. */
function parseProvisionalDiffRows(file: ProvisionalDiffFile) {
  const rows: FileDiffRow[] = []
  let omittedLines = 0
  for (const hunk of file.hunks) {
    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    omittedLines += hunk.omittedBefore + hunk.omittedAfter
    for (const line of hunk.lines) {
      rows.push({
        ...line,
        ...(line.kind !== "add" && oldLine !== undefined ? { oldLine } : {}),
        ...(line.kind !== "remove" && newLine !== undefined ? { newLine } : {}),
      })
      if (line.kind !== "add" && oldLine !== undefined) oldLine += 1
      if (line.kind !== "remove" && newLine !== undefined) newLine += 1
    }
  }
  return { rows, omittedLines }
}

/** The patch text that an expanded file shows. The page preview is the patch from its first hunk header, cut to the
 * collapsed bounds, so its last line can be a cut prefix. It stays until the loaded bytes cover it, also when their read
 * fails: expanding a file never takes a row away. */
function expandedPatchText(patch: string | undefined, preview: string | undefined): string | undefined {
  if (patch === undefined || preview === undefined) return patch ?? preview
  const start = patch.search(/^@@/m)
  return start >= 0 && patch.length - start >= preview.length ? patch : preview
}

/** Derives independent sections from a proposal or one reader-owned page.
 * Missing bytes stay inside an actual section. This function never requests content. */
export function fileDiffFiles(
  body: FileChangeBody,
  expanded: boolean | ((file: { readonly id: string; readonly path?: string }) => boolean) = false,
  writes: FileWritePolicy = "none",
  evidenceView?: { readonly files: MutationFilesView; readonly patch?: MutationPatchView },
): FileDiffFile[] {
  if (body.kind === "unavailable" || body.kind === "advisory") return []
  if (body.kind === "actual") {
    return evidenceView?.files.files.flatMap(entry => {
      if (entry.kind !== "applied" && entry.kind !== "display") return []
      const file = entry.file
      const patch = file.patch.kind === "retained" && evidenceView.patch?.reference.root === file.patch.reference.root
        && evidenceView.patch.reference.sha256 === file.patch.reference.sha256 && evidenceView.patch.reference.bytes === file.patch.reference.bytes
        ? evidenceView.patch : undefined
      const isExpanded = typeof expanded === "function" ? expanded({ id: file.path, path: file.displayPath }) : expanded
      // A collapsed file shows its page preview, so it has its final rows before any patch read.
      const text = isExpanded ? expandedPatchText(patch?.text, entry.preview) : entry.preview
      const allRows = text === undefined ? [] : patchDiffRows(text)
      const selected = isExpanded ? allRows : allRows.slice(0, TOOL_PREVIEW_LINE_LIMIT)
      const readStatus = isExpanded ? patch?.status ?? "idle" as const : entry.preview === undefined ? "idle" as const : "ready" as const
      return [{
        id: file.path, path: file.displayPath,
        action: file.change === "added" ? "add" as const : file.change === "removed" ? "delete" as const : "update" as const,
        // Landed evidence shows only an added file as source; a Write that replaced a file shows its real diff.
        presentation: writes !== "none" && file.change === "added" ? "write" as const : "edit" as const,
        rows: selected.map((row, index) => ({
          ...row, id: `${file.path}:${index}`,
          partial: isExpanded && patch !== undefined && text === patch.text && !patch.complete && !patch.text.endsWith("\n") && index === allRows.length - 1,
        })),
        renderedLines: file.retainedLines, sourceOmittedLines: file.omittedLines,
        omittedLines: file.omittedLines + file.retainedLines - selected.length,
        expanded: isExpanded, evidence: file,
        evidenceStatus: file.patch.kind === "omitted" || file.patch.kind === "unavailable" ? file.patch.kind : readStatus,
        ...(file.patch.kind === "omitted" ? { omissionReason: file.patch.reason } : {}),
      }]
    }) ?? []
  }
  const files = body.proposedDiff.files.map((file) => ({ ...file, ...parseProvisionalDiffRows(file) }))
  return files.map((file) => {
    const isExpanded = typeof expanded === "function" ? expanded(file) : expanded
    const rows = isExpanded ? file.rows : file.rows.slice(0, TOOL_PREVIEW_LINE_LIMIT)
    return {
      id: file.id,
      ...(file.path !== undefined ? { path: file.path } : {}),
      action: file.action,
      presentation: writes === "all" ? "write" : "edit",
      ...("movePath" in file && file.movePath !== undefined ? { movePath: file.movePath } : {}),
      rows,
      renderedLines: file.rows.length,
      sourceOmittedLines: file.omittedLines,
      omittedLines: file.omittedLines + file.rows.length - rows.length,
      expanded: isExpanded,
    }
  })
}
