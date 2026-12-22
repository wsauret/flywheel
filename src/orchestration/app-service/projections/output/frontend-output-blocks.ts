import type { AnyBlock, ToolEntry } from "../../../../infra/substrate/events/output-blocks.js"
import type { FrontendOutputBlock } from "../../../../protocol/runtime/app-service-types.js"
import { fileChangeDetail, isShellMutationEntry } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import { LIVE_TOOL_BODY_BYTES, outputTail } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"

export function projectFrontendOutputBlocks(blocks: readonly AnyBlock[]): FrontendOutputBlock[] {
  return blocks.map(projectFrontendOutputBlock)
}

export function projectFrontendOutputBlock(block: AnyBlock): FrontendOutputBlock {
  if (block.kind === "tool") return frontendToolEntry(block)
  if (block.kind === "userMessage" && block.images !== undefined) {
    const { images, ...row } = block
    return { ...row, ...(images.length ? { imageCount: images.length } : {}) }
  }
  // A card shows its own activity, or a workflow card its plan, never the
  // tool calls inside it.
  if (block.kind === "agentGroup") return { ...block, children: [] }
  return block
}

/** Both live and historical rows defer disclosed input. Keep small live
 *  results inline, but bound them by bytes: one line can fill a patch.
 *  A target session reaches a client only as its projected name. */
function frontendToolEntry(tool: ToolEntry): ToolEntry {
  let row = tool.targetSessionId === undefined ? tool : withoutTarget(tool)
  if (row.invocationBody?.presentation === "disclosure") {
    const { invocationBody, ...shell } = row
    row = { ...shell, invocationBodyOmittedBytes: Buffer.byteLength(invocationBody.content, "utf8") }
  }
  // A row read for a range states a body over the cap as its line count, which goes last as the omission puts it.
  // A person's command keeps the tail it showed while it ran, so its final lines stay in view.
  const { content, contentOmittedLines, ...bodiless } = row
  if (content === undefined) return contentOmittedLines === undefined ? row : { ...bodiless, contentOmittedLines }
  if (Buffer.byteLength(content, "utf8") <= LIVE_TOOL_BODY_BYTES) return row
  return row.personShell ? { ...bodiless, ...outputTail(content) } : { ...bodiless, contentOmittedLines: content.split("\n").length }
}

function withoutTarget(tool: ToolEntry): ToolEntry {
  const { targetSessionId: _targetSessionId, ...row } = tool
  return row
}

/** A subagent's operation as its parent's card shows it: what ran, never its
 *  output. Both clients render group children as compact rows, and the
 *  subagent's own session keeps every body, so the bodies here would only be
 *  re-sent on every change to the card. A row whose name came from its
 *  mutation's files keeps that name, stated once, and its bounded evidence
 *  metadata lets each client select Write or Edit. */
export function compactGroupChild(child: ToolEntry): ToolEntry {
  // Most operations carry no body and keep their own name; those stay the
  // same object. A shell mutation is renamed even before it has a body. The
  // session a row names reaches a client only as the name it shows.
  if (!hasBody(child) && !isShellMutationEntry(child) && child.targetSessionId === undefined) return child
  const {
    invocationBody: _invocationBody, diff: _diff, content: _content, filetype: _filetype, proposedDiff: _proposedDiff,
    diffOmission: _diffOmission, invocationBodyOmittedBytes: _invocationBodyOmittedBytes, contentOmittedLines: _contentOmittedLines,
    imageCount: _imageCount, imageText: _imageText, targetSessionId: _targetSessionId, ...row
  } = child
  // Only landed files are baked: they never change once stated. Each client
  // names the row from them, or from the call's activity, through rowPresentation.
  const detail = child.mutationEvidence !== undefined && (child.presentation.detail === "" || isShellMutationEntry(child))
    ? fileChangeDetail({ kind: "actual", mutationEvidence: child.mutationEvidence }) : undefined
  return {
    ...row,
    presentation: detail === undefined ? child.presentation : { ...child.presentation, detail },
  }
}

function hasBody(child: ToolEntry): boolean {
  return child.invocationBody !== undefined || child.diff !== undefined || child.content !== undefined || child.filetype !== undefined
    || child.proposedDiff !== undefined || child.mutationEvidence !== undefined || child.diffOmission !== undefined
    || child.invocationBodyOmittedBytes !== undefined || child.contentOmittedLines !== undefined
    || child.imageCount !== undefined
}
