import { generateSessionId } from "../../../infra/substrate/session-id.js"
import type { AttachedRuntimeClient } from "../../runtime/app-service-types.js"
import { acrossLanes } from "../runtime/connection-failures.js"

/** Opens a new chat under an id this client chooses, and answers the chat's
 *  id once the runtime has opened it. Rejects with the runtime's own words
 *  when it refuses.
 *
 *  An open whose lane ends before the runtime answers may have opened the
 *  chat or not, and the client cannot tell which. The open names its chat,
 *  so it goes out again once a newer lane opens, and the runtime answers
 *  that copy with the chat the first one opened: a lost answer never leaves
 *  a second chat (ARCH-SESSIONS-030). So a lost connection never fails the open; it
 *  waits for the connection, as a waiting message does. */
export async function openChat(client: Pick<AttachedRuntimeClient, "dispatch" | "onLane">): Promise<string> {
  const sessionId = generateSessionId()
  const result = await acrossLanes(client, () => client.dispatch({ type: "chat.open", sessionId }))
  if (!result.ok) throw new Error(result.error)
  if (!result.sessionId) throw new Error("Flywheel did not return the new session ID")
  return result.sessionId
}
