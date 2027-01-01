import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { AnswerSchema } from "../../../../../infra/definitions/answer-schema.js"
import { isNestedToolCall } from "../../../../../infra/substrate/runtime-facts/runtime-tool-records.js"
import type { ConversationMessage } from "../../../../../infra/providers/llm/conversation/conversation-message.js"
import { grantCovers, NO_CAPABILITY_ACCESS, refuseDisabledToolCall, withCapabilityGrant, type CapabilityAccess } from "../../../../agent-runtime/tools/types.js"
import { buildSubagentTask, forkAssignment, validateDispatchInput } from "../prompts.js"
import { publicationBrief, publishes } from "../publication.js"
import { resolveDispatchModel, resolveChildRole, type ResolvedDispatchModel } from "./dispatch-configuration.js"
import type { ContinuationTarget, SubagentContext, SubagentInput, SubagentResult } from "./control-actions.js"
import type { SubagentDispatchDeps } from "./dispatch-deps.js"
import type { AgentDefinition } from "../../../../../infra/definitions/agent-definition.js"
import type { ProviderRequestOptions } from "../../../../../infra/providers/llm/access/provider-options.js"
import type { AgentOptions } from "../../../../agent-runtime/types.js"
import type { ExecutionEnvironment } from "../../../../agent-runtime/tools/environment/execution-environment.js"
import { executionEnvironmentOf, LOCAL_ENVIRONMENT } from "../../../../agent-runtime/tools/environment/local-environment.js"
import { landWork } from "../../../../agent-runtime/tools/environment/work-landing.js"
import { unlandedText } from "../../../../../infra/substrate/file-mutations/unlanded-work.js"
import { cloneInheritedToolNames, toolRegistryFromComposition, toolModuleRequirements } from "../../../../agent-runtime/tools/dispatch/tool-registry.js"
import { dispatchableAgents, grantedSubagentTypes, personaToolNames } from "../../../../../workflows/agents/subagent-reachability.js"
import { personaInstructions } from "../../../../../workflows/agents/persona-instructions.js"
import { attendedClosureMembers } from "../../../../../workflows/skills/skill-closure.js"
import type { PromptKind } from "../../../../agent-runtime/request/prompt/system-prompt.js"
import { CHECKPOINT_TOOL_NAMES } from "../../../../../infra/definitions/agent-assets/session-notes.js"
import { availableToolNames, isReadOnlyPersona } from "../../../../agent-runtime/request/prompt/persona-tool-rules.js"
import type { TurnBudget } from "../../../../../infra/definitions/turn-budget.js"
import type { ChatInput } from "../../../../../infra/substrate/events/chat-input.js"
import { resolveForwardedImages } from "../../../../agent-runtime/tools/environment/forwarded-images.js"
import { captureForkMessages } from "../../../../agent-runtime/loop/turn/agent-loop-history.js"
import { completedWorkflowAgents } from "../../../../session/metadata/workflow-membership.js"
import { tryOpenConversationTree } from "../../../../session/conversation/tree/conversation-tree-handle.js"

interface PreparedDispatch {
  readonly ok: true
  readonly executionCwd: string
  /** The child works in its parent's work copy (ARCH-SESSIONS-058). */
  readonly sharesWorkCopy: boolean
  /** The caller stated that the task needs the project's computer. */
  readonly needsThisComputer: boolean
  readonly agentType: string
  readonly prompt: string
  readonly agent: AgentDefinition
  readonly fork: boolean
  /** The turn budget of a new dispatch: its `max_llm_calls`, else the persona's. */
  readonly maxTurns: TurnBudget
  /** The parent conversation that a fork starts from. */
  readonly forkHistory?: ConversationMessage[]
  /** The words the child works on, the prompt, which a fork prefixes, and
   *  the images that the call forwards. */
  readonly assignment: ChatInput
  readonly access: CapabilityAccess
  readonly model?: string
  readonly effort?: AgentOptions["effort"]
  readonly speed?: AgentOptions["speed"]
  readonly providerOptions?: ProviderRequestOptions
}

type DispatchPreparation = PreparedDispatch | { readonly ok: false; readonly error: SubagentResult }

export async function prepareSubagentTools(input: {
  readonly agent: AgentDefinition
  /** The budget of a new dispatch, else the persona's; a continuation keeps its own. */
  readonly maxTurns?: TurnBudget
  readonly context: SubagentContext
  readonly deps: SubagentDispatchDeps
  readonly childDepth: number
  readonly answer?: AnswerSchema
  readonly continuation?: ContinuationTarget
}): Promise<{
  readonly ok: true
  readonly toolNames: string[]
  /** What the persona of a continuation grants now, when it is not the recorded `toolNames` (`savedWorkToolGrant`). */
  readonly currentToolNames?: readonly string[]
  /** Ambient tools that the grant would leave callable and the child may not call. */
  readonly withheldTools: readonly string[]
  readonly promptKind: PromptKind
  readonly task: string
  readonly maxTurns: TurnBudget
  readonly grantedTypes: ReadonlySet<string>
} | { readonly ok: false; readonly error: SubagentResult }> {
  const { agent, context, deps, childDepth, continuation } = input
  // A grant reaches only the agents a dispatch can start: a type that is off leaves it (PI-AGENT-044).
  const dispatchable = dispatchableAgents(deps.agentRegistry, deps.definitionAvailability.availablePersonas)
  const grantedTypes = grantedSubagentTypes(agent, dispatchable)
  const allowNestedDispatch = childDepth < 3
  const promptKind: PromptKind = agent.kind === "general" ? deps.parentPromptKind : "subagent"
  // The deepest child sees the dispatch and process tools and has their calls
  // refused. `process` is ambient, so the grant withholds it by name.
  const withheldTools = allowNestedDispatch ? [] : ["process"]
  // A persona's declared tools are a ceiling that the live selection narrows (ARCH-STRUCTURE-031).
  const personaGrant = agent.kind === "persona" ? availableToolNames(personaToolNames(agent, dispatchable), deps.moduleSelection()) : []
  const atDepth = (names: string[]): string[] => allowNestedDispatch ? names : names.filter((name) => name !== "subagent" && name !== "process")
  // `toolNames` is the child's grant for both kinds: every agent of a chat
  // tree is advertised the same tools, so a general clone and a persona
  // differ only in which of them their calls may reach.
  let toolNames: string[]
  const registry = toolRegistryFromComposition(deps.moduleSelection())
  const unavailable = agent.kind === "general" ? cloneInheritedToolNames(context.unavailableTools ?? new Set(), registry) : []
  if (continuation) {
    toolNames = [...continuation.toolNames]
  } else if (agent.kind === "general") {
    if (!context.availableTools) {
      return { ok: false, error: { content: "The 'general' subagent derives its tools from your registry-approved tool surface, but this context does not expose that surface. Dispatch a persona subagent instead.", outcome: "error" } }
    }
    toolNames = [...cloneInheritedToolNames(context.availableTools, registry), ...unavailable, "handoff", ...CHECKPOINT_TOOL_NAMES]
    if (grantedTypes.size > 0) toolNames.push("subagent", "process")
  } else {
    toolNames = personaGrant
  }
  if (!continuation) toolNames = atDepth(toolNames)
  const maxTurns = continuation?.maxTurns ?? input.maxTurns ?? agent.maxTurns
  // Resume keeps the recorded task. A new assignment after a script answer
  // uses the saved grant but needs the ordinary handoff contract.
  let task = continuation?.task
  if (task === undefined) {
    // The child's own first request plans its tools from this grant, so its
    // text names what that plan lets it call, whatever the dispatcher's own
    // grant: a tool whose module is enabled but that cannot run, such as web
    // with no search backend, or a module turned off after its tree captured
    // the composition, is left out of the text. Such a tool stays in the grant,
    // so its refusal states the cause and not a missing grant.
    const has = await deps.planChildCapabilities({
      purpose: { kind: "subagent", renderAs: promptKind, parentToolUseId: context.toolUseId ?? "dispatch" },
      toolGrant: toolNames,
      ...(withheldTools.length > 0 ? { withheldTools } : {}),
      allowedSubagentTypes: grantedTypes,
      ...(isReadOnlyPersona(agent) ? { readOnly: true } : {}),
    })
    // A clone calls no tool that its parent cannot, also when only the parent is refused it.
    if (!continuation) toolNames = toolNames.filter((name) => !unavailable.includes(name) || !has(name))
    // A general clone works from its assignment alone: the parent's prompt
    // states what it needs. A persona's instructions render for the child's
    // own check.
    const instructions = agent.kind === "general" ? "" : personaInstructions(agent, deps.skills, has)
    task = buildSubagentTask(instructions, has, maxTurns, input.answer)
  }
  return {
    ok: true,
    toolNames,
    ...(continuation && agent.kind === "persona" ? { currentToolNames: atDepth(personaGrant) } : {}),
    withheldTools,
    promptKind,
    task,
    maxTurns,
    grantedTypes,
  }
}

async function workflowAgentHistory(deps: SubagentDispatchDeps, sessionId: string): Promise<ConversationMessage[]> {
  const store = deps.sessionEventStore
  if (!store) throw new Error("Workflow conversations are unavailable in this context.")
  const [source] = await completedWorkflowAgents(store, deps.sessionId, sessionId)
  if (!source) throw new Error("Select a completed workflow agent of this chat from list_sessions.")
  const tree = await tryOpenConversationTree({ store, sessionId, conversationId: source.conversationId, workflowId: source.workflowId })
  if (!tree) throw new Error("The workflow agent's conversation is unavailable.")
  try {
    return await captureForkMessages([], () => tree.captureCommittedForkMessages())
  } finally {
    tree.dispose()
  }
}

export async function prepareSubagentDispatch(
  input: SubagentInput,
  context: SubagentContext,
  deps: SubagentDispatchDeps,
  continuation?: ContinuationTarget,
): Promise<DispatchPreparation> {
  const validation = validateDispatchInput(input, deps.agentRegistry, [...dispatchableAgents(deps.agentRegistry, deps.definitionAvailability.availablePersonas).keys()])
  if (!validation.ok) return { ok: false, error: validation.error }
  const { agentType, agent, fork, workflowAgentSessionId, maxTurns } = validation.dispatch
  let { prompt } = validation.dispatch
  const publication = publishes(agentType, agent)
  // A publishing persona's recorded brief carries the authorized scope.
  // A message must never supply or replace that scope.
  if (context.assignment && !publication) prompt = context.assignment.message.text || "See the attached assignment."
  const needsThisComputer = continuation ? continuation.needsThisComputer === true : input.needs_this_computer === true
  const { cwd } = input
  // The child's cwd is a per-agent value that never joins the tree's shared
  // agent host key: it travels in the agent file (`.meta.json` cwd), so
  // children in different directories share one Claude engine process. A new
  // per-agent launch value starts another process, so it belongs in
  // HOST_SPLIT_EXCEPTIONS (provider-claude-agent-sdk/agent-host/host-registry.ts)
  // with its reason.
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.length === 0)) {
    return { ok: false, error: { content: "cwd must be a non-empty string", outcome: "error" } }
  }
  const directoryIn = async (environment: ExecutionEnvironment): Promise<string> =>
    cwd === undefined ? context.executionCwd : environment.directory(context.executionCwd, cwd, "subagent execution directory")
  const parentEnvironment = executionEnvironmentOf(deps.inheritableRuntimeSurfaces)
  const parentCopy = parentEnvironment.workCopy
  const nested = deps.parentPurpose === "subagent" || deps.parentPurpose === "workflow-agent"
  const inParentCopy = (directory: string): boolean => nested && parentCopy !== undefined && !publication && !needsThisComputer && parentCopy.holds(directory)
  let executionCwd: string
  try {
    executionCwd = await directoryIn(parentEnvironment)
  } catch (cause) {
    // The parent's copy holds only its work tree, so another directory can exist on the project's computer alone.
    const home = parentCopy && await directoryIn(LOCAL_ENVIRONMENT).catch(() => undefined)
    if (home === undefined || inParentCopy(home)) return { ok: false, error: { content: errorMessage(cause), outcome: "error" } }
    executionCwd = home
  }
  const sharesWorkCopy = inParentCopy(executionCwd)

  const images = await resolveForwardedImages(input.images, context)
  if (!images.ok) return { ok: false, error: { content: images.error, outcome: "error" } }

  const availability = deps.definitionAvailability.personas.get(agentType)
  // A continuation keeps the modules its first dispatch was admitted with, but an agent type turned off since then
  // keeps it from resuming (PI-CAP-022).
  if (availability?.available === false && (!continuation || availability.off.length > 0)) {
    return { ok: false, error: { outcome: "error", content: `Subagent '${agentType}' cannot run: ${availability.reason ?? "it is unavailable"}. Dispatch another agent type or do the work directly.` } }
  }
  const access = context.capabilityAccess ?? NO_CAPABILITY_ACCESS
  // No person reads an unattended tree, so a persona that composes a method a person answers or approves cannot run
  // in it (PI-AGENT-121). A continuation keeps the task its first dispatch recorded.
  const [attended] = !continuation && access.unattended && agent.kind === "persona"
    ? attendedClosureMembers(agent.requiredSkills ?? [], deps.skills, `Persona "${agent.name}"`)
    : []
  if (attended) {
    return { ok: false, error: { outcome: "error", content: `Subagent '${agentType}' cannot run here: its persona composes the skill "${attended.id}", which a person answers or approves, and no person reads this run. Dispatch another agent type or do the work directly.` } }
  }
  if (continuation) {
    if (agent.kind !== continuation.personaKind) return { ok: false, error: { content: `Subagent resume inputs no longer match the durable run: persona kind ${continuation.personaKind} is now ${agent.kind}`, outcome: "error" } }
    const composition = deps.moduleSelection()
    const registry = toolRegistryFromComposition(composition)
    for (const name of continuation.toolNames) {
      try {
        const required = toolModuleRequirements(name, registry)
        if (required.some((id) => !composition.enabledModuleIds.includes(id))) {
          return { ok: false, error: { outcome: "error", content: `Saved subagent tool '${name}' is unavailable under the current capability selection` } }
        }
      } catch (error) {
        return { ok: false, error: { outcome: "error", content: `Saved subagent tool '${name}' is unavailable: ${errorMessage(error)}` } }
      }
    }
  }

  let forkHistory: ConversationMessage[] | undefined
  if (fork) {
    const capture = workflowAgentSessionId ? () => workflowAgentHistory(deps, workflowAgentSessionId) : context.snapshotConversation
    if (!capture) {
      return { ok: false, error: { content: "fork: true needs the parent conversation snapshot, which is not wired in this context. Resubmit the same dispatch without fork and include the needed context in the prompt.", outcome: "error" } }
    }
    try {
      forkHistory = await capture()
    } catch (cause) {
      return { ok: false, error: { content: `Fork source could not be captured: ${errorMessage(cause)}`, outcome: "error" } }
    }
  }

  let admittedAccess = access
  if (!grantCovers(access.grant, deps.capabilityRequirements)) {
    const admission = await access.admit({ operation: "the subagent tool", required: deps.capabilityRequirements })
    if (!admission.ok) return { ok: false, error: { content: refuseDisabledToolCall("subagent", admission.reason), outcome: "error" } }
    admittedAccess = withCapabilityGrant(access, admission.grant)
  }

  const childRole = continuation ? resolveChildRole(agent, await deps.subagentSessions.resolveRoles(continuation.childSessionId, await deps.captureProviderConnection?.()), deps.briefScope) : undefined
  const resolvedModel: ResolvedDispatchModel = continuation
    ? childRole ?? {}
    : await resolveDispatchModel(agent, deps)
  if (!continuation && publication && isNestedToolCall(context)) return { ok: false, error: { outcome: "error", content: "Publication works only as a direct subagent call, not as a call from a script." } }
  if (parentCopy && !sharesWorkCopy) {
    // A child that works elsewhere sees only what landed. This comes before the publication brief, which reads the
    // changed files of the project.
    const landing = await landWork(parentCopy, "child", deps.sessionId, context.signal)
    if (landing.kind !== "landed") {
      const reason = landing.kind === "refused" ? `your changes conflict with newer changes in your directory.\n${landing.text}\nResolve this, then start the subagent again.` : unlandedText(landing.work)
      return { ok: false, error: { outcome: "error", content: `The subagent did not start, because it would work without your changes: ${reason}` } }
    }
    // The landing can have made the directory, and one that only the copy has is none that the child can work in.
    try {
      executionCwd = await directoryIn(LOCAL_ENVIRONMENT)
    } catch (cause) {
      return { ok: false, error: { content: errorMessage(cause), outcome: "error" } }
    }
  }
  if (!continuation && publication) {
    const shipBrief = await publicationBrief(input.publication, prompt, { ...context, sessionId: deps.sessionId, executionCwd })
    if ("refusal" in shipBrief) return { ok: false, error: { outcome: "error", content: shipBrief.refusal } }
    prompt = shipBrief.brief
  }
  return {
    ok: true,
    executionCwd,
    sharesWorkCopy,
    needsThisComputer,
    agentType,
    prompt,
    agent,
    fork,
    maxTurns,
    ...(forkHistory ? { forkHistory } : {}),
    assignment: { text: fork ? forkAssignment(prompt, workflowAgentSessionId) : prompt, ...(images.attachments.length > 0 ? { attachments: images.attachments } : {}) },
    access: admittedAccess,
    model: resolvedModel.model,
    ...(resolvedModel.effort ? { effort: resolvedModel.effort } : {}),
    ...(resolvedModel.speed ? { speed: resolvedModel.speed } : {}),
    ...(resolvedModel.providerOptions ? { providerOptions: resolvedModel.providerOptions } : {}),
  }
}

