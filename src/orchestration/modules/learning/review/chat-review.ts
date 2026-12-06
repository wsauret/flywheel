import type { CapturedModuleConfig, ChatModuleHost, ChatModuleHostInput } from "../../../chat/chat-module-host.js"
import { moduleRuntimeHandle } from "../../../../infra/definitions/modules/module-runtime.js"
import { createLearningReview } from "./learning-review.js"
import { deliverLearningNotices, learningAuditStores, noticeHandling, reconcileLearning } from "./reconciliation.js"
import { learningReviewPolicy, memoryCurationProposalsEnabled } from "../config.js"
import type { MemoryCurationHandling, MemoryCurationOutcome } from "../curation/memory-curation.js"
import type { ChatMemoryCuration } from "./chat-curation.js"

/** The learning resource of one attached chat: the review, its reconciliation,
 *  and memory curation. */
export interface LearningChatHost extends ChatModuleHost {
  /** Runs one memory curation the person asked for and records its proposal.
   *  Starts no turn. */
  curateMemory(): Promise<MemoryCurationOutcome>
  /** What this chat's capabilities let a curation proposal ask of the person. */
  curationHandling(): MemoryCurationHandling
}

export const learningChatHost = moduleRuntimeHandle<LearningChatHost>("learning")

/** The optional review and its reconciliation belong to one admitted chat
 * host. The session's background scope owns the review fork. */
export function createChatLearningReview(input: ChatModuleHostInput): LearningChatHost | undefined {
  const { deps } = input
  if (!deps.reviewConfig || !deps.capabilityAccess) return undefined
  const { sessionId, projectRoot, userDataRoot, accountHome } = deps
  // The policy of the latest completed turn decides whether a settled review
  // checks the curation triggers.
  let capturedConfig: CapturedModuleConfig = deps.reviewConfig
  let curation: Promise<ChatMemoryCuration> | undefined
  const memoryCuration = (): Promise<ChatMemoryCuration> => {
    curation ??= import("./chat-curation.js").then(({ createChatMemoryCuration }) => createChatMemoryCuration(input))
    return curation
  }
  const readNode = deps.infra.projectionReader.readSessionContentNode?.bind(deps.infra.projectionReader)
  const review = createLearningReview({
    sessionId,
    config: learningReviewPolicy(deps.reviewConfig),
    capabilities: deps.capabilityAccess,
    sessionEventWriter: deps.infra.sessionEventWriter,
    readContentNode: readNode
      ? hash => readNode(sessionId, hash)
      : undefined,
    moduleSelection: deps.moduleSelection,
    spawnReview: async (spec) => {
      const { createLearningReviewSpawner } = await import("./chat-review-spawn.js")
      return createLearningReviewSpawner(input)(spec)
    },
    onSettled: async () => {
      if (!memoryCurationProposalsEnabled(capturedConfig)) return
      await (await memoryCuration()).proposeIfDue()
      await deliverAtNextTurn()
    },
  })
  // A notice recorded while the chat runs reaches it at its next drain, and
  // one recorded while it is parked folds into its history without starting
  // a turn, so the next message of the person reads it (PI-AGENT-154). A
  // chat with no live runner gets it from the sweep when its next turn
  // builds one.
  const deliverAtNextTurn = async (): Promise<void> => {
    if (!input.hasActiveTurn()) return
    const capabilities = deps.capabilityAccess
    if (capabilities && !capabilities.available("learning")) return
    await deliverLearningNotices({ store: deps.infra.projectionReader, sessionId, conversationId: deps.conversationId }, (text) => {
      if (!input.hasActiveTurn()) return
      if (input.mailbox.parked) input.mailbox.enqueueHeldSilentSystem(text)
      else input.mailbox.enqueueSilentSystem(text)
    }, noticeHandling(capabilities))
  }
  let replayed = false
  return {
    async beforeTurn() {
      await reconcileLearning({
        sessionId,
        conversationId: deps.conversationId,
        store: deps.infra.projectionReader,
        writer: deps.infra.sessionEventWriter,
        projectRoot,
        auditStores: learningAuditStores({ projectRoot, userDataRoot, accountHome }),
        appendSystemTurn: async (content) => { await deps.treeWriter.commitSystemTurn(content) },
        capabilities: deps.capabilityAccess,
      })
    },
    async replay(messages) { if (!replayed) { replayed = true; await review.replay(messages) } },
    noteAssistantMessage: review.noteAssistantMessage,
    noteUserTurn: review.noteUserTurn,
    onTurnCompleted: (config) => {
      if (config) capturedConfig = config
      review.onTurnCompleted(config ? learningReviewPolicy(config) : undefined)
    },
    review() { review.learn(); return true },
    async curateMemory() { return (await memoryCuration()).requested() },
    curationHandling: () => noticeHandling(deps.capabilityAccess),
    dispose: review.settled,
  }
}
