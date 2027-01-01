/**
 * What every client reads alike about an agent row: a subagent run or a
 * workflow. `subagentLine` states what the line of a subagent reads.
 */

import { WORKFLOW_GLYPH } from "./glyphs.js"
import { type AgentGroupBlock, type ContainerKind, isAgentInFlight } from "../../../infra/substrate/events/output-blocks.js"

/** The glyph a client renders before the row's label, if the kind has one. */
export function agentGroupGlyph(containerKind: ContainerKind): string | undefined {
  return containerKind === "workflow" ? WORKFLOW_GLYPH : undefined
}

/** Whether a row stands for a run that is still going: a client marks it live. */
export function agentGroupInFlight(block: Pick<AgentGroupBlock, "status">): boolean {
  return isAgentInFlight(block.status)
}

/** A new subagent initializes until its child's projection states an active
 * time. A resumed one keeps its recorded active time. A historical active
 * inline card has no linked child's clock. */
export function agentGroupInitializing(block: Pick<AgentGroupBlock, "containerKind" | "status" | "activeStartedAt" | "duration" | "linkUri" | "activity">): boolean {
  return block.containerKind === "subagent" && block.status !== "queued" && agentGroupInFlight(block)
    && !(block.status === "active" && block.linkUri === undefined)
    && block.activity === undefined && block.activeStartedAt === undefined && !(block.duration !== undefined && block.duration > 0)
}

/** Whether a row's active time grows now: the run is in flight and its
 *  child's clock runs. A client ticks the row only then. */
export function agentGroupClockRuns(block: Pick<AgentGroupBlock, "status" | "activeStartedAt">): boolean {
  return agentGroupInFlight(block) && block.activeStartedAt !== undefined
}
