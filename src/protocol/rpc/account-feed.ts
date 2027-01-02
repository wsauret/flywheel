import { Schema } from "effect"
import { boundedText } from "../../infra/parsing/bounded-text.js"
import { isProjectColorSlot } from "../../infra/projects/project-color.js"
import { ProjectHolderSchema } from "../runtime/project-holder.js"
import { type AccountLineReader, createAccountLineReader } from "./account-lines.js"
import { ChatTurnEndingSchema } from "../session/chat-settlement-protocol-types.js"

/** Where a known project stands in the account service that answers. `held`
 *  means that another Flywheel process has the project open now, and `error`
 *  says in a person's words why the last open failed. A project that starts
 *  again after such a failure still has it, so a list can keep showing it
 *  while a client tries again and again. */
export const KnownProjectStateSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["asleep", "open", "closing"]) }),
  Schema.Struct({ kind: Schema.Literal("starting"), error: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("held"), by: ProjectHolderSchema }),
  Schema.Struct({ kind: Schema.Literal("failed"), error: Schema.String }),
])
export type KnownProjectState = typeof KnownProjectStateSchema.Type

/** Whether this connection has the project's chats: `reading` until it was
 *  sent every one of them, then `listed`. A project whose store cannot be read
 *  is `unreadable`, and the chats that were listed before stay as they were
 *  last read. A connection that has them all is told `listed` first. */
const FeedChatsSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["reading", "listed"]) }),
  Schema.Struct({ kind: Schema.Literal("unreadable"), reason: Schema.String }),
])
export type FeedChats = typeof FeedChatsSchema.Type

/** The chats in the project's folder that wait to join, as `WaitingChats` in
 *  `src/infra/projects/project-stay.ts` states them. */
export const WaitingChatsSchema = Schema.Struct({ count: Schema.optionalKey(Schema.Number), since: Schema.Number, running: Schema.Boolean, ended: Schema.optionalKey(Schema.Literal(true)) })

const AccountFeedProjectSchema = Schema.Struct({
  id: Schema.String,
  /** The canonical project root, empty for web readers. */
  root: Schema.String,
  label: Schema.String,
  colorSlot: Schema.optionalKey(Schema.Number.check(Schema.makeFilter(isProjectColorSlot))),
  /** When a client last opened the project, in epoch milliseconds. */
  lastUsedAt: Schema.Number,
  state: KnownProjectStateSchema,
  /** Whether a client is attached to the project now, in any window. One that
   *  left does not count, also while the service keeps its chats for its return. */
  attended: Schema.Boolean,
  chats: FeedChatsSchema,
  waiting: Schema.optionalKey(WaitingChatsSchema),
})
export type AccountFeedProject = typeof AccountFeedProjectSchema.Type

/** What a chat used, with the names of its catalog row. `totalsUpdating` says
 *  that these are the last known values and not exact ones. */
const FeedChatUsageSchema = Schema.Struct({
  totalsUpdating: Schema.optionalKey(Schema.Literal(true)),
  totalCost: Schema.Number,
  totalBilledCost: Schema.Number,
  priceUnavailable: Schema.Boolean,
  totalTokens: Schema.Number,
  contextPercent: Schema.Number,
  durationMs: Schema.Number,
})

/** One root chat of a project, as every list shows it. */
export const AccountFeedChatSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  shortTitle: Schema.optionalKey(Schema.String),
  /** The latest turn, else the creation, else the last change, in epoch milliseconds. */
  lastActiveAt: Schema.Number,
  /** Whether the chat's lifecycle state is `active`. */
  active: Schema.Boolean,
  /** Whether the service still owes the chat work, by the rule of `isWorkingStatus`. */
  working: Schema.Boolean,
  /** The control of the chat's own turn, by the rule of `offeredSessionControls`, which `working` alone
   *  does not tell: an interrupted chat whose agents work offers Resume. Absent while the open project
   *  cannot say. It is a hint, and only the destination admits the action. */
  control: Schema.optionalKey(Schema.Literals(["interrupt", "resume"])),
  /** What the chat does or waits on while it works (`workingStep`), without tool command detail. */
  step: Schema.optionalKey(Schema.String),
  /** A live error notice, without its contents. */
  error: Schema.optionalKey(Schema.Literal(true)),
  /** Whether a chat whose agent works holds messages that the person has not read. */
  unread: Schema.Boolean,
  /** The question that the chat waits on. `openedAt` is its identity. */
  question: Schema.optionalKey(Schema.Struct({ openedAt: Schema.Number, line: Schema.optionalKey(Schema.String) })),
  /** Present while the chat stopped for the person and is unread. */
  stopped: Schema.optionalKey(Schema.Struct({
    ending: ChatTurnEndingSchema,
    firstLine: Schema.optionalKey(Schema.String),
    stoppedAt: Schema.Number,
    stopKey: Schema.String,
  })),
  /** The lines that the chat changed. Absent while the service does not know them. */
  diffStats: Schema.optionalKey(Schema.Struct({ added: Schema.Number, modified: Schema.Number, removed: Schema.Number })),
  /** Present for a chat of an open project, whose messages a client can show
   *  without a start. A chat that works states what was known when its row last
   *  changed, because each model call moves these values. */
  usage: Schema.optionalKey(FeedChatUsageSchema),
  /** The key of the newest stop that the service saw happen while it served
   *  the feed. It stays when the chat is read or marked, so a pager pages for
   *  a stop exactly when this value changes to another key. A stop that the
   *  service found when it began to read sets nothing. */
  announcedStop: Schema.optionalKey(Schema.String),
})
export type AccountFeedChat = typeof AccountFeedChatSchema.Type

/** One line of the account feed. Each line states the whole value of its row,
 *  so a later line of a row replaces every earlier one. `ready` says that
 *  this connection has named every known project. */
const AccountFeedLineSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), project: AccountFeedProjectSchema }),
  Schema.Struct({ kind: Schema.Literal("project.removed"), project: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("chat"), project: Schema.String, chat: AccountFeedChatSchema }),
  Schema.Struct({ kind: Schema.Literal("chat.removed"), project: Schema.String, chat: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("ready") }),
])
export type AccountFeedLine = typeof AccountFeedLineSchema.Type

/** A title has no limit where it is typed, and a list shows it whole
 *  (PI-INTERACTION-282). One that is longer than `TITLE_PART_LIMIT` goes ahead
 *  of its chat line in parts, each on a line of this kind, and the chat line
 *  has its end. */
const SentLineSchema = Schema.Union([...AccountFeedLineSchema.members, Schema.Struct({ kind: Schema.Literal("chat.title"), text: Schema.String })])
type SentLine = typeof SentLineSchema.Type

const LINE_KINDS: ReadonlySet<unknown> = new Set(SentLineSchema.members.map((member) => member.fields.kind.literal))

/** The most characters of one text of a row, except a title. The question line
 *  and the first line of a stop have this one already. */
const ROW_TEXT_LIMIT = 300
const TITLE_PART_LIMIT = 4 * 1024
const REASON_LIMIT = 500
/** A row that keeps the limits above stays below this, whatever its texts
 *  hold: the longest is a project whose root takes the 4,096 bytes that a
 *  path can have, each escaped to six. */
export const ACCOUNT_FEED_LINE_MAX_BYTES = 32 * 1024

/** Encodes one feed line, after the parts of a title that is too long for it.
 *  A title crosses whole, and every other text is cut to its limit. */
export function encodeAccountFeedLine(line: AccountFeedLine): string {
  if (line.kind !== "chat") return encodeLine(boundedLine(line))
  const { title, shortTitle, step } = line.chat
  let parts = ""
  let start = 0
  // A cut inside a character is safe: JSON escapes each half, and the reader joins them again.
  for (; title.length - start > TITLE_PART_LIMIT; start += TITLE_PART_LIMIT) parts += encodeLine({ kind: "chat.title", text: title.slice(start, start + TITLE_PART_LIMIT) })
  return parts + encodeLine({ ...line, chat: {
    ...line.chat,
    title: title.slice(start),
    ...(shortTitle === undefined ? {} : { shortTitle: boundedText(shortTitle, ROW_TEXT_LIMIT) }),
    ...(step === undefined ? {} : { step: boundedText(step, ROW_TEXT_LIMIT) }),
  } })
}

function encodeLine(line: SentLine): string {
  return `${JSON.stringify({ flywheel: "account.feed", ...line })}\n`
}

function boundedLine(line: Exclude<AccountFeedLine, { readonly kind: "chat" }>): AccountFeedLine {
  if (line.kind !== "project") return line
  const { project } = line
  const { state, chats } = project
  return { ...line, project: {
    ...project,
    label: boundedText(project.label, ROW_TEXT_LIMIT),
    state: "error" in state && state.error !== undefined ? { ...state, error: boundedText(state.error, REASON_LIMIT) } : state,
    chats: chats.kind === "unreadable" ? { ...chats, reason: boundedText(chats.reason, REASON_LIMIT) } : chats,
  } }
}

/** Reads the answers of a `feed` attach. A title that came in parts is whole in its chat line. */
export function createAccountFeedLineReader(): AccountLineReader<AccountFeedLine> {
  const reader = createAccountLineReader({ stream: "account.feed", name: "Account feed", kinds: LINE_KINDS, schema: SentLineSchema, maxBytes: ACCOUNT_FEED_LINE_MAX_BYTES })
  /** The parts of the title of the next chat line. */
  let titleStart = ""
  function whole(line: SentLine): readonly AccountFeedLine[] {
    if (line.kind === "chat.title") {
      titleStart += line.text
      return []
    }
    if (line.kind !== "chat" || titleStart === "") return [line]
    const title = titleStart + line.chat.title
    titleStart = ""
    return [{ ...line, chat: { ...line.chat, title } }]
  }
  return {
    push(chunk) {
      const read = reader.push(chunk)
      return { ...read, lines: read.lines.flatMap(whole) }
    },
  }
}
