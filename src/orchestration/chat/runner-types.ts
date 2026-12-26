import type { CapabilityCheck } from "../../infra/definitions/capability-text.js"
import type { PromptSectionPreview } from "../../protocol/settings/prompt-sections.js"
import type { ChatInput, ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import type { Runner } from "../agent-runtime/runner/runner-types.js"
import type { AgentInputAnswers } from "../../protocol/session/question-protocol-types.js"
import type { ModuleRuntimes } from "../../infra/definitions/modules/module-runtime.js"
import type { HeldBackgroundNotification } from "../session/conversation/queued-background-notifications.js"
import type { ControlInterruption, ExitCutInterrupt, RuntimeInterruption } from "../session/conversation/turn-end-record.js"
import type { DeliveryOutcome, LiveRecipientState } from "../session/message-disposition.js"
import type { BackgroundWorkTracking } from "../session/control/background-work/background-work.js"
import type { ChatTurnEnding } from "./runner-completion.js"
import type { PooledRunner } from "../session-store/types.js"

/** What a person's message to a chat came to. `recorded` is a message the
 *  conversation already held under its submission identity: a client sent it
 *  again after its connection lost the answer, and nothing changed (ARCH-SESSIONS-030).
 *  `ended` is a chat, or its one-shot invocation, that takes no more input. */
export type ChatSendResult = "accepted" | "recorded" | "ended"

export interface ChatRunner extends Runner, PooledRunner {
  /** Cuts the running turn and any running tool call and hands the turn to
   *  the person: the one resumable cut. False when nothing runs. */
  interrupt(): boolean
  /** The save point of the current person's cut, even after the chat shows
   *  idle. A pending question keeps its existing durable wait instead. */
  readonly pendingPersonInterrupt?: Promise<void>
  /** The same save point, only until it settles. Meanwhile the store does not
   *  say yet that the person holds the turn, so a reader of the turn's state
   *  asks this first. */
  readonly savingPersonInterrupt?: Promise<void>
  /** Continues the interrupted turn or step from where it stopped, with no
   *  new message; false when nothing is interrupted or the runner ended.
   *  `announce` is false after a planned replacement's unseen cut, so the
   *  continuation shows no Resumed row either. */
  resume(options: { readonly announce: boolean; readonly recovery?: true }): boolean
  /** Fire the combined learning review immediately (the /learn command). */
  learn?(): boolean
  /** Session resources available from attachment until awaited disposal. */
  readonly chatModuleHosts: ModuleRuntimes
  onModuleRuntimesChange?(listener: (modules: ModuleRuntimes) => void): () => void
  /** Resolves after the current model turn has settled and its buffered conversation facts are durable. */
  awaitTurnSettlement(): Promise<void>
  /** Present until the logical turn parks durably or finishes its terminal callbacks. */
  readonly pendingTurnSettlement?: Promise<void>
  /** How the last turn ended, until the chat accepts input or starts another turn. */
  readonly lastTurnEnding?: ChatTurnEnding
  /** Resolves immediately between logical turns, or after the active logical turn reaches its next durable save point. */
  awaitLogicalTurnDurability(): Promise<void>
  /** A person's message: saved, then shown and started or queued behind the
   *  running turn. Resolves `accepted` once it is saved, `recorded` when the
   *  conversation already holds it under its submission, and `ended` when
   *  the chat has ended; rejects with the store's error when it cannot be
   *  saved, which leaves the chat open for the person to send it again. */
  send(input: ChatInputLike): Promise<ChatSendResult>
  /** Takes one accepted message from another session (`LiveSessionControl.deliver`). */
  deliverHeldMessage(input: ChatInput, decide: (state: LiveRecipientState) => DeliveryOutcome): Promise<DeliveryOutcome>
  /** The state a message from another session would meet now. */
  messageState(): Promise<LiveRecipientState>
  deliverCommitted(input: ChatInputLike): boolean
  deliverBackgroundNotification(notification: HeldBackgroundNotification): Promise<boolean>
  /** Runs one message with one-shot request context. False when the runner
   *  refuses it, also while a question waits for the person. */
  requestWithContext(input: ChatInputLike, context: string): boolean
  /** The module runtimes the current runner generation was assembled with;
   *  absent on a runner that has not assembled one. A command handler reads
   *  its module's instance through its typed handle. */
  readonly moduleRuntimes?: ModuleRuntimes
  /** The attached host's registry, available before a child starts. */
  readonly backgroundTasks: BackgroundWorkTracking
  /** Assembles this runner's runtime without a model request and parks it on
   *  its background work, so work that continues under this session (a
   *  child's resume) has the runtime it dispatches through. Resolves with the
   *  assembled module runtimes; answers at once when a turn has assembled. */
  hold(): Promise<ModuleRuntimes>
  /** The agent check (ARCH-CONTEXT-033) of the tool surface that the chat's next request would use, planned as a
   *  send plans it. It starts no turn, appends nothing to history, and changes no state. */
  capabilities(): Promise<CapabilityCheck>
  /** What each switch of the built-in instructions turns on and off in the chat's next prompt (PI-CAP-036). Like
   *  `capabilities`, it starts no turn and changes no state. */
  promptSections(): Promise<readonly PromptSectionPreview[]>
  /** A client shows the session (`true`), also again at a reattach, or the last client released it (`false`). The
   *  session's engines run only while it is shown (ARCH-PROVIDERS-070). */
  setShown(shown: boolean): void
  answerQuestion(toolUseId: string, answers: AgentInputAnswers): void
  cancelQuestion(toolUseId: string): void
  resumeCommitted(): boolean
  /** See `ChatPorts.awaitOwedCapacity`. */
  awaitOwedCapacity(): Promise<boolean>
  /** Whether the runtime's stop would cut a turn now: a turn runs, parked on
   *  background work included, and no one has cut it. A turn that waits on a
   *  question is the person's, so no stop cuts it and its question stays
   *  open. Only the runner can answer: the session's published activity
   *  reads idle once a turn's logical end is reported, and the loop can run
   *  a further request after that, such as the reply nudge that follows a
   *  silent launch of a background command. */
  holdsRunningTurn(): boolean
  /** The runtime's stop: a running turn ends as the runtime's interrupt
   *  `by`, which its continuation or a Resume continues, and an idle runner
   *  shelves its queued input. */
  prepareForShutdown(by: RuntimeInterruption): void
  /** An interrupt by `by` of the turn that an exit cut and that the runtime
   *  still owes: nothing runs to cut, so it records the turn end that names
   *  `by` over the cut and shows it as `interrupt` does. Resolves once the
   *  record is durable, or at once with why it recorded nothing. */
  interruptExitCut(by: ControlInterruption): Promise<ExitCutInterrupt>
  /** A person's Stop of one background task of this chat. False when the
   *  chat holds nothing that it can stop under that call. */
  terminateBackgroundWork(toolUseId: string): boolean
  releaseForegroundBash(toolUseId: string): boolean
  /** A planned replacement's move of every held foreground command, a
   *  child's included, to the background before its cut interrupts the
   *  turn. Resolves once the registry tracks each moved command or it has
   *  ended; a command held later moves at once. */
  transferForegroundForReplacement(): Promise<void>
  /** Adopts the commands a previous build handed to this chat's
   *  conversation, once, without starting a turn. Resolves when the adoption
   *  has settled, and never rejects: what it cannot adopt is left for a later
   *  host. Every turn waits for it before its first model request. */
  adoptHandedOver(): Promise<void>
  /** Continues the scripts that a previous build saved for this chat, with no model request: a chat that runs no turn starts
   *  one that only assembles its tools. Resolves once the scripts have the tools, or once that turn ended without them. A
   *  turn that failed ends each script with its report, because no later start is in sight. A turn that was cut leaves the
   *  scripts to the next one, and so does a question that waits for the person (ARCH-SESSIONS-050). */
  continueSavedWork(): Promise<void>
  /** When a question waits for the person, takes the input held behind it
   *  in the conversation's durable holds into this runner's queue in the
   *  order it arrived, where a recall can take a person's message back.
   *  The attach runs it before the runner takes any input; it opens the
   *  conversation writer, so the runner's question gates decide in their
   *  caller's tick. */
  adoptHeldInput(): Promise<void>
  publishCommittedNotice?(notice: { readonly id: string; readonly message: string; readonly timestamp: number }): void
}
