import { canonicalize } from "../../../../infra/providers/canonical-name.js"
import type { ToolEntry } from "../../../../infra/substrate/events/output-blocks.js"
import { sanitizeExternalText } from "../../../../infra/substrate/output/control-characters.js"
import { mutationEvidenceSummaryDisplayPaths, provisionalDiffDisplayPaths } from "../../../../infra/substrate/output/display-paths.js"
import { agentCallHeader } from "../../../../infra/substrate/output/newest-call.js"
import { deferredAgentMeta } from "../../../../infra/substrate/output/projector/deferred-agent-meta.js"
import { extractFilePath } from "../../../../infra/substrate/output/projector/structured-event-tool-materializer.js"
import { nestedExecutePresentation } from "../../../../infra/substrate/output/projector/execute-presentation.js"
import { invocationBodyField } from "../../../../infra/substrate/output/tools/invocation-body.js"
import { childRowDisplayFields, measuredEnd, selectToolResultBody } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"
import { blockedStatusLine, launderToolError } from "../../../../infra/substrate/output/output-formatter.js"
import { toFileUri } from "../../../../infra/platform/files/paths.js"
import { contractReadRow, declaredMutationField, getToolDisplay, resolveToolRowPresentation, targetSessionField } from "../../../../infra/substrate/output/tools/tool-display-registry.js"
import type { ToolResultDisplayMeta } from "./tool-result-display-meta.js"
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js"
import { createProvisionalDiffInput } from "../../../../infra/substrate/output/streaming/provisional-diff-input.js"

const LEGACY_RESULT_TRUNCATION_MARKER = "[Historical result content truncated]"

/** An ok call settles as completed, or as waiting with the line its result
 *  states, such as a held message. */
function settledOk<Base extends Omit<ToolEntry, "status">>(base: Base, meta: ToolResultDisplayMeta | undefined): ToolEntry {
  return meta?.statusMessage === undefined ? { ...base, status: "completed" } : { ...base, status: "blocked", statusMessage: meta.statusMessage }
}

/** A failed command can still have published changes. The result status
 *  never decides which files its header names. */
function resultFields(meta: ToolResultDisplayMeta | undefined, executionCwd: string, timestamp: number) {
  return {
    ...childRowDisplayFields(meta ?? {}),
    ...(meta?.mutationEvidence ? { mutationEvidence: mutationEvidenceSummaryDisplayPaths(meta.mutationEvidence, executionCwd) } : {}),
    ...(meta?.watchCommand ? { watchCommand: meta.watchCommand } : {}),
    ...(meta?.background !== undefined ? { background: meta.background } : {}),
    ...measuredEnd(timestamp, meta?.ranMs),
    ...(meta?.endedAt !== undefined ? { endedAt: meta.endedAt } : {}),
    ...(meta?.endedAs !== undefined ? { endedAs: meta.endedAs } : {}),
  }
}

/** Projects one decoded nested Code call, including its available result
 *  body: `resultContent` is the full text its result fact recorded. */
export function projectHistoricalExecuteChild(tool: ToolExecutionEntry, executionCwd: string, meta: ToolResultDisplayMeta | undefined, resultContent: string | undefined): ToolEntry {
  const name = canonicalize(tool.toolName)
  const contract = getToolDisplay(name)
  const authored = meta?.contractRead ? undefined : invocationBodyField(contract, tool.input).invocationBody
  const body = selectToolResultBody(contract, authored, tool.resultOutcome === "ok",
    meta?.displayContent ?? resultContent ?? (tool.contentPreview !== undefined
      ? `${tool.contentPreview}\n${LEGACY_RESULT_TRUNCATION_MARKER}` : undefined),
    meta?.executionOutput, meta)
  const timestamp = tool.calledAt ?? tool.validationFailedAt ?? tool.completedAt ?? 0
  const base = {
    kind: "tool" as const, id: tool.toolUseId, name, action: contract.action,
    ...childHeader(tool, name, executionCwd, meta, true),
    ...body,
    runCategoryOverride: "execute" as const,
    timestamp,
    ...resultFields(meta, executionCwd, timestamp),
  }
  if (tool.status === "validation_failed") return { ...base, status: "error", errorMessage: launderToolError(tool.validationReason ?? "Tool validation failed") }
  // The display body can contain just a path suggestion or the remaining failures.
  // The recorded result owns the headline, as it does for a live call.
  const reason = () => sanitizeExternalText(resultContent ?? tool.contentPreview ?? "Unknown error")
  switch (tool.resultOutcome) {
    case "ok": return settledOk(base, meta)
    case "error":
    case "cancelled":
    case "stopped": return { ...base, status: "error", errorMessage: launderToolError(reason()) }
    case "blocked": return { ...base, status: "blocked", statusMessage: blockedStatusLine(body.content ?? "") }
    case "interrupted": return { ...base, status: "interrupted" }
    case undefined: return { ...base, status: "pending" }
  }
}

function childHeader(tool: ToolExecutionEntry, name: string, executionCwd: string, meta: ToolResultDisplayMeta | undefined, nested: boolean) {
  if (meta?.contractRead) return contractReadRow(name)
  const input = tool.input ?? {}
  const contract = getToolDisplay(name)
  if (name === "ask_user") return { presentation: { name: contract.displayName, detail: "" } }
  const group = contract.rendersAsAgentBlock
  if (typeof group === "function" ? group(input) : group) {
    return { presentation: agentCallHeader(deferredAgentMeta(name, input, contract.displayName)) }
  }
  const external = nested ? nestedExecutePresentation(name, input) : undefined
  if (external) return { presentation: external }
  const rawPath = extractFilePath(input)
  const fileChangeKind = typeof contract.fileChangeKind === "function" ? contract.fileChangeKind(input) : contract.fileChangeKind
  // The proposal ends at settlement, but the change still owns a standalone diff row.
  const proposal = fileChangeKind && tool.resultOutcome === undefined ? createProvisionalDiffInput(fileChangeKind) : undefined
  proposal?.complete(input)
  return {
    // The call carries only a session id; its result names the session, as the live row shows it.
    ...resolveToolRowPresentation(name, input, executionCwd, { targetDescription: meta?.targetName }),
    ...(fileChangeKind ? { fileChangeKind, executionCwd } : {}),
    ...(proposal ? { proposedDiff: provisionalDiffDisplayPaths(proposal.snapshot(), executionCwd) } : {}),
    ...(rawPath ? { linkUri: toFileUri(rawPath, executionCwd) } : {}),
    ...declaredMutationField(name, input), ...targetSessionField(name, input),
  }
}

/** Projects one decoded subagent operation without its result body. Only a
 *  header selected from inside Code uses the execute row's input formatting. */
export function projectHistoricalContainerChild(tool: ToolExecutionEntry, executionCwd: string, meta: ToolResultDisplayMeta | undefined, nestedHeader = false): ToolEntry {
  const name = canonicalize(tool.toolName)
  const timestamp = tool.calledAt ?? tool.validationFailedAt ?? tool.completedAt ?? 0
  const base = {
    kind: "tool" as const, id: tool.toolUseId, name, action: getToolDisplay(name).action,
    ...childHeader(tool, name, executionCwd, meta, nestedHeader),
    ...(nestedHeader ? { runCategoryOverride: "execute" as const } : {}),
    timestamp,
    ...resultFields(meta, executionCwd, timestamp),
  }
  if (tool.status === "validation_failed") return { ...base, status: "error", errorMessage: launderToolError(tool.validationReason ?? "Tool validation failed") }
  // Acknowledgement overwrites execution status, but cannot change the recorded outcome.
  switch (tool.resultOutcome) {
    case "ok": return settledOk(base, meta)
    case "error":
    case "cancelled":
    case "stopped": return { ...base, status: "error", errorMessage: launderToolError(tool.contentPreview ?? "Tool failed") }
    case "blocked": return { ...base, status: "blocked", statusMessage: blockedStatusLine(tool.contentPreview ?? "") }
    case "interrupted": return { ...base, status: "interrupted" }
    case undefined: return { ...base, status: "pending" }
  }
}
