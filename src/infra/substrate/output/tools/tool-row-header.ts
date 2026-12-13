import type { ToolAction } from "../../../definitions/workflow/workflow-types.js"
import type { ToolEntry, ToolPresentation } from "../../events/output-blocks.js"
import type { MutationEvidence } from "../../file-mutations/mutation-evidence.js"
import { formatFileSamples, mutationEvidenceItems } from "../../file-mutations/not-applied-files.js"

const FILE_ACTIONS = new Set<ToolAction>(["file_read", "file_write", "file_edit", "handoff_write"])

/** Only a linked file can omit its directory. Keep any line selector after the basename. */
export function linkedToolDetail(action: ToolAction, detail: string, linkUri: string | undefined): string {
  return linkUri && FILE_ACTIONS.has(action) ? detail.slice(detail.lastIndexOf("/") + 1) : detail
}

/** The bounded list of files a landed change names on its row. */
export function mutationFileNames(evidence: MutationEvidence): string | undefined {
  const items = mutationEvidenceItems(evidence)
  return items.total === 0 ? undefined : formatFileSamples(items, { kind: evidence.notApplied > 0 ? "mixed" : "changed", audience: "client" })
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
