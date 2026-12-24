import { Marked } from "marked"
import type { FrontendOutputBlock, RuntimeClient } from "../../runtime/app-service-types.js"
import { blockIdentity } from "../../transcript/block-identity.js"
import type { OutputRangeAnchor } from "../../transcript/transcript-protocol-types.js"

/** What the copy command does. `subject` names the text without an article.
 *  `hint` follows the notice of a copy that succeeded, and says how to copy
 *  one code block of the answer (PI-INTERACTION-250). */
export type AnswerCopy =
  | { readonly kind: "copy"; readonly text: string; readonly subject: "answer" | "code block"; readonly hint?: string }
  | { readonly kind: "refused"; readonly notice: string }

/** The transcript in front, and the runtime that serves what the client does not hold of it. */
export interface AnswerSource {
  readonly sessionId: string | undefined
  /** The window of blocks that the client holds. */
  readonly held: { readonly blocks: readonly FrontendOutputBlock[]; readonly hasBefore: boolean; readonly hasAfter: boolean } | undefined
  /** Whether the agent works now (`isActiveActivity`). */
  readonly running: boolean
  readonly client: Pick<RuntimeClient, "query">
}

// An instance of its own: a renderer in the same process changes the options of the shared one.
const markdown = new Marked()

const PAGE = { maxBlocks: 120, maxBytes: 512 * 1024, includeThinkingContent: false } as const
const NO_ANSWER: AnswerCopy = { kind: "refused", notice: "There is no answer to copy yet" }
const UNREADABLE: AnswerCopy = { kind: "refused", notice: "Could not read the last answer. Try again" }

/** The text that the copy command copies: the source of the last answer, or
 *  the code block that `argument` numbers, counted from the answer's top. It
 *  answers at once when the client holds the answer, because a browser can
 *  refuse a clipboard write that waits. Otherwise it reads the transcript
 *  from its end back to the answer. The promise never rejects: a failed read
 *  is a refusal with its notice. */
export function answerToCopy({ sessionId, held, running, client }: AnswerSource, argument?: string): AnswerCopy | Promise<AnswerCopy> {
  if (sessionId === undefined) return NO_ANSWER
  if (held !== undefined && held.blocks.length > 0 && !held.hasAfter) {
    const answer = answerSearch(running)(held.blocks)
    if (answer !== undefined) return copyFrom(answer, argument)
    if (!held.hasBefore) return NO_ANSWER
  }
  return readAnswer(client, sessionId, running).then((answer) => answer === undefined ? NO_ANSWER : copyFrom(answer, argument), () => UNREADABLE)
}

function copyFrom(answer: string, argument: string | undefined): AnswerCopy {
  const code: string[] = []
  markdown.walkTokens(markdown.lexer(answer), (token) => { if (token.type === "code") code.push(token.text) })
  const wanted = argument?.trim()
  if (!wanted) {
    const hint = code.length === 0 ? undefined : code.length === 1 ? "Use /copy 1 for its code block" : `Use /copy 1 to /copy ${code.length} for one code block`
    return { kind: "copy", text: answer, subject: "answer", ...(hint === undefined ? {} : { hint }) }
  }
  const text = /^\d+$/.test(wanted) ? code[Number(wanted) - 1] : undefined
  if (text !== undefined) return { kind: "copy", text, subject: "code block" }
  return {
    kind: "refused",
    notice: code.length === 0 ? "The last answer has no code block"
      : code.length === 1 ? "The last answer has only code block 1"
      : `The last answer has code blocks 1 to ${code.length}`,
  }
}

/** Looks for the last answer from the end of a transcript backwards, one page
 *  of blocks per call. A stopped agent's last text is its answer, also when a
 *  call follows it. While the agent works, its text can be a progress message
 *  or unfinished, so the answer is the last text that no work of the agent
 *  follows. */
function answerSearch(running: boolean): (blocks: readonly FrontendOutputBlock[]) => string | undefined {
  let settled = !running
  return (blocks) => {
    for (const block of blocks.toReversed()) {
      if (block.kind === "text" && settled) return block.content
      if (block.kind === "thinking" || (block.kind === "userMessage" && block.pending)) continue
      settled = !running || !isAgentWork(block)
    }
    return undefined
  }
}

function isAgentWork(block: FrontendOutputBlock): boolean {
  return block.kind === "text" || block.kind === "agentGroup" || block.kind === "question" || (block.kind === "tool" && block.personShell === undefined)
}

async function readAnswer(client: AnswerSource["client"], sessionId: string, running: boolean): Promise<string | undefined> {
  const search = answerSearch(running)
  let before: string | undefined
  for (;;) {
    const anchor: OutputRangeAnchor = before === undefined ? { kind: "tail" } : { kind: "beforeBlock", blockId: before }
    const page = await client.query({ type: "outputRange", sessionId, request: { anchor, ...PAGE } })
    if (page.kind === "unavailable") throw new Error(page.unavailable.message)
    const answer = search(page.blocks)
    if (answer !== undefined) return answer
    const first = page.blocks[0]
    // A live block can take its stored identity between two reads.
    if (first === undefined && before !== undefined) throw new Error("The transcript changed during the read")
    if (first === undefined || !page.window.hasBefore) return undefined
    before = blockIdentity(first)
  }
}
