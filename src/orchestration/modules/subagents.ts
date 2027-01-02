import { migrateCompletions, migrateRunRecords } from "./subagents/migrations/run-records.js"
import { subagentTasks } from "./subagents/agent-tasks.js"
import { SUBAGENT_ROSTER_SECTION, subagentRosterRuns } from "./subagents/execution/prompts.js"
import { scopedAgentRegistry } from "./subagents/execution/dispatch/dispatch-configuration.js"
import { readChildExecutionMetrics } from "./subagents/history/efficiency.js"
import { SubagentRunFactSchemas } from "./subagents/facts.js"
import { createSubagentToolSummaryReader } from "./subagents/history/tool-summary.js"
import { holdSubagentParentRuns, readSubagentParentReconciliationRuns } from "./subagents/history/subagent-history.js"
// oxlint-disable-next-line import/no-cycle -- retained history recovery is installed with the module descriptor.
import { recoverStaleSubagentRuns } from "./subagents/history/subagent-run-recovery.js"
import type { ModuleRuntimeServices } from "../agent-runtime/request/module-services/module-runtime-services.js"
import type { KernelToolDeps, ServingModel } from "../agent-runtime/tools/kernel-tool-deps.js"
import { createSubagentTool, scriptAgentWith, subagentToolDefinition, subagentToolWith } from "./subagents/tool.js"
import { createScriptAgent } from "./subagents/script-agent.js"
import { createSubagentDispatch } from "./subagents/execution/tool.js"
import type { SubagentDispatchDeps } from "./subagents/execution/dispatch/dispatch-deps.js"
import { savingChildInterrupt } from "../session/control/live-session-control.js"
import { completedRunForAssignment, deliverSessionInput } from "../session/control/messaging/session-input-delivery.js"
import { createSubagentContinuationService, subagentContinuationService } from "./subagents/execution/control/continuation-service.js"
import { subagentsRuntime, type SubagentsRuntime } from "./subagents/execution/control/runtime-binding.js"
// oxlint-disable-next-line import/no-cycle -- the descriptor constructs its own child-session authority.
import { createSubagentSessionAuthority } from "./subagents/execution/session-authority.js"
import { isFinalSubagentRun } from "../session/control/child-continuation.js"
import { cancelledSubagentContent, stoppedSubagentContent } from "./subagents/execution/result/result-resolver.js"
import type { SubagentRunEntry } from "./subagents/history/subagent-run-types.js"
import { settleDeletedSubagent } from "./subagents/execution/control/direct-child-control.js"
import { subagentChildSession } from "./subagents/execution/control/child-session.js"
import { buildSubagentCompleted, buildSubagentPaused } from "./subagents/history/subagent-run-fact-writers.js"
import { publicationScope, reportedPullRequests } from "./subagents/execution/publication.js"
import { loadSubagentRunsFromEvents, readSubagentRuns, readSubagentWorkOfEach, SUBAGENT_RUN_FACT_TYPES } from "./subagents/history/subagent-run-projection.js"
import { openChildRunCandidates } from "./subagents/history/open-run-candidates.js"
import { prepareSessionFactAppend } from "../session/persistence/session-fact-writer.js"
import type { ChildAssignment, ToolDeclaration } from "../module-contract/module-seams.js"
import type { RoleResolver } from "../config/roles.js"
import type { ModuleId, FirstPartyModule } from "../module-contract/module-catalog.js"
import { moduleProtocol, type ModuleProtocolRuntime, type ModuleProtocolServices } from "../app-service/module-protocol-host.js"
import { subagentsProtocol } from "../../protocol/modules/subagents.js"
import type { DefinitionAvailabilitySnapshot } from "../config/policy/definition-availability.js"
import type { AgentDefinition } from "../../infra/definitions/agent-definition.js"
import { runsText, type CapabilityCheck, type SectionRun } from "../../infra/definitions/capability-text.js"
import { disabledTypesOf, subagentsConfigSection } from "./subagents/config.js"
import { resumeWithinDeadline, type ResumeAnswer } from "../session/control/resume-deadline.js"
import { isOneOf } from "../../infra/guards/is-one-of.js"

const EMPTY_ROLE_RESOLVER: RoleResolver = async () => new Map()

function createSubagentsProtocol(services: ModuleProtocolServices): ModuleProtocolRuntime<typeof subagentsProtocol> {
  /** Explicit child continuation attaches the parent host without starting its turn. */
  const resume = async (sessionId: string, assignment?: ChildAssignment): Promise<ResumeAnswer> => {
    if (!services.enabled()) return { ok: false as const, error: "Subagents are disabled" }
    const continuation = services.modules.get(subagentContinuationService)
    if (!continuation) return { ok: false as const, error: "Subagent execution is unavailable" }
    return resumeWithinDeadline({ entry: "subagent.resume" }, async (window) => {
      await window.wait("the save of the interrupt", Promise.resolve(savingChildInterrupt(services.eventStore, sessionId)))
      const result = await continuation.resume(sessionId, { window, ...(assignment ? { assignment } : {}) })
      return result.outcome === "ok" ? { ok: true as const } : { ok: false as const, error: result.content }
    })
  }
  return {
    serve: {},
    mutate: {
      // A person's Interrupt of a child is the one Interrupt of every
      // session: it cuts the child at once and settles its run as
      // interrupted by a person; the saved run status keeps its `paused`
      // name.
      async "subagent.interrupt"(mutation) {
        if (!services.enabled()) return { ok: false as const, error: "Subagents are disabled" }
        const interrupted = await services.interruptSession(mutation.sessionId)
        return interrupted ? { ok: true as const } : { ok: false as const, error: "Subagent is not running" }
      },
      "subagent.resume": (mutation) => resume(mutation.sessionId),
    },
    session: {
      kind: "subagent",
      // A person's message to a subagent. A child that an interrupt or an
      // unexpected exit left waiting holds the message and starts again with
      // it, as a message to an interrupted chat or workflow does (D19).
      async send(sessionId, input, newAssignment) {
        if (!services.enabled()) return { ok: false as const, error: "Subagents are disabled" }
        if (!services.manager || !services.eventWriter) return { ok: false as const, error: "Subagent control is unavailable" }
        const child = await services.manager.read(sessionId)
        if (child?.kind !== "subagent") return { ok: false as const, error: "The subagent was not found" }
        const afterRunId = newAssignment ? await completedRunForAssignment(services.eventStore, sessionId, child) : undefined
        await savingChildInterrupt(services.eventStore, sessionId)
        const outcome = await deliverSessionInput({
          manager: services.manager,
          projectionReader: services.eventStore,
          eventWriter: services.eventWriter,
        }, sessionId, input, newAssignment ? { afterRunId, start: (assignment) => resume(sessionId, assignment) } : undefined)
        if (outcome.status === "refused") return { ok: false as const,
          ...(outcome.reason === "handing_off" ? { kind: "handing_off" as const } : {}),
          error: outcome.detail ?? (outcome.reason === "handing_off" ? "This agent has started its handoff and cannot read another message. Your draft was kept." : outcome.reason === "settled" ? await settledSendRefusal(services.eventStore, sessionId) : "The subagent was not found") }
        // A receipt confirms a message the child holds already, and the
        // child's transcript retires the sender's copy when it shows it.
        const receipt = outcome.confirmedSubmissionIds ? { confirmedSubmissionIds: outcome.confirmedSubmissionIds, inTranscript: outcome.status === "delivered" ? outcome.inTranscript ?? true : true } : {}
        if (outcome.status !== "held" || outcome.reason !== "interrupted") return { ok: true as const, ...receipt }
        // A copy sent again also starts the child that its first copy did
        // not start, such as when the runtime stopped before that start.
        const resumed = await resume(sessionId)
        return resumed.ok ? { ...resumed, ...receipt } : { ok: false as const, error: `${resumed.error} Your message is kept, and the subagent reads it when it resumes.` }
      },
    },
    dispose() {},
  }
}

/** One run as the kernel's child-session history reads it. A run that a
 *  Cancel made final after it ended failed or partial carries the notice
 *  that tells its parent of that Cancel, once (ARCH-SESSIONS-016). */
function childSessionRun({ toolUseId: parentToolUseId, ...run }: SubagentRunEntry) {
  return {
    ...run,
    parentToolUseId,
    ...(run.canceledAfter === undefined ? {} : { cancellationNotice: (run.status === "stopped" ? stoppedSubagentContent : cancelledSubagentContent)(run.agentType, run.description) }),
  }
}

/** A send that raced settlement is never a new assignment. */
async function settledSendRefusal(reader: Parameters<typeof readSubagentRuns>[0], sessionId: string): Promise<string> {
  const status = (await readSubagentRuns(reader, sessionId)).at(-1)?.status
  if (status === "completed") return "This assignment just ended. Send a new assignment when the subagent has finished saving."
  return status === undefined || isFinalSubagentRun(status)
    ? "This subagent was canceled and is final, so it reads no more messages."
    : "This subagent's attempt ended, so it reads no message. Resume it to start a new attempt."
}

/** The agent types the roster names, from the tree check so every agent of
 *  the tree reads the same roster. Each keeps its declared tools, because the
 *  roster's read-only mark is the persona's declaration (ARCH-TOOLS-011), as
 *  dispatch reads it. */
function rosterAgents(agents: ReadonlyMap<string, AgentDefinition>, has: CapabilityCheck): ReadonlyMap<string, AgentDefinition> {
  return new Map([...agents].filter(([name]) => has(`persona:${name}`)))
}

/** The catalog of the personas that `kernel`'s agent may dispatch. */
function roster(kernel: KernelToolDeps, capabilities: CapabilityCheck): readonly SectionRun[] {
  return subagentRosterRuns(rosterAgents(scopedAgentRegistry(kernel.personas ?? new Map(), kernel.allowedSubagentTypes), capabilities), capabilities, kernel.unattendedTree === true)
}

/** Capabilities a child dispatch requires: this module and its dependencies. */
function subagentModuleRequirements(): readonly ModuleId[] {
  return [subagentsModule.id, ...subagentsModule.dependencies]
}

/** Dispatching a subagent starts work that outlives this turn, so it takes a
 *  host that owns it. No owner, no dispatch surface. */
function createSubagentsRuntime(services: ModuleRuntimeServices): SubagentsRuntime | undefined {
  const owner = services.dispatchOwner
  const subagentSessions = services.subagentSessions
  if (!owner || !subagentSessions || !services.sessionId || !services.conversation.aggregateId) return undefined
  const { sessionId, usageProfile, purpose } = services
  const conversationId = services.conversation.aggregateId
  const toolDeps = (serving: ServingModel, definitionAvailability: DefinitionAvailabilitySnapshot): SubagentDispatchDeps => ({
      userDataRoot: services.userDataRoot,
      accountHome: services.accountHome,
      agentRegistry: services.personas,
      capabilityRequirements: subagentModuleRequirements(),
      skills: services.boundSkills ?? services.definitions.skills(),
      definitionAvailability,
      createRunner: services.createRunner,
      planChildCapabilities: services.planChildCapabilities,
      modelFamily: serving.modelFamily,
      availableModels: services.availableModels?.get(serving.modelFamily) ?? serving.availableModels,
      parentModel: serving.model,
      parentEffort: serving.effort,
      parentSpeed: serving.speed,
      parentProviderOptions: serving.providerOptions,
      parentPromptKind: services.promptKind,
      parentPurpose: purpose.kind,
      resolveRoles: services.resolveRoles ?? EMPTY_ROLE_RESOLVER,
      ...(purpose.kind === "workflow-agent" ? { briefScope: purpose.briefScope } : {}),
      ...("briefedPersonWords" in purpose ? { briefedPersonWords: purpose.briefedPersonWords } : {}),
      ...(purpose.kind === "workflow-agent" || purpose.kind === "subagent" ? { inheritedIntent: purpose.inheritedIntent } : {}),
      allowedSubagentTypes: services.allowedSubagentTypes,
      onRenderEvent: services.onBackgroundEvent ?? services.onEvent,
      onChildRenderEvent: services.onChildEvent ?? ((_childSessionId, event) => (services.onBackgroundEvent ?? services.onEvent)(event)),
      waitForEventCapacity: services.waitForEventCapacity,
      backgroundTasks: owner.tasks,
      deliverParentNotification: async (_parentSessionId, notice) => {
        owner.tasks.deliverDurableSubagentNotification(notice)
        return true
      },
      childSlots: services.childSlots,
      subagentSessions,
      sessionDir: services.sessionDir,
      providerSessionKey: services.conversation.providerSessionKey,
      sessionId,
      sessionEventWriter: services.sessionEventWriter,
      ...(usageProfile ? { usageProfile } : {}),
      authProfileId: services.activeProfileId ?? usageProfile?.profileId ?? "default",
      ...(services.conversation.awaitDurableFacts ? { awaitDurableFacts: services.conversation.awaitDurableFacts } : {}),
      ...(services.auditObserver ? { auditObserver: services.auditObserver } : {}),
      ...(services.usageObserver ? { usageObserver: services.usageObserver } : {}),
      ...(services.sessionEventStore ? { sessionEventStore: services.sessionEventStore } : {}),
      ...(services.projectionReader ? { sessionEventReader: services.projectionReader } : {}),
      captureRuntimeConfig: services.captureRuntimeConfig,
      captureProviderConnection: services.captureProviderConnection,
      awaitModelAccessSettled: services.awaitModelAccessSettled,
      ...(services.resolveEnvSnapshot ? { resolveEnvSnapshot: services.resolveEnvSnapshot } : {}),
      moduleSelection: services.moduleSelection,
      inheritableRuntimeSurfaces: services.inheritableRuntimeSurfaces,
  })
  return {
    conversationId,
    // A Resume reopens the recorded run, so the current selection's
    // availability is read only to complete its dependencies.
    // The availability owner imports the module catalog, which installs this
    // descriptor, so a Resume loads it on demand.
    resume: async (childSessionId, admission, { turnBudget, window, assignment } = {}) => {
      // Only a running host's runtime is reachable for a Resume, and a capability plan registers with no host.
      if (!services.servingModel) throw new Error("A capability plan has no serving model to resume a child on.")
      const { definitionAvailabilityOf } = await import("../config/policy/definition-availability.js")
      const availability = definitionAvailabilityOf(services.definitions.captureRevision(), services.moduleSelection().enabledModuleIds, disabledTypesOf(services.captureRuntimeConfig().moduleSections))
      return createSubagentDispatch({ ...toolDeps(services.servingModel, availability), ...admission }).resume(childSessionId, {
        executionCwd: services.executionCwd, projectRoot: services.projectRoot, stateDir: services.stateDir,
        artifactScopeId: services.conversation.artifactScopeId, conversationId, signal: owner.signal,
        capabilityAccess: services.capabilityAccess, ...(assignment ? { assignment } : {}), ...(window ? { resumeWindow: window } : {}),
      }, turnBudget)
    },
    toolDeps,
  }
}

const NO_AGENT_TYPE = "every agent type is turned off in subagents.disabled_types"
const NO_REGISTRY = "no subagent registry available"
const planRunsNoTool = () => Promise.reject(new Error("A capability plan runs no tool."))

const subagent = {
  category: "opt-in",
  action: "task_subagent",
  cloneInheritance: "reconstruct",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 17,
  shortForm: { trees: "except-attended-root", summary: "Launch a subagent for a focused subtask in an isolated context." },
  registrations: {
    subagent: {
      capabilities: ["subagents"],
      create: ({ kernel, modules }) => {
        // While the tree's capture turns every agent type off, the tree has nothing to dispatch, so it plans no
        // dispatch tool, as with this module off (PI-CAP-023). The tree's capture decides, so every agent of the tree
        // plans the same tools (ARCH-CONTEXT-018).
        if (kernel.definitionAvailability.tree.availablePersonas.size === 0) return { reason: NO_AGENT_TYPE }
        const runtime = modules.get(subagentsRuntime)
        const unattendedChat = kernel.unattendedTree === true
        if (!runtime) return { unusable: { tool: subagentToolDefinition(kernel.treeCapabilities, unattendedChat), reason: NO_REGISTRY } }
        // A capability plan (`planRunCapabilities`) reads only whether the tool is usable and calls nothing.
        const tool = kernel.servingModel
          ? createSubagentTool(runtime.toolDeps(kernel.servingModel, kernel.definitionAvailability.live), kernel.treeCapabilities, unattendedChat)
          : subagentToolWith(planRunsNoTool, kernel.treeCapabilities, unattendedChat)
        // The catalog is this agent's own, so it belongs to the contract that its call reads, never to the tool bytes.
        return { tool: { ...tool, contractReference: () => runsText(roster(kernel, kernel.treeCapabilities)) } }
      },
    },
    "subagent.script": {
      capabilities: ["subagents"],
      scriptFunction: "agent",
      recordsWhenTaken: true,
      create: ({ kernel, modules }) => {
        if (kernel.definitionAvailability.tree.availablePersonas.size === 0) return { reason: NO_AGENT_TYPE }
        const runtime = modules.get(subagentsRuntime)
        if (!runtime) return { unusable: { tool: scriptAgentWith(planRunsNoTool, kernel.treeCapabilities), reason: NO_REGISTRY } }
        return { tool: scriptAgentWith(kernel.servingModel ? createScriptAgent(runtime.toolDeps(kernel.servingModel, kernel.definitionAvailability.live)) : planRunsNoTool, kernel.treeCapabilities) }
      },
    },
  },
} as const satisfies ToolDeclaration<"subagents">


export const subagentsModule = {
  id: "subagents",
  dependencies: [],
  protocol: moduleProtocol({ contract: subagentsProtocol, create: createSubagentsProtocol }),
  producesBackgroundWork: true,
  runtime: { handle: subagentsRuntime, create: createSubagentsRuntime },
  service: { handle: subagentContinuationService, create: createSubagentContinuationService },
  workspaceMigrations: [
    { phase: "stored-facts", order: 30, label: "child runs v4 with cloud agents and resumes v2", run: ({ dbFile }) => { migrateRunRecords(dbFile) } },
    { phase: "stored-facts", order: 31, label: "subagent completions v6", run: ({ dbFile }) => { migrateCompletions(dbFile) } },
  ],
  facts: { prefixes: ["child_run.", "subagent."], sessionSchemas: () => SubagentRunFactSchemas, folders: [{ type: "child_run.created", path: ["executionCwd"] }] },
  sessionAdmission: {
    affectedSessions: (fact) => isOneOf(SUBAGENT_RUN_FACT_TYPES, fact.type) ? [fact.sessionId] : [],
  },
  sessionHistory: {
    createToolSummaryReader: createSubagentToolSummaryReader,
    recover: async (input) => { await recoverStaleSubagentRuns(input) },
  },
  // A Stop of a subagent ends its run whatever its lifecycle: a live run
  // through its control, a waiting one by its recorded completion. The
  // parent agent's Resume continues it unless a person made its latest cut.
  childSession: subagentChildSession,
  // Deleting a child stops it as a person's Stop does, before the kernel
  // unlinks and deletes it.
  sessionDeletion: {
    kind: "subagent",
    settle: async ({ sessionId, session, reader, projectionReader, writer, projectRoot, deliverNotification }) => {
      if (session.kind !== "subagent") throw new Error("Subagent deletion requires subagent metadata")
      await settleDeletedSubagent({
        eventStore: reader, projectionReader, writer, projectRoot, deliverNotification,
        childSessionId: sessionId, parentSessionId: session.launchedFrom.parentSessionId, conversationId: session.conversationId,
      })
    },
  },
  childSessionHistory: {
    reportedPullRequests,
    openRunCandidates: openChildRunCandidates,
    readAgentType: async (reader, sessionId) => (await readSubagentRuns(reader, sessionId)).at(-1)?.agentType,
    factTypes: SUBAGENT_RUN_FACT_TYPES,
    endFactTypes: ["subagent.completed"],
    loadRuns: (events) => loadSubagentRunsFromEvents(events).map(childSessionRun),
    readRuns: async (reader, sessionId) => (await readSubagentRuns(reader, sessionId)).map(childSessionRun),
    readWorkOfEach: async (reader, sessionIds) => new Map([...await readSubagentWorkOfEach(reader, sessionIds)].map(([sessionId, outcome]) =>
      [sessionId, outcome.status === "rejected" ? outcome : { status: "fulfilled", value: {
        ...outcome.value, runs: outcome.value.runs.map(childSessionRun),
        publicationWindows: outcome.value.runs.flatMap((run) => run.agentType === "ship" && run.personaKind === "persona" && (run.status === "completed" || run.status === "partial")
          && run.createPosition !== undefined && run.completionPosition !== undefined && run.prompt && publicationScope(run.prompt)
          ? [{ start: run.createPosition, end: run.completionPosition }] : []).sort((a, b) => a.end - b.end),
      } }])),
    preparePaused: (sessionId, childRunId, by) => prepareSessionFactAppend(sessionId, buildSubagentPaused({
      childRunId, pausedBy: by === "agent" ? "person" : by,
    })),
    readParentReconciliationRuns: async (reader, parentSessionId, children) => new Map([...await readSubagentParentReconciliationRuns(reader, parentSessionId, children)].map(([childSessionId, { runs, latestRunId }]) => [childSessionId, {
      latestRunId,
      runs: runs.map((run) => ({ ...childSessionRun(run), isLaunchRun: run.isLaunchRun })),
    }])),
    holdParentReconciliationRuns: holdSubagentParentRuns,
    prepareCompleted: (sessionId, input) => prepareSessionFactAppend(sessionId, buildSubagentCompleted(input)),
    createAuthority: createSubagentSessionAuthority,
  },
  retainedDiagnostics: { children: readChildExecutionMetrics },
  contributions: [
    { domain: "agentTasks", id: "subagent", value: subagentTasks },
    { domain: "tools", id: "subagent", value: { kind: "tool", name: "subagent", declaration: subagent } },
    // The subagent catalog varies with the dispatcher's grant, so it renders in the
    // session tier and the dispatch tool's bytes stay shared (ARCH-CONTEXT-018). A
    // short-form dispatch tool, which every agent below the root of an attended tree
    // gets, carries it in its contract instead (ARCH-CONTEXT-039).
    { domain: "promptSections", id: SUBAGENT_ROSTER_SECTION, value: { name: "Subagents", description: "Which agents the main agent can start, and when to use each one.", because: "It goes away with the Subagents switch in Agents & workflows." } },
    { domain: "promptFragments", id: SUBAGENT_ROSTER_SECTION, value: {
      order: 0,
      render: ({ kernel, tools, capabilities }) => {
        const tool = tools.get("subagent")
        return tool && !tool.shortForm ? roster(kernel, capabilities) : undefined
      },
    } },
    { domain: "definitions", id: "subagents", value: { kind: "agent", roles: true, retainInstalled: true, disabledTypes: disabledTypesOf } },
    { domain: "config", id: subagentsConfigSection.key, value: subagentsConfigSection },
    { domain: "settings", id: "subagents", value: { control: "binary", topic: "Agents & workflows", heading: "Delegation", shortcutRank: 160, label: "Subagents", keywords: "delegation", description: "Let agents hand parts of the work to other agents." } },
  ],
} as const satisfies FirstPartyModule
