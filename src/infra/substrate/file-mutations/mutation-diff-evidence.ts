import { mutationDiffLineCounts, type MutationDiff } from "./mutation-diff.js"
import { buildMutationEvidence, createMutationDiffBudget, spendDiffBytes, type MutationEvidence, type MutationEvidenceEntry } from "./mutation-evidence.js"
import { buildSessionContent, type StageSessionContentNodes } from "../session-content.js"

type DisplayEntry = Extract<MutationEvidenceEntry, { kind: "display" | "omitted" }>

/** Stage an already-retained display diff of one tool call without reconstructing endpoint content.
 * The descriptors provide no filesystem or Undo authority. Storage failures reject. */
export async function buildMutationDiffEvidence(
  diff: MutationDiff,
  mutationId: string,
  stage: StageSessionContentNodes,
): Promise<MutationEvidence> {
  return buildMutationEvidence(await buildMutationDiffEntries(diff, mutationId, stage), stage)
}

/** The display entry of each patch of one tool call, whose diff budget decides which patches are kept. A display entry names no endpoints, so it authorizes no Undo. */
export async function buildMutationDiffEntries(
  diff: MutationDiff,
  mutationId: string,
  stage: StageSessionContentNodes,
): Promise<DisplayEntry[]> {
  const entries: DisplayEntry[] = []
  const budget = createMutationDiffBudget()
  for (const file of diff.files) {
    const reason = budget.diffs > 0 ? spendDiffBytes(file.unifiedDiff, budget) : "call_over_budget"
    if (!reason) budget.diffs -= 1
    const counts = mutationDiffLineCounts(reason ? "" : file.unifiedDiff)
    const omittedLines = reason ? 0 : file.omittedLines ?? 0
    entries.push({
      kind: "display",
      file: {
        version: 1, mutationId, path: file.path, displayPath: file.path,
        change: file.change,
        retainedLines: counts.rendered, renderedLines: counts.rendered + omittedLines, omittedLines,
        addedLines: counts.added, removedLines: counts.removed, conflictMarkers: false,
        patch: reason ? { kind: "omitted", reason } : { kind: "retained", reference: await buildSessionContent(file.unifiedDiff, stage) },
      },
    })
  }
  for (const omission of diff.omissions) {
    entries.push({
      kind: "omitted", path: omission.path, displayPath: omission.path, reason: omission.reason,
    })
  }
  return entries
}
