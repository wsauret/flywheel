import { answerToCopy } from "../../../../../src/protocol/client/chat/answer-copy.js"
import { isActiveActivity } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { ClientContextValue } from "../../client-context.js"
import { copyText } from "../../transcript/reading/copy.js"

/** Copies the last answer of the open session, or the code block that
 *  `argument` numbers, and reports what the browser did. The clipboard write
 *  starts in the caller's own turn, so the tap that ran the command admits it
 *  also when the answer must first be read. */
export async function copyAnswer(client: Pick<ClientContextValue, "state" | "connection" | "report">, argument?: string): Promise<void> {
  const state = client.state()
  const answer = answerToCopy({
    sessionId: state.sessionId,
    held: { blocks: state.blocks, hasBefore: state.hasBefore, hasAfter: !state.atTail },
    running: isActiveActivity(state.activity),
    client: client.connection,
  }, argument)
  const text = answer instanceof Promise
    ? answer.then((found) => found.kind === "copy" ? found.text : undefined)
    : answer.kind === "copy" ? answer.text : undefined
  const copied = text !== undefined && await copyText(text)
  const found = await answer
  if (found.kind === "refused") client.report("warning", found.notice)
  else if (!copied) client.report("warning", `Could not copy the ${found.subject}. Check clipboard access and try again.`)
  else client.report("info", `${found.subject === "answer" ? "Answer" : "Code block"} copied.${found.hint === undefined ? "" : ` ${found.hint}.`}`)
}
