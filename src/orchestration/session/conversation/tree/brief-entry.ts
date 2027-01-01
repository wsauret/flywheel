import { assignmentFrame } from "../../../../infra/definitions/agent-assets/person-words.js"
import { quoteAgentText } from "../../../../infra/providers/llm/conversation/quoted-tags.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import { currentBranchNewestFirst, type CommittedTree, type ConversationTreeProjectionState } from "../conversation-projection.js"
import type { ContentBlock } from "../../../../infra/providers/llm/conversation/conversation-message.js"

/** The recorded brief of an unattended agent, which every reset opening restates (PI-AGENT-089): its words, and the
 *  images that came with it, such as images forwarded to a subagent or a workflow (PI-INTERACTION-193). */
export interface StandingBrief {
  readonly text: string
  readonly images: readonly Extract<ContentBlock, { type: "image" }>[]
}

function userBrief(entry: ConversationEntry | undefined): StandingBrief | undefined {
  if (entry?.kind !== "message" || entry.message.kind !== "user") return undefined
  const { content } = entry.message
  if (typeof content === "string") return { text: content, images: [] }
  return {
    text: content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"),
    images: content.filter((block) => block.type === "image"),
  }
}

/** The user message that the entry `entryId` holds, or undefined when the
 *  tree has no such entry. */
export function recordedEntryBrief(tree: CommittedTree, entryId: string): StandingBrief | undefined {
  return userBrief(tree.entriesById[entryId])
}

/** The first input after a completed assignment starts the next one. An
 *  interrupt, a reset or a later direction must not move that boundary. */
export function reassignmentEntry(tree: ConversationTreeProjectionState, after: number): string | undefined {
  let id: string | undefined
  for (const entry of currentBranchNewestFirst(tree)) {
    // SAFETY: the projection records the source of every committed branch entry at admission.
    if (tree.entrySourcesById[entry.id]!.position <= after) break
    if (entry.kind !== "message" || entry.message.kind !== "user") continue
    if (entry.message.origin === "human" || entry.message.producer?.kind === "session") id = entry.id
  }
  return id
}

/** The committed input and any words forwarded by its sender, quoted as
 *  an assignment rather than as a new instruction from the runtime. */
export function reassignmentBrief(tree: CommittedTree, entryId: string) {
  const entry = tree.entriesById[entryId]
  if (entry?.kind !== "message" || entry.message.kind !== "user") return undefined
  const producer = entry.message.producer
  const words = producer?.kind === "session" ? producer.envelope.personWords : undefined
  return { brief: assignmentBrief(entry, words), words }
}

function assignmentBrief(entry: ConversationEntry, words: string | undefined): StandingBrief | undefined {
  const brief = userBrief(entry)
  if (!brief) return undefined
  const assignment = quoteAgentText(brief.text)
  if (words === undefined) return { ...brief, text: assignment }
  const { heading, personWords } = assignmentFrame(words)
  return { ...brief, text: [heading, assignment, personWords].join("\n\n") }
}

/** The assignment that `parentSessionId` gave a child at launch, with the
 *  words of the person as the child first read them, so the same tags are
 *  quoted as in the launch itself (`lowerUserMessage`). A forked
 *  child also holds the launch entries of its parent's history, which name
 *  other parents, so the parent identifies the child's own assignment. */
export function launchAssignmentBrief(tree: CommittedTree, parentSessionId: string): StandingBrief | undefined {
  for (const entry of Object.values(tree.entriesById)) {
    const producer = entry.kind === "message" && entry.message.kind === "user" ? entry.message.producer : undefined
    if (producer?.kind !== "launch" || producer.sessionId !== parentSessionId) continue
    return assignmentBrief(entry, producer.personWords)
  }
  return undefined
}
