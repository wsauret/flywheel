import { assignmentFrame } from "../../../../infra/definitions/agent-assets/person-words.js"
import { quoteAgentText } from "../../../../infra/providers/llm/conversation/quoted-tags.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import type { CommittedTree } from "../conversation-projection.js"
import type { ContentBlock } from "../../../../infra/providers/llm/conversation/conversation-message.js"

/** The recorded brief of an unattended agent, which every reset opening restates (PI-AGENT-089): its words, and the
 *  images that came with it, such as images forwarded to a subagent or a workflow (PI-INTERACTION-193). */
export interface StandingBrief {
  readonly text: string
  readonly images: readonly Extract<ContentBlock, { type: "image" }>[]
}

const BRIEF_ENTRY_PREFIX = "workflow-step-task:"

/** The entry id of an agent's brief in its conversation. The opening turn of
 *  a fresh attempt carries it, so a resume can tell whether the tree holds the
 *  brief, and the agent view opens with it. The stored prefix keeps its
 *  spelling from before the agent lexicon. */
export function briefEntryId(attemptId: string): string {
  return `${BRIEF_ENTRY_PREFIX}${attemptId}`
}

export function isBriefEntry(entryId: string): boolean {
  return entryId.startsWith(BRIEF_ENTRY_PREFIX)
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

/** The assignment that `parentSessionId` gave a child at launch, with the
 *  words of the person as the child first read them, so the same tags are
 *  quoted as in the launch itself (`lowerUserMessage`). A forked
 *  child also holds the launch entries of its parent's history, which name
 *  other parents, so the parent identifies the child's own assignment. */
export function launchAssignmentBrief(tree: CommittedTree, parentSessionId: string): StandingBrief | undefined {
  for (const entry of Object.values(tree.entriesById)) {
    const producer = entry.kind === "message" && entry.message.kind === "user" ? entry.message.producer : undefined
    if (producer?.kind !== "launch" || producer.sessionId !== parentSessionId) continue
    const brief = userBrief(entry)
    if (!brief) return undefined
    const assignment = quoteAgentText(brief.text)
    if (producer.personWords === undefined) return { ...brief, text: assignment }
    const { heading, personWords } = assignmentFrame(producer.personWords)
    return { ...brief, text: [heading, assignment, personWords].join("\n\n") }
  }
  return undefined
}
