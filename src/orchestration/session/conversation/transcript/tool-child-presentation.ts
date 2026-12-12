import { canonicalize } from "../../../../infra/providers/canonical-name.js"
import type { ToolEntry } from "../../../../infra/substrate/events/output-blocks.js"
import { extractFilePath } from "../../../../infra/substrate/output/projector/structured-event-tool-materializer.js"
import { nestedExecutePresentation } from "../../../../infra/substrate/output/projector/execute-presentation.js"
import { childRowDisplayFields, selectToolResultContent } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"
import { blockedStatusLine, launderToolError } from "../../../../infra/substrate/output/output-formatter.js"
import { sanitizeExternalText } from "../../../../infra/substrate/output/control-characters.js"
import { toFileUri } from "../../../../infra/platform/files/paths.js"
import { declaredMutationField, getToolDisplay, resolveToolRowPresentation, targetSessionField } from "../../../../infra/substrate/output/tools/tool-display-registry.js"
import type { ToolResultDisplayMeta } from "./tool-result-display-meta.js"
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js"
import { createProvisionalDiffInput } from "../../../../infra/substrate/output/streaming/provisional-diff-input.js"

const LEGACY_RESULT_TRUNCATION_MARKER = "[Historical result content truncated]"

/** An ok call settles as completed, or as waiting with the line its result
 *  states, such as a held message. */
function settledOk<Base extends Omit<ToolEntry, "status">>(base: Base, meta: ToolResultDisplayMeta | undefined): ToolEntry {
  const fields = { ...base, ...childRowDisplayFields(meta ?? {}) }
  return meta?.statusMessage === undefined ? { ...fields, status: "completed" } : { ...fields, status: "blocked", statusMessage: meta.statusMessage }
}

/** Projects one decoded nested Code call, including its available result
 *  body: `resultContent` is the full text its result fact recorded. */
export function projectHistoricalExecuteChild(tool: ToolExecutionEntry, executionCwd: string, meta: ToolResultDisplayMeta | undefined, resultContent: string | undefined): ToolEntry {
  const name = canonicalize(tool.toolName)
  const input = tool.input ?? {}
  const rawContent = selectToolResultContent(getToolDisplay(name),
    meta?.displayContent ?? resultContent ?? (tool.contentPreview !== undefined
      ? `${tool.contentPreview}\n${LEGACY_RESULT_TRUNCATION_MARKER}` : undefined),
    meta?.executionOutput, meta?.background)
  const content = rawContent !== undefined ? sanitizeExternalText(rawContent) : undefined
  const external = nestedExecutePresentation(name, input)
  const base = {
    kind: "tool" as const, id: tool.toolUseId, name,
    ...(external ? { presentation: external } : nativeChildFields(tool, name, executionCwd, meta)),
    runCategoryOverride: "execute" as const,
    timestamp: tool.calledAt ?? tool.validationFailedAt ?? tool.completedAt ?? 0,
    ...(content !== undefined ? { content } : {}),
    ...(meta?.endedAt !== undefined ? { endedAt: meta.endedAt } : {}),
  }
  if (tool.status === "validation_failed") return { ...base, status: "error", errorMessage: launderToolError(tool.validationReason ?? "Tool validation failed") }
  switch (tool.resultOutcome) {
    case "ok": return settledOk(base, meta)
    case "error":
    case "cancelled":
    case "stopped": return { ...base, status: "error", errorMessage: launderToolError(content ?? "Unknown error") }
    case "blocked": return { ...base, status: "blocked", statusMessage: blockedStatusLine(content ?? "") }
    case "interrupted": return { ...base, status: "interrupted" }
    case undefined: return { ...base, status: "pending" }
  }
}

function nativeChildFields(tool: ToolExecutionEntry, name: string, executionCwd: string, meta: ToolResultDisplayMeta | undefined) {
  const input = tool.input ?? {}
  const rawPath = extractFilePath(input)
  const contract = getToolDisplay(name)
  const proposal = contract.fileChangeKind && tool.resultOutcome === undefined
    ? (() => {
        const fileChangeKind = typeof contract.fileChangeKind === "function" ? contract.fileChangeKind(input) : contract.fileChangeKind
        const diffInput = createProvisionalDiffInput(fileChangeKind)
        diffInput.complete(input)
        return { fileChangeKind, proposedDiff: diffInput.snapshot() }
      })() : {}
  return {
    // The call carries only a session id; its result names the session, as the live row shows it.
    ...resolveToolRowPresentation(name, input, executionCwd, { targetDescription: meta?.targetName }),
    ...(rawPath ? { linkUri: toFileUri(rawPath, executionCwd) } : {}), ...proposal, ...declaredMutationField(name, input), ...targetSessionField(name, input),
  }
}

/** Projects one decoded subagent operation with execution-relative paths, without its result body. */
export function projectHistoricalContainerChild(tool: ToolExecutionEntry, executionCwd: string, meta: ToolResultDisplayMeta | undefined): ToolEntry {
  const name = canonicalize(tool.toolName)
  const base = {
    kind: "tool" as const, id: tool.toolUseId, name,
    ...nativeChildFields(tool, name, executionCwd, meta),
    timestamp: tool.calledAt ?? tool.validationFailedAt ?? tool.completedAt ?? 0,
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
