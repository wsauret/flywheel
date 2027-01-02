import { HashMap, Option } from "effect"
import { advanceTogether } from "../../../../infra/substrate/projection/advance-together.js"
import { createEventProjection, parseProjectionFact, type EventProjection } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection, pinHeldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { resolveToolContentReference } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import { CorruptEventRowError, type AsyncEventReadSurface, type AsyncEventStateReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { BackgroundPullRequest } from "../../../../protocol/session/background-index-protocol-types.js"
import { installedChildSessionHistory } from "../../../session/control/module-session-operations.js"
import { parseConversationTreeFact } from "../../../session/conversation/conversation-facts.js"

const TYPES = ["chat.entries.appended"]
const ADDRESS = String.raw`https://github\.com/([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)/(?!\.{1,2}/)([a-z\d_.-]{1,100})/pull/([1-9]\d{0,14})(?!\d)`
const ANYWHERE = new RegExp(ADDRESS, "gi")
const WHOLE = new RegExp(`^${ADDRESS}$`, "gi")
// When the branch already has a pull request, `gh pr create` fails and prints that address on the line after this phrase.
const NOT_EXISTING = String.raw`(?<!already exists:(?:\s|\\+[nr])*)`
/** `gh` prints the address of a new pull request alone on its line. */
const PRINTED = new RegExp(`^${NOT_EXISTING}${ADDRESS}(?=\\r?$)`, "gim")
/** A script can return that output inside a string of a larger value, where the line still ends in an escaped newline.
 *  An address that only stands between quotes is no output of `gh`: it can be any data that the script prints. */
const PRINTED_BY_SCRIPT = new RegExp(String.raw`(?<=^|["'\x60]|\\[nr])${NOT_EXISTING}${ADDRESS}(?=\r?$|\\+[nr])`, "gim")
/** The words can also be items of an argument list, and a line of a command can continue on the next. */
const CREATES = /(?<![\w-])gh[\s\\"',[\]]+pr[\s\\"',[\]]+(?:(?:-R|--repo)[\s="',]+[^\s"',]+[\s\\"',]+)?(?:create|new)(?![\w-])/
/** One completed background call, as its notification states it. Its result is escaped, so it cannot close the element. */
const NOTIFIED = /<tool_use_id>([^<]*)<\/tool_use_id>[^]*?<result>\n([^]*?)\n<\/result>/g

interface Link {
  readonly row: BackgroundPullRequest
  readonly position: number
  readonly entry: number
  readonly part: number
  readonly ordinal: number
}
/** A call whose command names `gh pr create`. */
interface CreatingCall {
  /** A script returns the output of its commands inside a value of its own. */
  readonly script: boolean
  /** The addresses in the command itself. They existed before it ran, so their echo opens nothing. */
  readonly named: readonly string[]
}
/** Where one output of a creating call is, when the store holds its text apart from the fact. */
interface StoredOutput {
  readonly position: number
  readonly entry: number
  readonly part: number
  readonly call: CreatingCall
}
interface LinksFold {
  readonly opened: HashMap.HashMap<string, Link>
  /** Kept after the result, because a background call prints its output in a later notification. */
  readonly creating: HashMap.HashMap<string, CreatingCall>
  readonly storedOutputs: readonly StoredOutput[]
  readonly reports: readonly (Link & { readonly acceptedAt: number })[]
  readonly pending: ReadonlyMap<string, readonly Link[]>
}
export interface ConversationLinks extends Pick<LinksFold, "opened" | "reports"> {
  /** What each long output opened, in store order. */
  readonly openedInStored: readonly (readonly Link[])[]
}

function linksIn(text: string, pattern: RegExp, position: number, entry: number, part: number): Link[] {
  return Array.from(text.matchAll(pattern), (match) => {
    const [address, owner, repo, number] = match
    return { position, entry, part, ordinal: match.index, row: { label: `${owner}/${repo}#${number}`, url: address.toLowerCase() } }
  })
}

function openedIn(text: string, { script, named }: CreatingCall, position: number, entry: number, part: number): Link[] {
  return linksIn(text, script ? PRINTED_BY_SCRIPT : PRINTED, position, entry, part).filter(({ row }) => !named.includes(row.url))
}

function creatingCall(name: string, input: { readonly [key: string]: unknown }): CreatingCall | undefined {
  const script = name === "code"
  // Only a shell call carries a `command`.
  const command = script ? input.input : input.command
  if (typeof command !== "string" || !CREATES.test(command)) return undefined
  return { script, named: Array.from(command.matchAll(ANYWHERE), ([address]) => address.toLowerCase()) }
}

// The fold reads inline text only. A long output is a reference, whose position
// it keeps for `readStoredOutputs`.
function reduce(previous: LinksFold, event: StoredFact): LinksFold {
  let { opened, creating, storedOutputs, reports, pending } = previous
  const fact = parseProjectionFact(event, parseConversationTreeFact)
  if (fact.type !== "chat.entries.appended") return previous
  const { position } = event
  const open = (links: readonly Link[]) => { for (const link of links) opened = HashMap.set(opened, link.row.url, link) }
  for (const [entryIndex, entry] of fact.payload.entries.entries()) {
    if (entry.kind !== "message") continue
    const { message } = entry
    if (message.kind === "toolResult") {
      // A later step of the command can fail after `gh` printed the address, so the status decides nothing.
      const call = Option.getOrUndefined(HashMap.get(creating, message.toolUseId))
      if (call) {
        for (const [partIndex, part] of message.content.entries()) {
          if (part.type === "text") open(openedIn(part.text, call, position, entryIndex, partIndex))
          else if (part.type === "text_reference") storedOutputs = storedOutputs.concat({ position, entry: entryIndex, part: partIndex, call })
        }
      }
      const calls = pending.get(message.toolUseId)
      if (!calls) continue
      const remaining = new Map(pending)
      remaining.delete(message.toolUseId)
      pending = remaining
      if (!message.isError && !message.blocked && !message.interrupted) {
        reports = reports.concat(calls.map((link) => ({ ...link, acceptedAt: position })))
      }
      continue
    }
    if (message.kind !== "assistant" && message.kind !== "user") continue
    if (message.kind === "user" && pending.size) pending = new Map()
    if (message.kind === "user" && (message.origin !== "system" || HashMap.isEmpty(creating))) continue
    const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content
    for (const [partIndex, part] of content.entries()) {
      if (message.kind === "user") {
        if (part.type !== "text") continue
        for (const [, id = "", result = ""] of part.text.matchAll(NOTIFIED)) {
          const call = Option.getOrUndefined(HashMap.get(creating, id))
          if (call) open(openedIn(result, call, position, entryIndex, partIndex))
        }
      } else if (part.type === "tool_use") {
        const call = creatingCall(part.name, part.input)
        if (call) creating = HashMap.set(creating, part.id, call)
        if (part.name !== "handoff") continue
        const calls = installedChildSessionHistory().reportedPullRequests(part.input).flatMap((url) => linksIn(url, WHOLE, position, entryIndex, partIndex))
        if (calls.length) pending = new Map(pending).set(part.id, calls)
      }
    }
  }
  return opened === previous.opened && creating === previous.creating && storedOutputs === previous.storedOutputs && reports === previous.reports && pending === previous.pending
    ? previous : { opened, creating, storedOutputs, reports, pending }
}

const projectionKey = (id: string) => `pull-requests:${id}`

/** Keep the cursor shared across followers until the returned release. */
export function pinConversationLinks(reader: AsyncEventReadSurface, id: string) {
  return pinHeldProjection(reader, projectionKey(id))
}

// Parallel to the fold's `storedOutputs`. It lives as long as the held fold.
const readOutputs = new WeakMap<EventProjection<LinksFold>, ConversationLinks["openedInStored"]>()

/** Reads each long output of a creating call once. The pages of the fold carry no content, because
 *  most output of a conversation is long and opens nothing. */
async function readStoredOutputs(reader: AsyncEventStateReadSurface, aggregateId: string, projection: EventProjection<LinksFold>, fold: LinksFold): Promise<ConversationLinks> {
  const known = readOutputs.get(projection) ?? []
  const outputs = fold.storedOutputs.slice(known.length)
  const { opened, reports } = fold
  if (!outputs.length) return { opened, reports, openedInStored: known }
  const slice = await reader.readSlice({ aggregateId, positions: [...new Set(outputs.map(({ position }) => position))] })
  const facts = new Map(slice.facts.map((fact) => [fact.position, fact]))
  const read = outputs.map(({ position, entry, part, call }) => {
    const event = facts.get(position)
    if (!event || event instanceof CorruptEventRowError) throw event ?? new Error(`The output at position ${position} of ${aggregateId} is gone`)
    const fact = parseProjectionFact(event, parseConversationTreeFact)
    const stored = fact.type === "chat.entries.appended" ? fact.payload.entries[entry] : undefined
    const content = stored?.kind === "message" && stored.message.kind === "toolResult" ? stored.message.content[part] : undefined
    if (content?.type !== "text_reference") throw new Error(`The output at position ${position} of ${aggregateId} changed`)
    const text = resolveToolContentReference(slice.toolContent, event.sessionId, content, { eventType: event.type, eventPosition: position, aggregateId })
    return openedIn(text, call, position, entry, part)
  })
  const openedInStored = [...known, ...read]
  readOutputs.set(projection, openedInStored)
  return { opened, reports, openedInStored }
}

/** Advance only the named conversation indexes. No transcript or tool input survives the fold. */
export async function readConversationLinks(reader: AsyncEventStateReadSurface, conversationIds: readonly string[]) {
  const members = conversationIds.map((id, index) => {
    const aggregateId = `conversation:${id}`
    const projection = heldProjection(reader, projectionKey(id), () => createEventProjection<LinksFold>(reader, {
      aggregateId, factTypes: TYPES, reduce,
      initialState: () => ({ opened: HashMap.empty(), creating: HashMap.empty(), storedOutputs: [], reports: [], pending: new Map() }),
    }))
    return { aggregateId, projection, index }
  })
  // advanceTogether starts at the oldest cursor. On reattach, do not read a
  // busy member's history again just because its peers have been idle.
  const results: PromiseSettledResult<ConversationLinks>[] = []
  for (const group of Map.groupBy(members, ({ projection }) => projection.getReadPosition()).values()) {
    const folds = await advanceTogether(reader, group, TYPES).catch((reason: unknown) =>
      group.map(() => ({ status: "rejected" as const, reason })))
    const outcomes = await Promise.allSettled(group.map(async ({ aggregateId, projection }, i) => {
      // SAFETY: both paths return one outcome per member, in order.
      const fold = folds[i]!
      if (fold.status === "rejected") throw fold.reason
      return readStoredOutputs(reader, aggregateId, projection, fold.value)
    }))
    for (const [i, { index }] of group.entries()) {
      // SAFETY: allSettled returns one outcome per member, in order.
      results[index] = outcomes[i]!
    }
  }
  return results
}
