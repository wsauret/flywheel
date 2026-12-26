/** The label of a session until it has a title. The runtime stores it, and every client shows it. */
export const UNTITLED_SESSION_TITLE = "New session"

/** Whether `title` is the label of a session that has no title yet. */
export function isUntitledSession(title: string): boolean {
  return title === UNTITLED_SESSION_TITLE
}
