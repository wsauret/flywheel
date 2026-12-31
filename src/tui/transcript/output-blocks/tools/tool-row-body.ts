import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { disclosedCommand, presentsAsFileChange, presentsEvidence } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import { isStretchNoticeEntry } from "../../../../protocol/transcript/notice-rows.js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"
import { liveExecutionOutput } from "./live-output.js"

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
  /** The invocation body is part of the row and always shows. */
  readonly inline: boolean
  /** The row opens to show the files its call or its review notice wrote. A
   *  file change shows its files beside this body, never in it. */
  readonly disclosesEvidence: boolean
}

/** Authored text replaces the receipt, including while the text awaits hydration. */
export function disclosesAuthoredText(tool: ToolRenderEntry): boolean {
  return tool.invocationBody?.presentation === "disclosure" || (tool.invocationBodyOmittedBytes ?? 0) > 0
}

/** The block-disclosure key that opens the line a call shares, whichever line
 *  that is. A call that was opened itself opens its line too. */
export function callLineKey(tool: ToolRenderEntry): string {
  return `${tool.disclosureId ?? blockIdentity(tool)}#line`
}

export function toolRowBody(tool: ToolRenderEntry, options: ToolRowBodyOptions): ToolRowBody {
  const hideOutput = options.hideOutput === true
  const disclosesInvocation = disclosesAuthoredText(tool)
  const inline = !hideOutput && tool.invocationBody !== undefined && !disclosesInvocation
  // Historical rows may carry only the omitted-line count until opened.
  const hasOutput = Boolean(liveExecutionOutput(tool, options.streamingToolText) ?? tool.content) || (tool.contentOmittedLines ?? 0) > 0 || (tool.imageCount ?? 0) > 0
  const evidence = tool.mutationEvidence
  const disclosesEvidence = !hideOutput && !presentsAsFileChange(tool) && presentsEvidence(tool) && evidence !== undefined && (evidence.applied > 0 || evidence.omissions > 0)
  const expandable = !hideOutput && (disclosesInvocation || disclosesEvidence || disclosedCommand(tool) !== undefined || hasOutput || (tool.watchCommand?.lineCount ?? 0) > 0)
  const identity = tool.disclosureId ?? blockIdentity(tool)
  // A notice's body keeps the key of the notice's own row (system-block.tsx),
  // so the disclosure survives a fold that moves the notice into or out of a run.
  return { identity, key: `${identity}${disclosesInvocation ? "#body" : isStretchNoticeEntry(tool) ? "#notice-diff" : "#output"}`, expandable, disclosesInvocation, inline, disclosesEvidence }
}
