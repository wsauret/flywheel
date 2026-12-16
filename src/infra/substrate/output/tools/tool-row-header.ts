import type { ToolAction } from "../../../definitions/workflow/workflow-types.js"
import { canonicalize } from "../../../providers/canonical-name.js"
import type { ProvisionalDiff, ToolEntry, ToolPresentation } from "../../events/output-blocks.js"
import type { MutationEvidence } from "../../file-mutations/mutation-evidence.js"
import { formatFileSamples, mutationEvidenceItems } from "../../file-mutations/not-applied-files.js"

const FILE_ACTIONS = new Set<ToolAction>(["file_read", "file_write", "file_edit"])

/** Skill operations share a registered action. Their canonical display names
 * distinguish the reads from a list or a call without a known operation. */
export const SKILL_ROW_NAMES = {
  family: "Read Skill",
  list: "List Skills",
  load: "Load Skill",
  resource: "Read Skill Resource",
} as const

/** A display name for a path from either host platform. */
export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
}

/** Only the last component has a read selector. An ancestor or a Windows drive
 * in a resolved file link can itself contain a colon. */
export function withoutSelector(path: string): string {
  const colon = path.indexOf(":", Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
  return colon < 0 ? path : path.slice(0, colon)
}

/** Override the ordinary detail only for file targets and the checkpoint overview.
 * A lookup can have the machine name of a file tool without naming a file. */
export function readHeading(tool: Pick<ToolEntry, "name" | "presentation" | "linkUri">): string | undefined {
  const { name, detail, readKind } = tool.presentation
  if (readKind !== undefined) return undefined
  if (tool.name === "checkpoint_read" && !detail) return "Overview"
  if (name === SKILL_ROW_NAMES.resource) {
    const path = tool.linkUri?.startsWith("file:") ? decodeURIComponent(new URL(tool.linkUri).pathname) : detail
    return fileName(path)
  }
  return canonicalize(tool.name) === "read" || tool.name === "note_read" ? withoutSelector(fileName(detail)) : undefined
}

/** Only a linked file can omit its directory. Keep any line selector after the basename. */
export function linkedToolDetail(action: ToolAction, detail: string, linkUri: string | undefined): string {
  return linkUri && FILE_ACTIONS.has(action) ? fileName(detail) : detail
}

/** The bounded list of files a landed change names on its row. */
export function mutationFileNames(evidence: MutationEvidence, name?: (path: string) => string): string | undefined {
  const items = mutationEvidenceItems(evidence, name)
  return items.total === 0 ? undefined : formatFileSamples(items, { kind: evidence.notApplied > 0 ? "mixed" : "changed", audience: "client" })
}

/** Name each proposed file before joining: a path itself can contain commas. */
export function proposedFileNames(diff: ProvisionalDiff, name: (path: string) => string = path => path): string | undefined {
  const paths = diff.files.flatMap(file => file.path === undefined ? [] : [name(file.path)])
  return paths.length > 0 ? paths.join(", ") : undefined
}

/** An Edit or Write heading prefers landed files to proposals. A shell command
 * without a change and tools with their own summaries keep their normal text. */
export function changeHeading(tool: ToolEntry, evidence: MutationEvidence | undefined, proposal: ProvisionalDiff | undefined): string | undefined {
  if (!tool.declaresMutation && (tool.presentation.summary !== undefined || (tool.fileChangeKind === undefined
    && tool.action !== "file_edit" && tool.action !== "file_write"))) return undefined
  if (evidence) return mutationFileNames(evidence, fileName)
  if (tool.declaresMutation) return undefined
  return (proposal && proposedFileNames(proposal, fileName)) ?? (tool.presentation.detail ? fileName(tool.presentation.detail) : undefined)
}

type MutationRow = Pick<ToolEntry, "mutationEvidence" | "presentation" | "status">

/** A declared mutation stops showing its running line as soon as its evidence lands. */
export function mutationRunning(tool: Omit<MutationRow, "presentation">, active: boolean): boolean {
  return tool.mutationEvidence === undefined && (active || tool.status === "pending" || tool.status === "streaming")
}

/** A declared shell mutation shows an edit while running, then the files it changed.
 *  A command that settled without evidence keeps its ordinary command header. */
export function mutationPresentation(tool: MutationRow, active: boolean): ToolPresentation {
  if (mutationRunning(tool, active)) {
    const { summary } = tool.presentation
    return { name: "Edit", detail: "bash command is running…", ...(summary === undefined ? {} : { summary }) }
  }
  const evidence = tool.mutationEvidence
  if (evidence === undefined) return tool.presentation
  const writesOnly = evidence.added > 0 && evidence.modified === 0 && evidence.removed === 0 && evidence.retainedFiles > 0
  return { name: writesOnly ? "Write" : "Edit", detail: mutationFileNames(evidence) ?? tool.presentation.detail }
}
