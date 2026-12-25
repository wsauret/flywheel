import type { SessionRow } from "../../../protocol/runtime/app-service-types.js"

/** The row of the chat that started the session `sessionId`, at any depth, or of the session itself when it is a
 *  chat. Undefined while `row` does not know a session on the way. */
export function chatRowOf(row: (sessionId: string) => SessionRow | undefined, sessionId: string): SessionRow | undefined {
  let current = row(sessionId)
  while (current && current.kind !== "chat") current = current.parentSessionId ? row(current.parentSessionId) : undefined
  return current
}