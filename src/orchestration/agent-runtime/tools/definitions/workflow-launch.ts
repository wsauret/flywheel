/** What one model `workflow` call states and what it reads back: the
 *  trusted call context and the launch intent that the host binds
 *  (ARCH-WORKFLOWS-015, ARCH-WORKFLOWS-016), the approval question that
 *  `ask_user` asks for a workflow file, and the refusal words the model
 *  reads. The host that resolves and admits a launch reads this contract. */

import type { WorkflowCallSource, WorkflowLaunchSource } from "../../../../infra/substrate/output/tools/workflow-call-source.js"
import type { WorkflowLaunchApprovalSource } from "../../../session/agent-input/agent-input-facts.js"
import type { LaunchingSessionAuthority } from "../../../workflow-host/lifecycle/path-workflow.js"
import type { CapabilityAccess, ToolContext } from "../types.js"
import { landWork } from "../environment/work-landing.js"
import { unlandedText } from "../../../../infra/substrate/file-mutations/unlanded-work.js"
import type { ChatAttachment } from "../../../../infra/substrate/events/chat-input.js"

/** Why a session without a scratch directory launches no workflow file. */
export const NO_WORKFLOW_DIRECTORY = "This session has no scratch directory, so it cannot launch a workflow file."

export type WorkflowLaunchConfirmation =
  | { readonly kind: "supplied"; readonly confirmationId: string }
  | { readonly kind: "absent" }

/** Trusted call context of one model `workflow` call, plus the untrusted
 *  confirmation value that call carried. */
export interface ModelWorkflowLaunchContext {
  readonly conversationId: string
  readonly toolUseId: string
  readonly confirmation: WorkflowLaunchConfirmation
  /** Everything the person said that the launching chat holds, which every
   *  agent of the run reads (PI-AGENT-187). */
  readonly personWords?: string
  /** The tools and personas of the calling session, which a workflow file
   *  may grant its agents. The tool derives it from its runner's planned
   *  tools. */
  readonly authority: LaunchingSessionAuthority
  /** The capability boundary of the calling agent, as its tool call holds it.
   *  The launch records its ceiling and whether a person reads the tree with
   *  the run, so the workflow's agents keep them in every start of the run
   *  (PI-AGENT-121).
   *  Absent when the call's context holds no capability policy. */
  readonly capabilityAccess?: CapabilityAccess
}

/** The intent one model launch states. The tool saves
 *  the content of a content call first, so a launch names the saved file. */
export interface ModelWorkflowLaunchIntent {
  readonly source: WorkflowLaunchSource
  readonly summary?: string
  readonly description: string
  readonly launchCwd?: string
  /** The bytes saved by this content call, carried only until definition admission. */
  readonly savedContent?: string
  /** The images of the call, which open every agent of the run. */
  readonly attachments?: readonly ChatAttachment[]
}

/** The file definition that the approval question shows. */
export interface WorkflowLaunchTarget {
    readonly source: WorkflowLaunchApprovalSource
    readonly name: string
    readonly description?: string
  }

/** The target one approval names, or why it cannot be approved. A path
 *  target reads the file through the path pipeline, so the question shows
 *  the definition that the approval binds. A content target saves and judges
 *  those bytes as the launch does, retaining the file's path, so a launch of
 *  the same content, or of the saved file, matches the approval. */
export type ResolveWorkflowLaunchTarget = (source: WorkflowCallSource) => Promise<WorkflowLaunchTarget | WorkflowLaunchRefusal>

/** Both approval and launch read the file on the project computer. Neither may use a stale copy. */
export async function landWorkflowChanges(context: Pick<ToolContext, "executionEnvironment" | "sessionId" | "signal">): Promise<WorkflowLaunchRefusal | undefined> {
  const copy = context.executionEnvironment?.workCopy
  if (!copy) return
  if (!context.sessionId) return { error: "The workflow requires durable session context." }
  const landing = await landWork(copy, "child", context.sessionId, context.signal)
  if (landing.kind === "landed") return
  return { error: landing.kind === "refused" ? `Resolve conflicting changes before starting the workflow.\n${landing.text}` : unlandedText(landing.work) }
}

/** Compose the one question a model-originated launch is decided by. The user
 *  reads the workflow name and answers with Flywheel's own choices; the launch
 *  intent itself is already legible in the conversation that proposed it. */
export function workflowLaunchDecision(target: WorkflowLaunchTarget) {
  const approve = { choiceId: "approve", label: "Start workflow" }
  const reject = { choiceId: "inline", label: "Do the work in this session" }
  const question = `Start the workflow "${target.name}"?`
  return {
    decision: { kind: "workflow_launch", source: target.source, question, approve, reject },
    question: {
      question,
      header: "Workflow",
      choices: [
        { kind: "option" as const, ...approve, description: target.description ? `${target.description} · ${target.source.path}` : target.source.path },
        { kind: "option" as const, ...reject },
        { kind: "freeform" as const, label: "Other" },
      ],
      multiSelect: false,
    },
  }
}

/** A refused model-originated launch. `error` is the complete reason, the
 *  words a person reads on the launch card. `recovery` is the one path the
 *  model takes next, which the model reads after the reason. */
export interface WorkflowLaunchRefusal {
  readonly error: string
  /** Each located problem of a workflow file, for the agent that repairs it. */
  readonly problems?: readonly string[]
  readonly recovery?: string
}

/** A refusal as the words the agent reads: the reason, each located
 *  problem on its own line, then the recovery. A reason that spans lines
 *  ends on a line of its own, so its recovery takes a line of its own. */
export function workflowRefusalText(refusal: WorkflowLaunchRefusal): string {
  const reason = [refusal.error, ...(refusal.problems ?? []).map((problem) => `- ${problem}`)].join("\n")
  return refusal.recovery === undefined ? reason : `${reason}${reason.includes("\n") ? "\n" : " "}${refusal.recovery}`
}

export interface ModelPair {
  readonly model: string
  /** Absent when the model takes no effort. */
  readonly effort?: string
}

/** A temporary launch preview, not persisted request policy. */
export interface WorkflowAgentModels {
  readonly pairs: readonly (ModelPair & { readonly definitionIds: readonly string[] })[]
  readonly unavailable?: readonly { readonly definitionId: string; readonly reason: "no-selection" | "access-pending" }[]
  /** The agents whose selected model has no image input, so that Flywheel sends it no images. Absent when there are none. */
  readonly withoutImageInput?: readonly string[]
  readonly personas: readonly { readonly persona: string; readonly agentIds: readonly string[] }[]
}
