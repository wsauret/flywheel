import { isCommandMessage } from "../../../protocol/client/chat/transcript/transcript-model.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../protocol/runtime/app-service-types.js"

export interface OutputHeightEstimate {
  readonly blockIndex: number
  readonly rows: number
}

// Estimates should track rendered rows closely: every row of error surfaces as
// a scroll-compensation jump when the block mounts and measures. Unknowable
// terms (wrap width) stay biased low - underestimates only mount a little
// extra content - but line breaks are counted at face value because each one
// is a real rendered row.
export const DEFAULT_ESTIMATE = 3

const TEXT_BYTES_PER_ROW = 800
const THINKING_ESTIMATE = 4
const TOOL_ESTIMATE = 3
const METADATA_ESTIMATE = 3
/** Header and status. Consecutive subagents share no blank row between them. */
const SUBAGENT_ESTIMATE = 2

const estimatedRowsByBlock = new WeakMap<FrontendOutputBlock, { readonly text: string; readonly lineBreaks: number; readonly rows: number }>()

export function estimateFrontendOutputBlockRows(block: FrontendOutputBlock, _toolContentVisible: boolean): number {
  switch (block.kind) {
    case "text":
      return estimateContentRows(block, block.content).rows
    case "userMessage":
      if (isCommandMessage(block)) return TOOL_ESTIMATE
      return block.pending ? 0 : estimateContentRows(block, block.content).rows
    case "thinking":
      return THINKING_ESTIMATE
    case "tool":
      return estimateToolEntryRows(block)
    case "system":
    case "degraded":
    case "divider":
      return METADATA_ESTIMATE
    case "agentGroup":
      return block.containerKind === "subagent" ? SUBAGENT_ESTIMATE : METADATA_ESTIMATE
    case "question":
      // Answered questions render one detail line per question; each line is
      // a real rendered row before any width-based wrapping.
      return Math.max(METADATA_ESTIMATE, block.questions.length)
  }
}

export function estimateAppendedBlockRows(prior: FrontendOutputBlock, next: FrontendOutputBlock, appendedText: string, toolContentVisible: boolean): number {
  if (prior.kind !== "text" || next.kind !== "text" || next.content !== prior.content + appendedText) return estimateFrontendOutputBlockRows(next, toolContentVisible)
  const priorEstimate = estimateContentRows(prior, prior.content)
  return rememberContentRows(next, next.content, priorEstimate.lineBreaks + countLineBreaks(appendedText)).rows
}

export function heightEstimatesFromBlocks(blocks: readonly FrontendOutputBlock[], startBlockIndex: number, toolContentVisible: boolean): OutputHeightEstimate[] {
  return blocks.map((block, offset) => ({
    blockIndex: startBlockIndex + offset,
    rows: estimateFrontendOutputBlockRows(block, toolContentVisible),
  }))
}

function estimateContentRows(block: FrontendOutputBlock, text: string) {
  const cached = estimatedRowsByBlock.get(block)
  if (cached && cached.text === text) return cached
  return rememberContentRows(block, text, countLineBreaks(text))
}

function rememberContentRows(block: FrontendOutputBlock, text: string, lineBreaks: number) {
  const rows = textRows(text.length, lineBreaks)
  const estimate = { text, lineBreaks, rows }
  estimatedRowsByBlock.set(block, estimate)
  return estimate
}

function textRows(byteLikeLength: number, lineBreaks: number): number {
  return Math.max(DEFAULT_ESTIMATE, Math.ceil(byteLikeLength / TEXT_BYTES_PER_ROW), lineBreaks + 1)
}

// Tool output and file changes start closed. Only inline invocations add rows.
function estimateToolEntryRows(block: FrontendToolEntry): number {
  const body = block.invocationBody
  return body && body.presentation !== "disclosure" ? Math.max(TOOL_ESTIMATE, countLineBreaks(body.content) + 1) : TOOL_ESTIMATE
}

function countLineBreaks(text: string): number {
  let breaks = 0
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) breaks += 1
  return breaks
}
