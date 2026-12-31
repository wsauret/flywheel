import { capacityWaitReasonText, type SessionNotice } from "../../../infra/substrate/events/session-notice.js"

/** What a capacity wait says, in one place for every client (PI-MODEL-063):
 *  why the model cannot serve, the provider's own answer when it gave one,
 *  and when the session tries again, such as `gpt-6.3-astra: its usage limit
 *  is spent. This session tries again at 12:07 AM.` The time can be only the
 *  next check, so the text never says that the agent continues then. `own` is
 *  true for the person's own session; a subagent or a workflow agent shows
 *  its name instead. `timeText` writes the time on the reader's own clock. */
export function capacityWaitText({ agentName, continuesAt, model, reason, answer, speed }: NonNullable<SessionNotice["wait"]>, own: boolean, timeText: (ms: number) => string): string {
  const cause = model === undefined || reason === undefined ? "No provider can run the model now." : `${model}: ${capacityWaitReasonText(reason)}.`
  return [cause, ...(answer === undefined ? [] : [answer]), ...(speed === "fast" ? ["Fast limits the providers. Turn Fast off to allow other providers."] : []), `${own ? "This session" : agentName} tries again at ${timeText(continuesAt)}.`].join(" ")
}
