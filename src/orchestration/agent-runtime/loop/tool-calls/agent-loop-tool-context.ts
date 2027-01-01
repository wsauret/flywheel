import { backgroundLauncher } from "../../../../infra/process-supervisor.js"
import type { AgentLoopOptions } from "../../agent-loop-types.js"
import { liveExecutionCwd } from "../../types.js"
import type { RequestToolSurfaceOwner } from "../../request/request-tool-surface.js"
import { FileReadLedger } from "../../tools/files/file-read-ledger.js"
import type { ToolContext, ToolNameMap } from "../../tools/types.js"
import type { ServingAttempt } from "../../llm/types.js"
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import { prepareRequestPrompt } from "../turn/preparation/request-preparation.js"
import type { ModelInteractionProfile } from "../../request/prompt/model-interaction-profile.js"

interface AgentLoopToolContextInput {
  options: AgentLoopOptions
  signal: AbortSignal | undefined
  attempt: () => ServingAttempt
  handoff: ToolContext["handoff"]
  snapshotConversation: () => Promise<ConversationMessage[]>
  contextAdmission: NonNullable<ToolContext["contextAdmission"]>
  turnHasVisibleText: NonNullable<ToolContext["turnHasVisibleText"]>
  turnHop: NonNullable<ToolContext["turnHop"]>
  /** The loop's model-visible history, which the prompt of a request reads. */
  conversationHistory: () => readonly ConversationMessage[]
  committedTree: ToolContext["committedTree"]
  chargeModelRequest: NonNullable<ToolContext["chargeModelRequest"]>
}

interface AgentLoopToolContext {
  /** The loop's single surface owner: every request resolves through it. */
  surface: RequestToolSurfaceOwner
  toolContext: ToolContext
  prepareCurrentPrompt(profile: ModelInteractionProfile): Promise<void>
}

function toolNameMap(registrationIdentities: ReadonlyMap<string, string>): ToolNameMap {
  return {
    logical: (presented) => registrationIdentities.get(presented) ?? presented,
    presented: (logical) => {
      for (const [presented, id] of registrationIdentities) if (id === logical) return presented
      return logical
    },
  }
}

export function createAgentLoopToolContext(input: AgentLoopToolContextInput): AgentLoopToolContext {
  const { options, signal, handoff, snapshotConversation, contextAdmission, turnHasVisibleText, turnHop, conversationHistory, committedTree, chargeModelRequest } = input
  const surface = options.tools
  const toolContext: ToolContext = {
    persistentProcesses: options.persistentProcesses,
    admitPersistentProcess: options.persistentProcesses && options.allowPersistentProcesses
      ? options.allowPersistentProcesses
      : undefined,
    // Read at each call, so a move of the chat reaches the calls of its next message (ARCH-DIRECTORIES-027).
    get executionCwd() { return liveExecutionCwd(options) },
    executionEnvironment: options.executionEnvironment,
    readLedger: new FileReadLedger(),
    projectRoot: options.projectRoot,
    stateDir: options.stateDir,
    userDataRoot: options.userDataRoot,
    protectedTraversalRoots: options.protectedTraversalRoots,
    signal,
    disposalSignal: options.disposalSignal,
    backgroundSignal: options.background?.signal,
    handoff,
    scratchDir: options.scratchDir,
    spawnOwned: options.launcher && backgroundLauncher(options.launcher).spawnOwned,
    moduleRuntimes: options.moduleRuntimes,
    repositoryObservers: options.repositoryObservers,
    snapshotConversation,
    contextAdmission,
    turnHasVisibleText,
    turnHop,
    committedTree,
    chargeModelRequest,
    // Read from the request in flight, not captured. Grants use logical tool
    // identities even when the provider receives a contract-specific adapter,
    // and only the tools this agent may call, so a general clone inherits no
    // tool its parent's calls are refused.
    get availableTools() { return new Set(surface.current().usableToolNames) },
    get unavailableTools() { return surface.current().unavailableToolNames },
    get capabilities() { return surface.current().capabilities },
    get toolNames() { return toolNameMap(surface.current().registrationIdentities) },
    artifactScopeId: options.artifactScopeId,
    retrievalSessionId: options.retrievalSessionId,
    sessionId: options.sessionId,
    conversationId: options.conversationId,
    parentToolUseId: options.parentToolUseId,
    flushCanonicalMessages: options.flushCanonicalMessages,
    backgroundTasks: options.background?.tasks,
    sessionEventWriter: options.sessionEventWriter,
    sessionEventStore: options.sessionEventStore,
    projectionReader: options.sessionEventReader,
    capabilityAccess: options.capabilityAccess,
  }

  return {
    surface,
    toolContext,
    prepareCurrentPrompt: async (profile) => {
      await prepareRequestPrompt(options, profile, input.attempt(), conversationHistory())
    },
  }
}
