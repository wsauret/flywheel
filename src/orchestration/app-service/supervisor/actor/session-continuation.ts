import { isActiveActivity } from "../../../../protocol/runtime/app-service-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../../infra/diagnostics/operation-log.js"
import type { ChatRunner } from "../../../chat/runner-types.js"
import type { HeldRetainedOperation } from "../../../module-contract/module-seams.js"
import { entryActivity } from "../../../session-store/activity.js"
import { readChatTurnEnd } from "../../../session/control/chat-session-run-evidence.js"
import { authorizesConversationBoundary, conversationContinuationBoundary, readPlannedSessionContinuationAsync } from "../../../session/conversation/tree/planned-continuation-cell.js"
import { CONTINUATION_MESSAGES, isResumableTurnEnd, isVisibleTurnEnd } from "../../../session/conversation/turn-end-record.js"
import { tryOpenConversationTree } from "../../../session/conversation/tree/conversation-tree-handle.js"
import { reconcileAgentInput } from "../../../session/history/agent-input-reconciliation.js"
import { activateDurableChat, chatExchangeOwner, refreshOpenChatDisplay } from "./session-reactivation.js"
import type { SessionMutation, SessionRuntimeActorContext } from "./session-runtime-actor-types.js"
import type { ResumeChatOutcome } from "../runtime-supervisor-types.js"
import type { createBackgroundNotificationDelivery } from "../session-background-notifications.js"

const log = Log.create({ service: "session-runtime-actor" })
const ready = <A>(outcome: A): (() => Promise<A>) => () => Promise.resolve(outcome)

/** Called inside the session mailbox. Execution is returned as a tail so runner
 * attachment can enter that mailbox only after durable admission completes. */
export function createSessionContinuation(
  sessionId: string,
  ctx: SessionRuntimeActorContext,
  owner: {
    readonly isClosing: () => boolean
    readonly clearFailure: () => void
    readonly ensureChatRunner: () => Promise<ChatRunner>
    readonly ownAcceptedWork: <A>(work: Promise<A>) => Promise<A>
    /** Whether the actor is open and its session resident: work begun while
     *  open is stale once this is false, as the actor never opens again. */
    readonly admitsWork: () => boolean
    readonly backgroundNotifications: ReturnType<typeof createBackgroundNotificationDelivery>
    /** Reads the open display again from the conversation, in the mailbox. */
    readonly refreshDisplay: () => void
  },
) {
  /** The runner's writer commits held work outside the turn's own events,
   *  so the open display shows its record only once it reads the
   *  conversation again. */
  function shown(operation: HeldRetainedOperation): HeldRetainedOperation {
    return {
      kind: operation.kind, key: operation.key, landed: owner.refreshDisplay,
      commit: async () => {
        const result = await operation.commit()
        if (result.kind !== "committed") return result
        return {
          ...result,
          dispatch: async () => {
            const dispatched = await result.dispatch()
            if (dispatched) owner.ownAcceptedWork(dispatched.settlement)
          },
        }
      },
    }
  }

  /** The module work this chat holds in cells, from every installed kind. */
  async function readRetained(conversationId: string): Promise<readonly HeldRetainedOperation[]> {
    return (await Promise.all(ctx.retainedOperations.map((authority) => authority.read({ sessionId, conversationId })))).flat()
  }

  /** Startup and admission finish outside the mailbox. A lifecycle command
   * that supersedes either prevents the committed input from waking a turn. */
  function continueCommitted(start: (runner: ChatRunner) => boolean | Promise<boolean>): () => Promise<boolean> {
    return async () => {
      try {
        const runner = await owner.ensureChatRunner()
        await (await ctx.runnerCapabilities()).authAdmission.admit(sessionId)
        if (!owner.admitsWork()) return false
        return await start(runner)
      } catch {
        return false
      }
    }
  }

  async function resume(): Promise<() => Promise<ResumeChatOutcome>> {
    const refused = (reason: string): (() => Promise<ResumeChatOutcome>) => ready({ ok: false, reason })
    if (owner.isClosing() || ctx.isDisposed()) return refused("Session is closing")
    owner.clearFailure()
    const activation = await activateDurableChat(ctx, sessionId)
    if (activation.status === "unavailable") return refused(`Session ${sessionId} is no longer available`)
    const entry = ctx.sessionStore.get(sessionId)
    if (entry?.kind !== "chat") return refused(`Session ${sessionId} is not a chat`)
    if (entry.runner && isActiveActivity(entryActivity(entry))) return refused("A turn is already running")
    const retained = await readRetained(entry.conversationId)
    if (retained.length > 0) {
      return async () => {
        const runner = await owner.ensureChatRunner()
        if (!runner.acceptRetainedOperation) return { ok: false, reason: "The runner cannot accept retained work" }
        for (const operation of retained) await runner.acceptRetainedOperation(shown(operation))
        // Held work retires its cell in the commit that lands its record, so
        // a cell that is still there is work that did not commit.
        const waiting = await readRetained(entry.conversationId)
        if (retained.some((operation) => waiting.some((cell) => cell.kind === operation.kind && cell.key === operation.key))) {
          return { ok: false, reason: "The chat's held work did not commit. A concurrent change kept it, or it waits for the answer to an open question. Resume again to retry." }
        }
        return { ok: true }
      }
    }
    // A deferred cut can be what makes the turn resumable.
    await ctx.projectionReader.settleBefore?.([sessionId])
    const turnEnd = (await readChatTurnEnd(ctx.projectionReader, entry.conversationId))?.end
    if (!isResumableTurnEnd(turnEnd)) return refused("Nothing to resume: the last turn finished, or the person ended it")
    const authority = turnEnd?.reason === "crash" ? await readPlannedSessionContinuationAsync(ctx.projectionReader, sessionId) : null
    if (authority?.boundary?.kind === "question" && authority.boundary.conversationId === entry.conversationId) {
      const { conversationId } = entry
      const started = continueCommitted(async (runner) => {
        const tree = await tryOpenConversationTree({ conversationId, sessionId, store: ctx.projectionReader, writer: ctx.eventWriter })
        if (!tree) return false
        try {
          const tail = await tree.getBranchTail()
          if (!owner.admitsWork() || !authorizesConversationBoundary(authority, conversationContinuationBoundary(conversationId, tail))) return false
          // Keep the answer in its exchange. Commit the continued wake after
          // runner admission and before releasing the input held behind it.
          await tree.appendMessage({ kind: "user", origin: "system", content: CONTINUATION_MESSAGES.unexpected_exit })
          return owner.admitsWork() && runner.resumeCommitted()
        } finally { tree.dispose() }
      })
      return async () => await started() ? { ok: true } : { ok: false, reason: "The runner did not continue the answered question" }
    }
    if ((await owner.backgroundNotifications.drainHeld(entry)).landed) await refreshOpenChatDisplay(ctx, sessionId)
    const recovered = activation.status === "opened" ? activation
      : await reconcileAgentInput({ conversationId: entry.conversationId, sessionId, store: ctx.projectionReader, projectionReader: ctx.projectionReader, writer: ctx.eventWriter, exchangeOwner: chatExchangeOwner(ctx, sessionId) })
    // A settled question whose turn never started, as when its runner could
    // not start, reads as an unfinished turn. The Resume is then the
    // settlement's own continuation: it lands the input held behind the
    // question after the result (ARCH-SESSIONS-050). A runner that a stalled
    // stream handed to the person refuses that continuation; its turn
    // started and landed the input, so the person's Resume continues it.
    const recovery = turnEnd?.reason === "crash" && turnEnd.recovery && authority?.handoffId !== undefined
    const started = continueCommitted((runner) => (recovered.completedLeaf && runner.resumeCommitted())
      || runner.resume({ announce: isVisibleTurnEnd(turnEnd), ...(recovery ? { recovery: true } : {}) }))
    return async () => await started() ? { ok: true } : { ok: false, reason: "The runner did not resume the turn" }
  }

  async function accept(operation: Extract<SessionMutation, { kind: "operation.accept" }>["operation"]): Promise<() => Promise<boolean>> {
    if (owner.isClosing() || ctx.isDisposed()) return ready(false)
    if (!ctx.sessionStore.has(sessionId) && (await activateDurableChat(ctx, sessionId)).status === "unavailable") return ready(false)
    const entry = ctx.sessionStore.get(sessionId)
    if (entry?.kind !== "chat") return ready(false)
    const authority = ctx.retainedOperations.find((candidate) => candidate.kind === operation.kind)
    if (!authority) return ready(false)
    const held = await authority.accept({ sessionId, conversationId: entry.conversationId, operation })
    return async () => {
      void owner.ownAcceptedWork(owner.ensureChatRunner()
        .then(async (runner) => {
          if (!runner.acceptRetainedOperation) throw new Error("The runner cannot accept retained work")
          await runner.acceptRetainedOperation(shown(held))
        }))
        .catch((error: unknown) => {
          recordBackgroundFailure(log, "admit retained operation to the runner's writer", {
            sessionId,
            operationKind: held.kind,
            operationKey: held.key,
          }, error)
        })
      return true
    }
  }
  return { resume, accept, continueCommitted }
}
