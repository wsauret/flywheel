/**
 * Visible-reply guard for human-facing loops.
 *
 * It prevents a chat from going silent on its person. The loop records who is
 * owed a reply, because the two debts come due at different times (PI-AGENT-217).
 */

/** Who a visible reply is owed to: the `person`, who wrote or resumed, or a background `result`, which only the
 *  report at the end of the work must cover. */
export type ReplyOwed = "person" | "result";

export const SILENT_REPLY_NUDGE =
  "[silent-reply notice] The user has not received a reply. Answer their message before waiting; a brief status is enough if work is still running.";

export const SILENT_RESULT_NUDGE =
  "[silent-reply notice] Your background work ended, and the user has not received a report. Tell them the outcome now.";

const SILENT_PROGRESS_REMINDER =
  "The user hasn't heard from you in a while. Continue working, and only send the user task-relevant progress, results, or a concrete blocker.";

const SILENT_TURNS_BETWEEN_REMINDERS = 5;
const MAX_PROGRESS_REMINDERS_PER_STRETCH = 3;

export interface ReplyNudge {
  /** Input that owes a visible reply entered the conversation. A result never replaces the debt to the person. */
  visibleReplyRequired(owed: ReplyOwed): void;
  /** A committed turn delivered visible text (or an equivalent user-facing
   *  surface such as a successful ask_user): the debt is settled. */
  visibleTextDelivered(): void;
  /** Starts one assistant turn with no delivered text. */
  assistantTurnStarted(): void;
  /** Records committed assistant content and updates the progress cadence. */
  assistantContentCommitted(visibleText: boolean): void;
  /** True when the current assistant turn committed visible text. */
  turnHasVisibleText(): boolean;
  /** Adds a due progress reminder to the turn context that the next request records, and advances the reminder
   *  cadence when it does. */
  consumeRequestContext(requestContext: string | undefined): string | undefined;
  /** The loop is about to park. Returns the due notice once per owed reply: the
   *  caller must inject it and re-drive the loop instead of parking. While
   *  `workIsLive`, the debt of a result is held, because its end wakes the loop. */
  consumeNudge(workIsLive: boolean): string | undefined;
}

export function createReplyNudge(enabled: boolean): ReplyNudge {
  let owed: ReplyOwed | undefined;
  let turnVisibleText = false;
  let silentTurns = 0;
  let progressReminders = 0;
  const resetProgressStretch = (): void => {
    silentTurns = 0;
    progressReminders = 0;
  };
  return {
    visibleReplyRequired(to: ReplyOwed): void {
      if (!enabled) return;
      if (owed !== "person") owed = to;
      resetProgressStretch();
    },
    visibleTextDelivered(): void {
      owed = undefined;
      resetProgressStretch();
    },
    assistantTurnStarted(): void {
      turnVisibleText = false;
    },
    assistantContentCommitted(visibleText: boolean): void {
      turnVisibleText = visibleText;
      if (visibleText) {
        this.visibleTextDelivered();
        return;
      }
      if (enabled) silentTurns += 1;
    },
    turnHasVisibleText(): boolean {
      return turnVisibleText;
    },
    consumeRequestContext(requestContext: string | undefined): string | undefined {
      if (
        silentTurns < SILENT_TURNS_BETWEEN_REMINDERS
        || progressReminders >= MAX_PROGRESS_REMINDERS_PER_STRETCH
      ) return requestContext;
      silentTurns = 0;
      progressReminders += 1;
      return requestContext === undefined
        ? SILENT_PROGRESS_REMINDER
        : `${requestContext}\n\n${SILENT_PROGRESS_REMINDER}`;
    },
    consumeNudge(workIsLive: boolean): string | undefined {
      if (owed === undefined || (owed === "result" && workIsLive)) return undefined;
      const notice = owed === "person" ? SILENT_REPLY_NUDGE : SILENT_RESULT_NUDGE;
      owed = undefined;
      return notice;
    },
  };
}
