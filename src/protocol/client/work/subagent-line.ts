import { INITIALIZING_DESCRIPTION, isAgentInFlight, type AgentGroupBlock, type Interruption } from "../../../infra/substrate/events/output-blocks.js"
import { isRespondingActivity } from "../../runtime/app-service-types.js"
import { RESUMED_LABEL, UNEXPECTED_EXIT_LABEL } from "../../../infra/substrate/output/run-labels.js"
import { sessionServingLabel, type RoleAssignmentView } from "../../auth/role-protocol-types.js"
import { formatElapsed } from "../format.js"
import { agentGroupInitializing } from "./agent-group-summary.js"
import type { BackgroundMark } from "./background-index.js"
import { markdownPreview } from "./markdown-preview.js"
import { nestedTally, type NestedAgents } from "./nested-agents.js"
import { runStatusLabel, type ChildCardStatus } from "./session-controls.js"
import { activeTimeMs } from "./session-time.js"
import { environmentMark, workflowAgentDetail, type WorkflowAgentDetail } from "./workflow/workflow-card.js"

/** How many of a subagent's own agents work and ended, in place of its step, state or result (PI-INTERACTION-330). */
interface NestedTallyFact {
  readonly kind: "tally"
  readonly environment?: string
  readonly parts: ReturnType<typeof nestedTally>
}

/** One subagent in the transcript of the session that started it (PI-INTERACTION-150). */
export interface SubagentLine {
  readonly mark: BackgroundMark
  readonly goal: string
  /** The latest activity, state or recorded completion preview under the header, or the tally of its own agents. */
  readonly fact: WorkflowAgentDetail | NestedTallyFact
  /** Why the subagent failed with what the provider said, what a partial one handed over, or who or what interrupted it. */
  readonly quiet?: { readonly text: string; readonly detail?: string }
  /** Whether the subagent has not started its first turn, so nothing opens and nothing controls it yet. */
  readonly initializing?: true
}

const word = (text: string): WorkflowAgentDetail => ({ kind: "state", text })

/** What an agent that has not started its first turn waits for, then that it starts. */
function startingFact(child: ChildCardStatus | undefined): WorkflowAgentDetail {
  if (child?.environmentWait !== undefined) return word(child.environmentWait)
  return child?.environmentLabel === undefined ? word("Initializing...") : { ...word("Starting"), ...environmentMark(child) }
}

function workingFact(block: AgentGroupBlock, child: ChildCardStatus | undefined): WorkflowAgentDetail {
  if (child?.waitingOn !== undefined) return { ...word(child.waitingOn), ...environmentMark(child) }
  return workflowAgentDetail({
    state: "running", runtimeActivity: child?.activity, environmentWait: child?.environmentWait, environmentLabel: child?.environmentLabel,
    ...(block.activity === undefined ? {} : { activity: block.activity }),
  }, undefined) ?? word("Working")
}

const INTERRUPTION_LABELS = { unexpected_exit: UNEXPECTED_EXIT_LABEL, resumed: RESUMED_LABEL } as const satisfies { readonly [I in Interruption]: string }

/** The mark, the fact and the quiet line of the state that the runtime settled. */
function lineState(block: AgentGroupBlock, child: ChildCardStatus | undefined): Omit<SubagentLine, "goal" | "fact"> & { readonly fact: WorkflowAgentDetail } {
  switch (block.status) {
    case "pending":
    case "active":
      // The card's own clock can arrive after the first delta that its child's status names.
      if (agentGroupInitializing(block) && !isRespondingActivity(child?.activity)) return { mark: "waiting", fact: startingFact(child), initializing: true }
      return { mark: child?.waitingOn === undefined ? "running" : "waiting", fact: workingFact(block, child) }
    case "queued": return { mark: "waiting", fact: word("Queued") }
    case "completed": return { mark: "done", fact: word(markdownPreview(block.summary ?? "") || "Completed") }
    case "partial": {
      const handedOver = markdownPreview(block.summary ?? "")
      return { mark: "held", fact: word("Partial"), ...(handedOver === "" ? {} : { quiet: { text: handedOver } }) }
    }
    case "error": {
      const { message, detail } = block.failure
      return { mark: "failed", fact: { kind: "reason", text: "Failed" }, quiet: { text: markdownPreview(message), ...(detail === undefined ? {} : { detail: detail.replace(/\s+/g, " ").trim() }) } }
    }
    case "paused": return { mark: "held", fact: word("Interrupted"), quiet: { text: block.pausedBy === "person" ? "Interrupted by you" : runStatusLabel(block) ?? "" } }
    // No one to name: the runner exited, a later line continues the run, or nothing recorded why.
    case "interrupted": return { mark: "held", fact: word("Interrupted"), ...(block.interruption === undefined ? {} : { quiet: { text: INTERRUPTION_LABELS[block.interruption] } }) }
    case "stopped":
    case "cancelled": return { mark: "ended", fact: word(runStatusLabel(block) ?? "") }
  }
}

/** The goal as the line shows it. Until the launch states a goal, the line names the persona. */
function subagentGoal({ description, label }: Pick<AgentGroupBlock, "description" | "label">): string {
  return (description === INITIALIZING_DESCRIPTION ? "" : markdownPreview(description)) || label
}

/** Only the owning row follows the live child, its controls and nested agents. */
export function ownsSubagent(block: AgentGroupBlock): boolean {
  return !block.copied && !(block.status === "interrupted" && block.interruption === "resumed")
}

/** The line of one subagent run, from its card, what its child reports now, and the agents under it. */
export function subagentLine(block: AgentGroupBlock, child: ChildCardStatus | undefined, nested?: NestedAgents): SubagentLine {
  return {
    goal: subagentGoal(block), ...lineState(block, child),
    ...(nested === undefined || nested.working === 0 ? {} : { fact: { kind: "tally", ...environmentMark(child ?? {}), parts: nestedTally(nested) } }),
  }
}

interface HeaderPart {
  readonly kind: "persona" | "goal" | "model" | "time"
  readonly text: string
}

/** The header wraps as a whole. Use the recorded model until the linked child supplies its serving selection. */
export function subagentHeader(block: AgentGroupBlock, goal: string, now: number, roles?: RoleAssignmentView): readonly HeaderPart[] {
  const parts: HeaderPart[] = [{ kind: "persona", text: block.label }]
  if (goal !== block.label) parts.push({ kind: "goal", text: goal })
  const model = sessionServingLabel(roles) ?? block.model
  if (model) parts.push({ kind: "model", text: model })
  const time = subagentTime(block, now)
  if (time) parts.push({ kind: "time", text: time })
  return parts
}

/** How long a subagent worked, up to `now` while it runs. Empty while nothing recorded a time. */
function subagentTime(block: AgentGroupBlock, now: number): string {
  const inFlight = isAgentInFlight(block.status)
  const activeMs = activeTimeMs(block.duration ?? 0, inFlight ? block.activeStartedAt : undefined, now)
  return inFlight || activeMs > 0 ? formatElapsed(activeMs) : ""
}
