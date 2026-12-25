// The tags that Flywheel alone writes in a user turn, and how a copy of one in any other text reads (ARCH-CONTEXT-053).

const REMINDER_TAG = /<(?=\/?system-reminder(?![\w-]))/gi;
const AGENT_TEXT_TAG = /<(?=\/?(?:system-reminder|session_message|person_words)(?![\w-]))/gi;

/** `text` with the `<` of each reminder tag written as `&lt;`. Quoted text has no such tag, so quoting it again changes
 *  nothing. */
export function quoteReminderTags(text: string): string {
  return text.replace(REMINDER_TAG, "&lt;");
}

/** `quoteReminderTags` for the text of another agent and for the words that Flywheel attaches to it, which also
 *  quotes the tags that name a sender and mark the person's words. */
export function quoteAgentText(text: string): string {
  return text.replace(AGENT_TEXT_TAG, "&lt;");
}
