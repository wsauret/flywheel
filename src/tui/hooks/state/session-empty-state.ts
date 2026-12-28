import type { ListedTurns } from "../../../protocol/client/session/session-list-groups.js"
import { isUntitledSession } from "../../../protocol/runtime/untitled-session.js"
import type { SessionRow } from "../../../protocol/runtime/app-service-types.js"
import type { OutputView } from "../../../protocol/transcript/output-protocol-types.js"

/** A replaceable new-chat tab has no user-visible transcript content. */
export function isEmptyNewChat(
  row: Pick<SessionRow, "kind" | "title"> | null | undefined,
  output: Pick<OutputView, "blocks"> | undefined,
): boolean {
  return row?.kind === "chat" && isUntitledSession(row.title) && (output?.blocks.length ?? 0) === 0
}

/** Whether the person started something in one of `rows`. A chat has a turn
 *  time before it has a title, and only the chat in front has loaded output.
 *  Undefined while an untitled chat waits for the first read of `turns`. */
export function hasStartedChat(
  rows: readonly Pick<SessionRow, "id" | "kind" | "title">[],
  outputOf: (sessionId: string) => Pick<OutputView, "blocks"> | undefined,
  turns: ListedTurns,
): boolean | undefined {
  if (rows.some((row) => !isEmptyNewChat(row, outputOf(row.id)))) return true
  if (rows.length === 0) return false
  return turns && rows.some((row) => turns[row.id] !== undefined)
}
