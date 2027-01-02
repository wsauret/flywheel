import { randomUUID } from "node:crypto"
import { resolveSessionDir } from "../../../infra/platform/files/paths.js"
import type { AgentHostContextOptions } from "../../agent-runtime/runner/turn-host/types.js"
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { AgentConversation, AgentOptions, RoleHold, RunnerToolSurfaces } from "../../agent-runtime/types.js"
import type { ProviderSession } from "../../agent-runtime/request/provider-runtime-cache.js"
import type { ResolvedRole } from "../../config/roles.js"
import { SESSION_TITLE_PURPOSE } from "../../agent-runtime/session-title-generation.js"
import type { ChatSessionDeps } from "../types.js"

interface ChatRequestOptionsInput {
  readonly deps: ChatSessionDeps
  readonly workspace: () => Promise<import("../../agent-runtime/tools/environment/execution-environment.js").ExecutionEnvironment | undefined>
  readonly surfaces: Required<Pick<RunnerToolSurfaces, "background" | "foregroundBashHold" | "askUser">>
  readonly awaitDurableFacts: () => Promise<void>
  /** The chat's provider session identity, which its sends and its pre-start share. */
  readonly providerSessionKey: () => string
}

/**
 * What decides the requests of one chat session's runs: its sends, the pre-start of its next send, and a call of
 * its tree's shared host. A send and the chat's pre-start share their options, so the engine that the pre-start
 * started is the one that the send asks for.
 */
export function createChatRequestOptions(input: ChatRequestOptionsInput) {
  const { deps, surfaces } = input
  const { sessionId, projectRoot, stateDir, userDataRoot, accountHome } = deps
  // The chat role's pair that the chat resolved first, which every later send and pre-start keeps (ARCH-RUNTIME-082).
  const roleHold: RoleHold = {}

  /** The chat's tree as the conversation of a run on `providerSessionKey`, before the writes that a send adds. */
  const tree = (providerSessionKey: string | undefined) => ({
    kind: "durable-tree", sessionId, conversationId: deps.conversationId, providerSessionKey,
    resolveLeafId: () => deps.treeWriter.getLeafId(),
    committedTree: () => deps.treeWriter.getState(),
    captureCommittedForkMessages: () => deps.treeWriter.captureCommittedForkMessages(),
  }) as const

  async function send(selectedModel: ResolvedRole | undefined, provider: ProviderSession) {
    const executionEnvironment = await input.workspace()
    return {
      agentRegistry: deps.personas,
      model: selectedModel?.model,
      effort: selectedModel?.effort,
      requestSelection: (currentRoles: Awaited<ReturnType<typeof deps.resolveRoles>>) => ({ roleId: "chat", ...currentRoles.get("chat") }),
      roleHold,
      speed: selectedModel?.speed,
      providerOptions: selectedModel?.providerOptions,
      proactiveCompactionThreshold: deps.proactiveCompactionThreshold,
      availableModels: deps.availableModels,
      activeProfileId: deps.activeProfileId,
      resolveRoles: deps.resolveRoles,
      executionCwd: deps.executionCwd,
      currentExecutionCwd: () => deps.executionCwd,
      projectRoot,
      stateDir,
      userDataRoot,
      accountHome,
      sessionDir: resolveSessionDir(sessionId, stateDir),
      createChildConversation: deps.createChildConversation,
      moduleSelection: deps.moduleSelection,
      ...(deps.capabilityAccess ? { capabilityAccess: deps.capabilityAccess } : {}),
      purpose: { kind: deps.rootChatCompletion?.unattended ? "unattended-chat" : "interactive-chat" },
      // Read auth at runner-creation time (per turn). With ChatSessionDeps.auth
      // backed by a getter that forwards to workflowDeps, this reflects auth
      // modal mutations applied since the prior turn.
      auth: deps.auth,
      runtimeSurfaces: {
        recall: (recallInput) => deps.treeWriter.recall(recallInput),
        ...surfaces,
        ...(executionEnvironment ? { executionEnvironment } : {}),
        startWorkflow: deps.startWorkflow,
        workflowMode: deps.workflowMode,
        ...(deps.sessionMessaging ? { sessions: deps.sessionMessaging } : {}),
      },
      sessionEventWriter: deps.infra.sessionEventWriter,
      sessionEventStore: deps.infra.eventStore,
      sessionEventReader: deps.infra.projectionReader,
      ...(deps.subagentSessions ? { subagentSessions: deps.subagentSessions } : {}),
      providerSession: provider,
    } satisfies Partial<AgentHostContextOptions>
  }

  return {
    send,
    /** The conversation of one send: the chat's tree, from `priorMessages`, which the send's loop writes through the
     *  tree writer. A message that the loop appends once `isLive` no longer holds is dropped. */
    conversation(run: {
      readonly providerSessionKey: string | undefined
      readonly priorMessages: readonly ConversationMessage[]
      readonly isLive: () => boolean
      readonly recordInterruption: () => Promise<ConversationMessage>
      readonly onAssistantMessage: (message: Extract<ConversationMessage, { kind: "assistant" }>) => void
    }): Extract<AgentConversation, { kind: "durable-tree" }> {
      const { treeWriter } = deps
      return {
        ...tree(run.providerSessionKey),
        priorMessages: run.priorMessages,
        recordInterruption: run.recordInterruption,
        reserveMessageId: treeWriter.reserveMessageId,
        releaseMessageId: treeWriter.releaseMessageId,
        append: (message, entryId) => {
          if (!run.isLive()) return
          if (message.kind === "assistant") run.onAssistantMessage(message)
          return treeWriter.recordCanonicalMessage(message, entryId)
        },
        carryTurnEnd: () => treeWriter.carryTurnEnd(),
        recordCompaction: (compaction) => treeWriter.recordCompaction(compaction).then((result) => result?.messages),
        flush: (protectedToolUseIds, finalizedCheckpointSwaps) => treeWriter.flushSavePoint(protectedToolUseIds, finalizedCheckpointSwaps),
        awaitDurableFacts: input.awaitDurableFacts,
      }
    },
    /** The chat's next send on `provider`, for its pre-start (`RequestPreparer`), and the read of its history, which
     *  the preparation runs only when it prepares a request. Between turns the history ends with the chat's reply,
     *  which the person's next message follows, so the read allows an assistant tail. A preparation writes nothing, so
     *  its conversation's writer takes nothing. */
    async prestart(provider: ProviderSession) {
      const roles = await deps.resolveRoles()
      const options: AgentOptions & { readonly providerSession: ProviderSession } = {
        ...await send(roles.get("chat"), provider),
        conversation: { ...tree(input.providerSessionKey()), priorMessages: [], append: () => {}, reserveMessageId: async () => randomUUID() },
        lifecycle: { kind: "one-shot" },
        onEvent: () => {},
      }
      return { options, readHistory: async () => (await deps.treeWriter.buildContext({ allowAssistantTail: true })).messages }
    },
    /** One call of the chat tree's shared host on `role`'s setting. It runs as a side call of the tree, which shares
     *  its host with every tree-hosted run whatever its purpose: the host's place reads no prompt and no tool grant. */
    host(role: ResolvedRole, provider: ProviderSession): AgentHostContextOptions & { readonly providerSession: ProviderSession } {
      return {
        model: role.model,
        effort: role.effort,
        speed: role.speed,
        providerOptions: role.providerOptions,
        resolveRoles: deps.resolveRoles,
        requestSelection: (currentRoles) => ({ roleId: role.roleId, ...currentRoles.get(role.roleId) }),
        purpose: SESSION_TITLE_PURPOSE,
        auth: deps.auth,
        executionCwd: deps.executionCwd,
        projectRoot,
        stateDir,
        userDataRoot,
        accountHome,
        // A chat is the root of its tree.
        treeRootSessionId: sessionId,
        memorySnapshot: null,
        runtimeSurfaces: {},
        conversation: { kind: "stateless" },
        lifecycle: { kind: "one-shot" },
        onEvent: () => {},
        providerSession: provider,
      }
    },
  }
}
