import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { disclosedCommand } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import { isReviewNoticeEntry, isStretchNoticeEntry } from "../../../../protocol/transcript/notice-rows.js"
import { getToolContentPreview, type ToolRenderEntry } from "../tool-entry-helpers.js"

interface ToolRowBodyOptions {
  /** The row never discloses output, as a subagent-group child. */
  readonly hideOutput?: boolean | undefined
  readonly streamingToolText?: { readonly [toolUseId: string]: ToolStreamingText } | undefined
}

/** What a tool row can show below its header line. ToolRow renders by it,
 *  and a tool run reads it to space a row that shows a body apart from its
 *  neighbours, so the two never disagree about which rows have one. */
export interface ToolRowBody {
  /** The row's durable block identity, which hydrates its omitted body. */
  readonly identity: string
  /** The block-disclosure key of the row's disclosed output or invocation. */
  readonly key: string
  /** The row opens to show output, the command its summary hides, or an
   *  invocation body. */
  readonly expandable: boolean
  /** The invocation body opens under the row, not inside it. */
  readonly disclosesInvocation: boolean
  /** The invocation body (a code script) is part of the row and always shows. */
  readonly inline: boolean
  /** The row opens to show the files a review notice reports it wrote. */
  readonly disclosesEvidence: boolean
}

/** The output a running call streams. A call whose arguments still stream
 *  has none yet. */
export function liveExecutionOutput(tool: ToolRenderEntry, streamingToolText: ToolRowBodyOptions["streamingToolText"]): string | undefined {
  if (tool.status === "streaming") return undefined
  return streamingToolText?.[tool.id]?.content
}

/** A session message is the whole disclosure. Its delivery receipt is not output. */
export function disclosedInvocation(tool: ToolRenderEntry): "input" | "message" | undefined {
  if (tool.invocationBody?.presentation !== "disclosure" && (tool.invocationBodyOmittedBytes ?? 0) <= 0) return undefined
  return tool.name === "message_session" ? "message" : "input"
}

/** Limit logical lines before highlighting. Each renderer then clips wrapped rows. */
export function invocationPreview(content: string, expanded: boolean) {
  return expanded ? { content, truncated: false } : getToolContentPreview(content)
}

export function toolRowBody(tool: ToolRenderEntry, options: ToolRowBodyOptions): ToolRowBody {
  const hideOutput = options.hideOutput === true
  const disclosesInvocation = disclosedInvocation(tool) !== undefined
  const inline = !hideOutput && tool.invocationBody !== undefined && !disclosesInvocation
  // Historical rows may carry only the omitted-line count until opened.
  const hasOutput = Boolean(liveExecutionOutput(tool, options.streamingToolText) ?? tool.content) || (tool.contentOmittedLines ?? 0) > 0
  const evidence = tool.mutationEvidence
  const disclosesEvidence = !hideOutput && isReviewNoticeEntry(tool) && evidence !== undefined && (evidence.applied > 0 || evidence.omissions > 0)
  const expandable = !hideOutput && (disclosesInvocation || disclosesEvidence || disclosedCommand(tool) !== undefined || hasOutput || (tool.watchCommand?.lineCount ?? 0) > 0)
  const identity = tool.disclosureId ?? blockIdentity(tool)
  // A notice's body keeps the key of the notice's own row (system-block.tsx),
  // so the disclosure survives a fold that moves the notice into or out of a run.
  return { identity, key: `${identity}${disclosesInvocation ? "#body" : isStretchNoticeEntry(tool) ? "#notice-diff" : "#output"}`, expandable, disclosesInvocation, inline, disclosesEvidence }
}
