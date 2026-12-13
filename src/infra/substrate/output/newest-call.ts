import type { AgentGroupBlock, AnyBlock, ToolEntry, ToolPresentation } from "../events/output-blocks.js"
import { truncateUtf8Prefix } from "./text/truncate-output.js"
import { linkedToolDetail, mutationPresentation } from "./tools/tool-row-header.js"
import { getToolDisplay } from "./tools/tool-display-registry.js"

/** A line draws at most 100 columns. Bound long shell commands before they
 *  travel with every activity update. */
const ACTIVITY_DETAIL_BYTES = 256

/** A workflow has one title. A subagent has a persona and a separate goal. */
export function agentCallHeader(group: Pick<AgentGroupBlock, "containerKind" | "label" | "description">): ToolPresentation {
  const detail = group.containerKind === "workflow" || group.description === group.label ? "" : group.description
  return { name: group.label, detail }
}

function toolHeader(call: ToolEntry): ToolPresentation {
  const active = call.background === true && call.endedAt === undefined
  const row = call.declaresMutation && !call.watchCommand ? mutationPresentation(call, active) : call.presentation
  const name = call.watchCommand ? "Watch" : row.name
  if (row.summary !== undefined) return { name, detail: row.summary }
  // Execute rows show their inputs on one line without abbreviating paths.
  if (call.runCategoryOverride === "execute") return { name, detail: row.detail.replace(/\s+/g, " ") }
  return { name, detail: linkedToolDetail(call.action ?? getToolDisplay(call.name).action, row.detail, call.linkUri) }
}

/** Keep the previous call while input streams. Code is a hidden carrier:
 *  its visible calls have their own rows in the transcript. */
export function newestCall(blocks: readonly AnyBlock[]): ToolPresentation | undefined {
  const call = blocks.findLast((block): block is Extract<AnyBlock, { kind: "tool" | "agentGroup" | "question" }> =>
    block.kind === "tool" ? block.name !== "code" && block.status !== "streaming" : block.kind === "agentGroup" || block.kind === "question")
  if (call === undefined) return undefined
  if (call.kind === "question") return { name: getToolDisplay("ask_user").displayName, detail: "" }
  const { name, detail } = call.kind === "agentGroup" ? agentCallHeader(call) : toolHeader(call)
  return { name, detail: truncateUtf8Prefix(detail, ACTIVITY_DETAIL_BYTES) }
}
