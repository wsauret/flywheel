import { watchNoticeRow, type WatchNoticeRow } from "../events/watch-notices.js"

const BRIEF_ENTRY_PREFIX = "workflow-step-task:"

/** The entry id of an agent's brief in its conversation. The opening turn of
 *  a fresh attempt carries it, so a resume can tell whether the tree holds the
 *  brief, and the agent view opens with it. The stored prefix keeps its
 *  spelling from before the agent lexicon. */
export function briefEntryId(attemptId: string): string {
  return `${BRIEF_ENTRY_PREFIX}${attemptId}`
}

/** Whether a user-role message shows as a message. The runtime writes its own
 *  messages to the model under this role with the origin `system`, and they
 *  stay hidden. An agent's brief is the one that shows: the agent view opens
 *  with it. */
export function showsUserMessage(entryId: string, origin: unknown): boolean {
  return origin !== "system" || entryId.startsWith(BRIEF_ENTRY_PREFIX)
}

/** What the transcript shows of a user-role entry with the text `text`, or
 *  undefined when it shows nothing. The transcript and its search index both
 *  decide it here.
 *  - `invocation`: a command, a step, or a skill. It shows as its divider
 *    and the arguments that the person wrote, because the text is the prompt
 *    that the invocation expands to, which only the model reads.
 *  - `watch`: a watch notice shows as a row that the command's summary or
 *    text names (PI-AGENT-159). A held notice commits under its one key as the
 *    entry id, so the id is the key.
 *  - `message`: the message itself. */
export function shownUserMessage<Invocation>(entryId: string, message: { readonly origin?: unknown; readonly invocation?: Invocation }, text: string):
  | { readonly kind: "invocation"; readonly invocation: NonNullable<Invocation> }
  | { readonly kind: "watch"; readonly row: WatchNoticeRow }
  | { readonly kind: "message" }
  | undefined {
  if (message.invocation) return { kind: "invocation", invocation: message.invocation }
  const row = message.origin === "system" ? watchNoticeRow([entryId], text) : undefined
  if (row) return { kind: "watch", row }
  return showsUserMessage(entryId, message.origin) ? { kind: "message" } : undefined
}
