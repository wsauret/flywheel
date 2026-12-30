import type { FrontendOutputBlock } from "../../../runtime/app-service-types.js"
import type { PendingQuestionView } from "../../../session/question-protocol-types.js"
import { blockIdentity } from "../../../transcript/block-identity.js"
import type { TranscriptStore } from "../transcript/transcript-store.js"

type Explanation = Extract<FrontendOutputBlock, { kind: "text" }> | undefined

/** Return the first of the consecutive assistant texts that lead up to the
 *  pending ask: a reply and the ask's own context are separate blocks.
 *  Synchronous when resident. Otherwise open the ask and read at most one
 *  older page.
 *  Abort on scroll or exit. Missing text, a failed read or cancellation gives
 *  no target, so the client can keep its ordinary reading place. */
export function questionExplanation(store: TranscriptStore, question: PendingQuestionView, signal: AbortSignal): Explanation | Promise<Explanation> {
  if (signal.aborted) return undefined
  const id = blockIdentity(question)
  const locate = () => store.view.blocks.findLastIndex(block => blockIdentity(block) === id)
  /** Where the texts before the ask start, or the ask itself without any. */
  const start = (ask: number) => {
    let first = ask
    while (store.view.blocks[first - 1]?.kind === "text") first--
    return first
  }
  const explanation = (ask: number) => {
    const block = store.view.blocks[start(ask)]
    return block?.kind === "text" ? block : undefined
  }
  function resident(index: number): Explanation | Promise<Explanation> {
    if (signal.aborted) return undefined
    if (start(index) > 0 || !store.view.hasBefore) return explanation(index)
    return store.loadOlder().then(() => signal.aborted ? undefined : explanation(locate()))
  }
  const index = locate()
  if (index >= 0) return resident(index)
  return store.openAround({ blockId: id, signal }).then(found => found === undefined ? undefined : resident(locate()))
}
