import { Log } from "../../../../infra/diagnostics/log.js";
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js";
import type { AccessProviderId } from "../../../../infra/providers/llm/access/access-provider.js";
import { planRefusalSubstitution } from "../../llm/history/content-substitution.js";
import type { TurnOutcome } from "./assistant-turn-result.js";

const log = Log.create({ service: "agent-loop" });

/** The consecutive response refusals the loop can continue before it reports the blocker.
 *
 *  @public
 *  `bench/harbor/trial-store-analysis.ts` reads it to tell a refusal
 *  from a trial that ended while a retry was owed. Knip does not trace bench
 *  into the production project, so this export is not dead. */
export const MAX_CONTENT_FILTER_RETRIES = 2;

const FIRST_REFUSAL = "The provider stopped your response before it completed.";
const SECOND_REFUSAL = "The provider stopped another response.";

export interface ContentFilterRecoveryDeps {
  history: () => readonly ConversationMessage[];
  providerSessionKey: string;
  pushMessage: (message: ConversationMessage) => Promise<ConversationMessage>;
}

interface RefusalContext {
  readonly turnCount: number;
  readonly accessProvider: AccessProviderId;
  readonly tools: ReadonlySet<string>;
  readonly handoffRequired: boolean;
  readonly handoffNotice: string | undefined;
}

function refusalGuidance({ handoffNotice, handoffRequired, tools }: RefusalContext): string {
  if (handoffNotice) return `${handoffNotice} Report completed work and any blocker in the corrected handoff.`;
  if (handoffRequired && tools.has("message_session")) {
    return 'Only if stuck, ask your parent for direction with message_session, target "session", to your parent session ID, wait true. Ask your parent to ask the person if needed. Continue when the reply arrives.';
  }
  if (tools.has("ask_user")) {
    return "Only if stuck, call ask_user with the blocker and ask how to proceed. You can suggest changing models.";
  }
  return "If you cannot continue, report what you could not complete.";
}

/** Records a private instruction for interrupted output or a substitution for refused input.
 *  Returns false when the original error must reach the runner. */
export function createContentFilterRecovery({ history, providerSessionKey, pushMessage }: ContentFilterRecoveryDeps) {
  let retries = resumedRetries(history());
  return {
    progress(): void { retries = 0; },
    async recover(outcome: Extract<TurnOutcome, { kind: "stream_error" }>, context: RefusalContext): Promise<boolean> {
      const { turnCount, accessProvider } = context;
      if (!outcome.responseRefusal) {
        if (outcome.error._tag !== "ContentRefused") return false;
        const decision = planRefusalSubstitution(history(), { ...outcome.error, reportBlocker: refusalGuidance(context) }, accessProvider);
        if (!decision) return false;
        await pushMessage(decision);
        return true;
      }
      const { toolName } = outcome.responseRefusal;
      if (retries >= MAX_CONTENT_FILTER_RETRIES) {
        log.info("content refusal recovery exhausted", { retries, turnCount, providerSessionKey });
        return false;
      }
      retries++;
      const first = retries === 1;
      const stopped = first ? FIRST_REFUSAL : SECOND_REFUSAL;
      const draft = toolName === undefined ? "" : ` The unfinished ${toolName} call did not run.`;
      const next = first
        ? "Keep the work already completed and continue with a different permitted approach."
        : "Decide what you can still complete without the declined action.";
      log.info("content refusal recovery continued", { retries, turnCount, providerSessionKey, interruptedTool: toolName !== undefined });
      await pushMessage({
        kind: "user", origin: "system", framing: "turn-context",
        content: `${stopped}${draft} Do not repeat or reconstruct the declined action. ${next} ${refusalGuidance(context)}`,
      });
      return true;
    },
  };
}

/** The durable nudge is the record of a recovery opportunity already spent. */
function resumedRetries(history: readonly ConversationMessage[]): number {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (message?.kind === "assistant" && !message.incomplete) break;
    if (message?.kind === "toolResult" && !message.isError && !message.interrupted && !message.blocked) break;
    if (message?.kind !== "user") continue;
    if (message.origin !== "system" || message.producer?.kind === "session") break;
    if (message.framing !== "turn-context" || typeof message.content !== "string") continue;
    if (message.content.startsWith(SECOND_REFUSAL)) return MAX_CONTENT_FILTER_RETRIES;
    if (message.content.startsWith(FIRST_REFUSAL)) return 1;
  }
  return 0;
}
