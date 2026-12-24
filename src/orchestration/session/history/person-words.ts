import type { ContentBlock, ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { ConversationEntry } from "../conversation/conversation-entry-types.js"
import { isAskUserAnswer } from "./ask-user-answer.js"
import { currentBranchNewestFirst, type CommittedTree } from "../conversation/conversation-projection.js"
import { MESSAGE_SESSION_TOOL_NAME } from "../conversation/reply-wait-cells.js"

type UserMessage = Extract<ConversationMessage, { kind: "user" }>

const ASK_USER_TOOL_NAME = "ask_user"

function blockText(block: ContentBlock): string | undefined {
  if (block.type !== "text") return undefined
  // A text file the person attached reads as its name, not its body.
  const attachment = /^<attachment name="([^"]*)"/.exec(block.text)
  return attachment ? `[Attached file: ${attachment[1]}]` : block.text
}

/** What the person typed. The text of a command is a whole expanded method
 *  that the person never wrote, so a command reads as its label and arguments. */
function typedText({ content, invocation }: Pick<UserMessage, "content" | "invocation">): string {
  if (invocation) return invocation.args === undefined ? invocation.label : `${invocation.label} ${invocation.args}`
  return typeof content === "string" ? content : content.flatMap((block) => blockText(block) ?? []).join("\n")
}

/** The words of the person that `entries` hold: each message that the person
 *  sent, each `ask_user` answer, and the words that a parent attached to its
 *  launch or to a later message. `entries` come newest first, and the words
 *  come out oldest first, unchanged.
 *
 *  A launch that carries words ends the walk: they are everything that the
 *  person had said, so the parent history that a fork copied before the
 *  launch holds nothing more. */
function wordsOf(entries: Iterable<ConversationEntry>): string | undefined {
  // Results precede their calls in this backward walk, so a result is kept
  // until its call shows whether it answered `ask_user`.
  const results = new Map<string, string>()
  const words: string[] = []
  const say = (text: string | undefined): void => { if (text) words.push(text) }
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.displayOnly) continue
    const { message } = entry
    if (message.kind === "toolResult") {
      results.set(message.toolUseId, message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim())
    } else if (message.kind === "assistant" && typeof message.content !== "string") {
      for (const block of message.content.toReversed()) {
        const result = block.type === "tool_use" && block.name === ASK_USER_TOOL_NAME ? results.get(block.id) : undefined
        if (result !== undefined && isAskUserAnswer(result)) say(result)
      }
    } else if (message.kind === "user") {
      const { producer } = message
      if (producer?.kind === "launch" && producer.personWords !== undefined) {
        say(producer.personWords)
        break
      }
      if (producer?.kind === "human" || message.origin === "human") say(typedText(message).trim())
      // Only a parent relays the chat that started this work. What a person said in another session stays there.
      else if (producer?.kind === "session" && producer.envelope.relation === "parent") say(producer.envelope.personWords)
    }
  }
  return words.length === 0 ? undefined : words.toReversed().join("\n\n")
}

/** Everything the person said that the agent of `tree` holds, for an agent
 *  that it launches (PI-AGENT-187). The walk covers the whole current branch
 *  of the held tree, so a context reset hides nothing. `briefed` is what the
 *  person said in the brief of a workflow agent, which its conversation
 *  holds only as part of the brief's text. */
export function launchPersonWords(tree: CommittedTree, briefed?: string): string | undefined {
  const words = [briefed, wordsOf(currentBranchNewestFirst(tree))].filter((part) => part !== undefined)
  return words.length === 0 ? undefined : words.join("\n\n")
}

/** The words of the person that the sender read since its last exchange with
 *  `recipient`, for a follow-up message. The last exchange is the latest
 *  message between the two in either direction, or the launch of the
 *  recipient when the sender launched it. With no earlier exchange, nothing
 *  is attached: the recipient did not exist for the sender before, so it has
 *  no gap to fill. `currentToolUseId` is the call that sends the message,
 *  which is not an earlier exchange. */
export function personWordsSince(
  tree: CommittedTree,
  recipient: { readonly sessionId: string; readonly launchToolUseId?: string },
  currentToolUseId: string,
): string | undefined {
  const since: ConversationEntry[] = []
  for (const entry of currentBranchNewestFirst(tree)) {
    if (isExchange(entry, recipient, currentToolUseId)) return wordsOf(since)
    since.push(entry)
  }
  return undefined
}

function isExchange(entry: ConversationEntry, recipient: Parameters<typeof personWordsSince>[1], currentToolUseId: string): boolean {
  if (entry.kind !== "message") return false
  const { message } = entry
  if (message.kind === "user") return message.producer?.kind === "session" && message.producer.sessionId === recipient.sessionId
  if (message.kind !== "assistant" || typeof message.content === "string") return false
  return message.content.some((block) => block.type === "tool_use" && block.id !== currentToolUseId
    && (block.id === recipient.launchToolUseId || (block.name === MESSAGE_SESSION_TOOL_NAME && block.input.to === recipient.sessionId)))
}
