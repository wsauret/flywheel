import { isActiveActivity } from "../../../../protocol/runtime/app-service-types.js"
import type { ChatRunner } from "../../../chat/runner-types.js"
import { entryActivity } from "../../../session-store/activity.js"
import { readChatTurnEnd } from "../../../session/control/chat-session-run-evidence.js"
import { isResumableTurnEnd, isVisibleTurnEnd } from "../../../session/conversation/turn-end-record.js"
import { reconcileAgentInput } from "../../../session/history/agent-input-reconciliation.js"
import { activateDurableChat, chatExchangeOwner, refreshOpenChatDisplay } from "./session-reactivation.js"
import type { SessionRuntimeActorContext } from "./session-runtime-actor-types.js"
import type { ResumeChatOutcome } from "../runtime-supervisor-types.js"
import type { createBackgroundNotificationDelivery } from "../session-background-notifications.js"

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
    /** Whether the actor is open and its session resident: work begun while
     *  open is stale once this is false, as the actor never opens again. */
    readonly admitsWork: () => boolean
    readonly backgroundNotifications: ReturnType<typeof createBackgroundNotificationDelivery>
  },
) {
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
    if (entry?.kind !== "chat") return refused(`${sessionId} is an agent, not a session that Resume continues`)
    if (entry.runner && isActiveActivity(entryActivity(entry))) return refused("A turn is already running")
    // The cut of an interrupt that still saves is what this Resume continues.
    // A save that fails reports itself, and the read below then decides.
    await entry.runner?.savingPersonInterrupt?.catch(() => {})
    // A deferred cut can be what makes the turn resumable.
    await ctx.projectionReader.settleBefore?.([sessionId])
    const turnEnd = (await readChatTurnEnd(ctx.projectionReader, entry.conversationId))?.end
    if (!isResumableTurnEnd(turnEnd)) return refused("Nothing to resume: the last turn finished, or the person ended it")
    if ((await owner.backgroundNotifications.drainHeld(entry)).landed) await refreshOpenChatDisplay(ctx, sessionId)
    const recovered = activation.status === "opened" ? activation
      : await reconcileAgentInput({ conversationId: entry.conversationId, sessionId, store: ctx.projectionReader, projectionReader: ctx.projectionReader, writer: ctx.eventWriter, exchangeOwner: chatExchangeOwner(ctx, sessionId) })
    // A settled question whose turn never started, as when its runner could
    // not start, reads as an unfinished turn. The Resume is then the
    // settlement's own continuation: it lands the input held behind the
    // question after the result (ARCH-SESSIONS-050). A runner that a stalled
    // stream handed to the person refuses that continuation; its turn
    // started and landed the input, so the person's Resume continues it.
    const recovery = turnEnd?.reason === "crash" && turnEnd.recovery === true
    const started = continueCommitted((runner) => (recovered.completedLeaf && runner.resumeCommitted())
      || runner.resume({ announce: isVisibleTurnEnd(turnEnd), ...(recovery ? { recovery: true } : {}) }))
    return async () => await started() ? { ok: true } : { ok: false, reason: "The runner did not resume the turn" }
  }

  return { resume, continueCommitted }
}
