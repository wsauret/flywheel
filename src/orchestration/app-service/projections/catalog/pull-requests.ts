import { HashMap } from "effect"
import { advanceTogether } from "../../../../infra/substrate/projection/advance-together.js"
import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection, pinHeldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { BackgroundPullRequest } from "../../../../protocol/session/background-index-protocol-types.js"
import { installedChildSessionHistory } from "../../../session/control/module-session-operations.js"
import { parseConversationTreeFact } from "../../../session/conversation/conversation-facts.js"

const TYPES = ["chat.entries.appended"]
const LINK = /(?:^|[\s(<["'`*|~\u2013\u2014]|(?<![\w/])_{1,2})(?:[\w-]+:)?https:\/\/github\.com\/([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([a-z\d_.-]{1,100})\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks|changes))?\/?(?=$|[\s)>\]"'`?#*|~,:;!\u2013\u2014…]|_{1,2}(?!\w)|\.(?!\w))/gi

interface Link {
  readonly row: BackgroundPullRequest
  readonly position: number
  readonly entry: number
  readonly part: number
  readonly ordinal: number
}
export interface ConversationLinks {
  readonly mentions: HashMap.HashMap<string, Link>
  readonly reports: readonly (Link & { readonly acceptedAt: number })[]
  readonly pending: ReadonlyMap<string, readonly Link[]>
}

function linksIn(text: string, position: number, entry: number, part: number, source: BackgroundPullRequest["source"]): Link[] {
  const links: Link[] = []
  for (const match of text.matchAll(LINK)) {
    const [, owner, repo, number] = match
    if (repo === "." || repo === ".." || !Number.isSafeInteger(Number(number))) continue
    const url = `https://github.com/${owner}/${repo}/pull/${number}`
    if (source === "Reported by agent" && text !== url) continue
    links.push({ position, entry, part, ordinal: match.index, row: { label: `${owner}/${repo}#${number}`, url: url.toLowerCase(), source } })
  }
  return links
}

// Stored user and assistant text is inline. Tool output can reference large blobs;
// only its acceptance flags and call id matter here, never the output itself.
function reduce(previous: ConversationLinks, event: StoredFact): ConversationLinks {
  let { mentions, reports, pending } = previous
  const fact = parseProjectionFact(event, parseConversationTreeFact)
  if (fact.type !== "chat.entries.appended") return previous
  for (const [entryIndex, entry] of fact.payload.entries.entries()) {
    if (entry.kind !== "message") continue
    const { message } = entry
    if (message.kind === "toolResult") {
      const calls = pending.get(message.toolUseId)
      if (!calls) continue
      const remaining = new Map(pending)
      remaining.delete(message.toolUseId)
      pending = remaining
      if (!message.isError && !message.blocked && !message.interrupted) {
        reports = reports.concat(calls.map((link) => ({ ...link, acceptedAt: event.position })))
      }
      continue
    }
    if (message.kind !== "assistant" && message.kind !== "user") continue
    if (message.kind === "user" && pending.size) pending = new Map()
    if (message.kind === "user" && message.origin === "system") continue
    const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content
    for (const [partIndex, part] of content.entries()) {
      if (part.type === "text") {
        for (const link of linksIn(part.text, event.position, entryIndex, partIndex, "Mentioned")) {
          mentions = HashMap.set(mentions, link.row.url, link)
        }
      } else if (message.kind === "assistant" && part.type === "tool_use" && part.name === "handoff") {
        const calls = installedChildSessionHistory().reportedPullRequests(part.input).flatMap((url) => linksIn(url, event.position, entryIndex, partIndex, "Reported by agent"))
        if (calls.length) pending = new Map(pending).set(part.id, calls)
      }
    }
  }
  return mentions === previous.mentions && reports === previous.reports && pending === previous.pending
    ? previous : { mentions, reports, pending }
}

const projectionKey = (id: string) => `pull-requests:${id}`

/** Keep the cursor shared across followers until the returned release. */
export function pinConversationLinks(reader: AsyncEventReadSurface, id: string) {
  return pinHeldProjection(reader, projectionKey(id))
}

/** Advance only the named conversation indexes. No transcript or tool input survives the fold. */
export async function readConversationLinks(reader: AsyncEventReadSurface, conversationIds: readonly string[]) {
  const members = conversationIds.map((id, index) => {
    const aggregateId = `conversation:${id}`
    const projection = heldProjection(reader, projectionKey(id), () => createEventProjection<ConversationLinks>(reader, {
      aggregateId, factTypes: TYPES, initialState: () => ({ mentions: HashMap.empty(), reports: [], pending: new Map() }), reduce,
    }))
    return { aggregateId, projection, index }
  })
  // advanceTogether starts at the oldest cursor. On reattach, do not read a
  // busy member's history again just because its peers have been idle.
  const results: PromiseSettledResult<ConversationLinks>[] = []
  for (const group of Map.groupBy(members, ({ projection }) => projection.getReadPosition()).values()) {
    const outcomes = await advanceTogether(reader, group, TYPES).catch((reason: unknown) =>
      group.map(() => ({ status: "rejected" as const, reason })))
    for (const [i, { index }] of group.entries()) {
      // SAFETY: both paths return one outcome per member, in order.
      results[index] = outcomes[i]!
    }
  }
  return results
}
