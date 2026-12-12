import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { getToolDisplay } from "@infra/substrate/output/tools/tool-display-registry.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { disclosedCommand } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"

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
}

/** The output a running call streams. A call whose arguments still stream
 *  has none yet. */
export function liveExecutionOutput(tool: ToolRenderEntry, streamingToolText: ToolRowBodyOptions["streamingToolText"]): string | undefined {
  if (tool.status === "streaming") return undefined
  return streamingToolText?.[tool.id]?.content
}

export function toolRowBody(tool: ToolRenderEntry, options: ToolRowBodyOptions): ToolRowBody {
  const hideOutput = options.hideOutput === true
  const disclosesInvocation = tool.invocationBody?.presentation === "disclosure"
    || (tool.name === "message_session" && (tool.invocationBodyOmittedBytes ?? 0) > 0)
  const inline = !hideOutput && tool.invocationBody !== undefined && !disclosesInvocation
  // Historical rows arrive without content: the derived wire edge strips
  // collapsed-by-default exec output and ships only its omitted-line count,
  // so the affordance keys off either the inline content or that count.
  const hasOutput = Boolean(liveExecutionOutput(tool, options.streamingToolText) ?? tool.content) || (tool.contentOmittedLines ?? 0) > 0
  const runsCommand = getToolDisplay(tool.name).action === "shell_exec" || tool.runCategoryOverride === "execute"
  const expandable = !hideOutput && (disclosesInvocation || disclosedCommand(tool) !== undefined || (runsCommand && hasOutput))
  const identity = tool.disclosureId ?? blockIdentity(tool)
  return { identity, key: `${identity}${disclosesInvocation ? "#body" : "#output"}`, expandable, disclosesInvocation, inline }
}
