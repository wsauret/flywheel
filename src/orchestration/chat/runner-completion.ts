import { failureTerminal, type AgentRunTerminal, type AgentToolInput } from "../agent-runtime/types.js"
import { PersistenceWriteRefused } from "../../infra/substrate/store/event-store-types.js"
import type { ConversationMessage } from "../../infra/providers/llm/conversation/conversation-message.js"
import type { ChatTurnEnding as ProtocolChatTurnEnding } from "../../protocol/session/chat-settlement-protocol-types.js"

/** Owns the logical turn's durability barrier independently of runner attempts. */
export function createChatTurnDurability(input: {
  readonly endTurn: () => Promise<void>
  readonly onFailure: (error: unknown) => void
  readonly personCut: () => boolean
  readonly writePersonInterrupt: () => Promise<ConversationMessage>
}) {
  let durable = Promise.resolve()
  let turnSettlement: PromiseWithResolvers<void> | undefined
  let settlement: Pick<PromiseWithResolvers<void>, "resolve" | "reject"> | undefined
  let personInterrupt: Promise<ConversationMessage> | undefined
  const recordPersonInterrupt = (): Promise<ConversationMessage> => {
    personInterrupt ??= input.writePersonInterrupt()
    return personInterrupt
  }
  const settle = (error?: unknown): void => {
    const pending = settlement
    if (!pending) return
    settlement = undefined
    if (error === undefined) pending.resolve()
    else pending.reject(error)
  }
  return {
    begin(): void {
      turnSettlement ??= Promise.withResolvers<void>()
      if (settlement) return
      personInterrupt = undefined
      const pending = Promise.withResolvers<void>()
      durable = pending.promise
      void durable.catch(() => {})
      settlement = pending
    },
    settle,
    get pendingTurnSettlement(): Promise<void> | undefined { return turnSettlement?.promise },
    finish(): void {
      const pending = turnSettlement
      turnSettlement = undefined
      pending?.resolve()
    },
    awaitDurable: () => durable,
    /** The save that a begun turn still owes; undefined once it settled. */
    get saving(): Promise<void> | undefined { return settlement && durable },
    recordPersonInterrupt,
    async end(): Promise<void> {
      const pending = settlement
      const personCut = input.personCut()
      try {
        // Startup, a capacity wait, and shutdown can end a cut turn without
        // parking its loop. The accepted interrupt outlives the loop either way.
        if (personCut) await recordPersonInterrupt()
        await input.endTurn()
        // An interrupt can cut a background wait while its earlier save
        // point drains. That drain cannot acknowledge the later cut.
        if (settlement === pending && (personCut || !input.personCut())) settle()
      } catch (error) {
        input.onFailure(error)
        if (settlement === pending) settle(error)
        throw error
      }
    },
  }
}

/** How a turn of a chat ended, as the `chatSettlement` query states it. An interrupt ends no turn here: the turn
 *  waits to resume. `finish` assigns each agent failure kind but `aborted` to it, so a failure kind that the
 *  protocol does not name fails the build. */
export type ChatTurnEnding = ProtocolChatTurnEnding

/** Owns one-shot input admission and publishes the accepted result only after durable success. The loop seals
 *  the invocation with its final reply when a turn ends and no work it owns still runs, as `claude -p` returns its
 *  final message, so a one-shot Chat needs no handoff call and writes its answer once. An `unattended` invocation
 *  is one whose client no person reads, so the root chat runs with the unattended purpose. */
export function createChatInvocationCompletion(onCompletion: ((content: AgentToolInput) => void) | undefined, unattended = false) {
  let accepted: AgentToolInput | undefined
  let admitting = 0
  let pendingInput = () => false
  return {
    unattended,
    get sealed(): boolean { return accepted !== undefined },
    get hasPendingInput(): boolean { return admitting > 0 || pendingInput() },
    bindInputSource(hasPending: () => boolean): void { pendingInput = hasPending },
    /** Reserves input before its durable write. Release only after delivery or failure. */
    admitInput(): (() => void) | undefined {
      if (accepted) return undefined
      admitting++
      return () => { admitting-- }
    },
    beginAttempt(): void {
      if (accepted) throw new Error("The one-shot Chat invocation has already completed")
    },
    /** Seals the invocation with the final reply. False when input arrived first: the loop takes that input. */
    seal: onCompletion ? (finalReply: string): boolean => {
      if (accepted) throw new Error("The one-shot Chat invocation has already completed")
      if (admitting > 0 || pendingInput()) return false
      accepted = { summary: finalReply }
      return true
    } : undefined,
    /** The ending of a turn that the model answered, or that the provider's content filter ended (`contentRefused`). */
    turnEnded(contentRefused: boolean): ChatTurnEnding {
      return { kind: contentRefused ? "refused" : "completed" }
    },
    /** Ends the run durably, and returns the ending of a run that failed, which ends its turn. */
    async finish(terminal: AgentRunTerminal, endDurably: () => Promise<void>): Promise<ChatTurnEnding | undefined> {
      if (onCompletion) await endDurably()
      else await endDurably().catch((error: unknown) => {
        if (error instanceof PersistenceWriteRefused) throw error
      })
      if (terminal.kind === "completed" && accepted) onCompletion?.(accepted)
      // A run ends with its turn only when it fails; an abort is a stop that a caller asked for.
      const failure = failureTerminal(terminal)
      if (!failure || failure.kind === "aborted") return undefined
      return failure.kind === "api_error" && failure.contentRefused ? { kind: "refused" } : { kind: "failed", failure: failure.kind }
    },
  }
}
