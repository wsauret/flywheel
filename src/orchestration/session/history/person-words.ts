import type { ContentBlock, ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import { runToCompletion } from "../../../infra/process/task-scheduling.js"
import { applyContentSubstitutions } from "../../../infra/providers/llm/content-substitution.js"
import { isAskUserAnswer } from "./ask-user-answer.js"
import { currentBranchNewestFirst, type CommittedTree } from "../conversation/conversation-projection.js"
import { reconstructRawSessionMessages, walkBranchWork } from "../conversation/tree/conversation-tree-context.js"

type UserMessage = Extract<ConversationMessage, { kind: "user" }>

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

/** The field shown to the model. An empty list forwards nothing. */
export const userMessagesSchema = {
  type: "array",
  items: { type: "integer", minimum: 1 },
  description: "Numbers from [user message N] relevant to this task, including constraints that may apply. Use [] when none apply.",
}

/** Preserve the raw selection for range validation against the calling conversation. Generic argument repair
 *  would turn a string such as "1" into a number before the resolver could refuse it. */
export function userMessagesValidationSchema(schema: { [key: string]: unknown }) {
  const { properties } = schema
  return { ...schema, properties: { ...typeof properties === "object" ? properties : {}, user_messages: {} } }
}

interface SelectablePersonMessage {
  readonly text: string
  readonly userOrdinal?: number
  readonly toolUseId?: string
}

/** Only unframed user entries keep their positions across provider framing edits. A tool result whose contract
 *  changed becomes one such entry in the projected history, even when it carries no selectable answer. */
function selectablePersonMessages(history: readonly ConversationMessage[], standingPersonWords?: string | true, loweredToolUseIds?: readonly string[]) {
  const items: SelectablePersonMessage[] = []
  const questions = new Set<string>()
  const lowered = new Set(loweredToolUseIds)
  if (standingPersonWords && !history.some((message) => message.kind === "user" && message.producer?.kind === "launch")) {
    // Audit replay knows the position, but needs no copy of the words.
    items.push({ text: standingPersonWords === true ? "" : standingPersonWords })
  }
  let ordinal = 0
  for (const message of history) {
    if (message.kind === "assistant" && typeof message.content !== "string") {
      for (const block of message.content) {
        if (block.type === "tool_use" && block.name === "ask_user") questions.add(block.id)
      }
    } else if (message.kind === "toolResult") {
      const { toolUseId } = message
      const address = lowered.has(toolUseId) ? { userOrdinal: ordinal++ } : { toolUseId }
      if (!questions.delete(toolUseId)) continue
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim()
      if (isAskUserAnswer(text)) items.push({ text, ...address })
    } else if (message.kind === "user" && message.framing === undefined) {
      const userOrdinal = ordinal++
      const { producer } = message
      if (producer?.kind === "launch") {
        if (producer.personWords) items.push({ userOrdinal, text: producer.personWords })
      } else if (producer?.kind === "session") {
        const { relation, personWords } = producer.envelope
        if (relation === "parent" && personWords) items.push({ userOrdinal, text: personWords })
      } else if (producer?.kind === "human" || message.origin === "human") {
        const text = typedText(message).trim()
        if (text) items.push({ userOrdinal, text })
      }
    }
  }
  return items
}

/** Immutable request lookup. User ordinals start at zero and exclude framing. Tool ids precede wire renaming. */
export interface PersonMessageLabeler {
  readonly numbering?: "standing" | "ordinary"
  forUserMessage(userOrdinal: number): number | undefined
  forToolResult(toolUseId: string): number | undefined
}

/** Number substituted canonical history once, before tool projection or wire renaming. */
export function createPersonMessageLabeler(history: readonly ConversationMessage[], standingPersonWords?: string | true, loweredToolUseIds?: readonly string[]): PersonMessageLabeler {
  const users = new Map<number, number>()
  const answers = new Map<string, number>()
  let numbering: "ordinary" | "standing" = "ordinary"
  for (const [index, item] of selectablePersonMessages(history, standingPersonWords, loweredToolUseIds).entries()) {
    if (item.userOrdinal !== undefined) users.set(item.userOrdinal, index + 1)
    else if (item.toolUseId !== undefined) answers.set(item.toolUseId, index + 1)
    else numbering = "standing"
  }
  return { numbering, forUserMessage: (ordinal) => users.get(ordinal), forToolResult: (id) => answers.get(id) }
}

/** The newest assignment belongs to this child, not a parent whose history it forked. A wordless launch also
 *  ends the search, so a reset cannot revive words from an ancestor. */
export async function launchWords(messages: readonly ConversationMessage[], readTree: () => Promise<CommittedTree>): Promise<string | undefined> {
  const launch = messages.findLast((message) => message.kind === "user" && message.producer?.kind === "launch")
  if (launch?.kind === "user" && launch.producer?.kind === "launch") return launch.producer.personWords
  for (const entry of currentBranchNewestFirst(await readTree())) {
    if (entry.kind !== "message" || entry.message.kind !== "user") continue
    const { producer } = entry.message
    if (producer?.kind === "launch") return producer.personWords
  }
  return undefined
}

type CallAnchor = string | { readonly parentToolUseId: string }

/** A script can dispatch after a reset. Reopen the window at its own call, including additions committed between
 *  a reset's source leaf and the reset itself, just as the provider request did. */
function activeWindowForToolUse(tree: CommittedTree, anchor: CallAnchor) {
  // A background tool can start while its assistant message still streams. Until that call commits, the leaf
  // already ends the request that produced it. A delayed script instead finds its earlier call below the leaf.
  let leafId = tree.leafId
  const toolUseId = typeof anchor === "string" ? anchor : anchor.parentToolUseId
  for (const entry of currentBranchNewestFirst(tree)) {
    if (entry.kind === "compaction" && typeof anchor === "string") break
    if (entry.kind !== "message" || entry.message.kind !== "assistant" || typeof entry.message.content === "string") continue
    if (entry.message.content.some((block) => block.type === "tool_use" && block.id === toolUseId)) {
      leafId = entry.id
      break
    }
  }
  const branch = runToCompletion(walkBranchWork(tree.entriesById, leafId, () => { throw new Error("Incomplete conversation branch") }, true))
  return runToCompletion(reconstructRawSessionMessages(branch))
}

type Resolution = { ok: true; personWords: string | undefined } | { ok: false; error: string }

/** Anchor a direct call by id in the active window, or a nested call by its script's parentToolUseId across resets.
 *  An omitted optional field or [] sends
 *  nothing. Invalid selections refuse the whole dispatch; valid numbers always forward in conversation order. */
export function resolveUserMessages(raw: unknown, tree: CommittedTree | undefined, anchor: CallAnchor, briefed?: string, required = false): Resolution {
  if ((raw === undefined && !required) || (Array.isArray(raw) && raw.length === 0)) return { ok: true, personWords: undefined }
  const window = tree && activeWindowForToolUse(tree, anchor)
  const items = selectablePersonMessages(applyContentSubstitutions(window ?? []), briefed)
  const valid = items.length ? `an array of [user message N] numbers in 1..${items.length}, or []` : "[] because there are no selectable user messages"
  if (!Array.isArray(raw)) return { ok: false, error: `For user_messages, pass ${valid}.` }
  const selected = new Set<number>()
  for (const id of raw) {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > items.length) {
      const problem = typeof id === "number" ? `Invalid number ${id}` : "Expected an integer"
      return { ok: false, error: `${problem} in user_messages. Pass ${valid}.` }
    }
    selected.add(id)
  }
  return { ok: true, personWords: items.filter((_, index) => selected.has(index + 1)).map(({ text }) => text).join("\n\n") }
}
