import { Schema } from "effect"

/** lineage: the active branch of the caller's conversation. all: every branch of it. project: the root chats of the
 *  project, which only a root chat may search. */
export type RecallScope = "lineage" | "all" | "project"
export type RecallAction = "search" | "list" | "read"
/** The roles a search may keep: tool is a tool result, summary a compaction or branch summary. */
export type RecallRole = "user" | "assistant" | "tool" | "summary"

export const RECALL_SEARCH_DEFAULT_RESULTS = 10
export const RECALL_SEARCH_MAX_RESULTS = 25
export const RECALL_EXPAND_MAX = 5
export const RECALL_READ_DEFAULT_LIMIT = 2_000
export const RECALL_READ_MAX_LIMIT = 8_000
export const RECALL_RANGE_DEFAULT_COUNT = 10
export const RECALL_RANGE_MAX_COUNT = 20
export const RECALL_LIST_PAGE_SIZE = 10
export const RECALL_ROLES: readonly RecallRole[] = ["user", "assistant", "tool", "summary"]

export type RecallEntryReference = number | string

const NonNegativeInteger = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInteger = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const RecallEntryReferenceSchema = Schema.Union([NonNegativeInteger, Schema.NonEmptyString])
const RecallExpandSchema = Schema.Array(RecallEntryReferenceSchema).check(
  Schema.isMaxLength(RECALL_EXPAND_MAX),
)

export interface RecallHit {
  /** The entry's coordinate in its scope; a project hit's is on its chat's active branch. */
  index: number
  entryId: string
  role: string
  summary?: string
  snippet?: string
  text?: string
  offset?: number
  totalLength?: number
  nextOffset?: number
  files?: readonly string[]
  /** The root chat of a project hit. */
  sessionId?: string
  sessionTitle?: string
  /** ISO time of a project hit's entry. */
  timestamp?: string
}

/** One root chat of a list. */
export interface RecallChat {
  sessionId: string
  title?: string
  createdAt?: string
  /** ISO time of its newest entry, or of its newest metadata change when it has none. */
  lastActivityAt: string
  /** The start of its newest final model message. */
  excerpt?: string
  /** The best match of a list query, with its entry. */
  entryId?: string
  snippet?: string
}

export interface RecallInput {
  scope: RecallScope
  action?: RecallAction
  query?: string
  expand?: readonly RecallEntryReference[]
  offset?: number
  /** Search: the results of a page (`recallSearchPageSize`). Read: the UTF-16 units of each entry. */
  limit?: number
  page?: number
  /** Session id of another root chat of the project. */
  conversation?: string
  /** First entry of a range read. */
  from?: RecallEntryReference
  count?: number
  /** ISO date or date-time bounds of a search or list; a date-only `until` includes its whole day. */
  since?: string
  until?: string
  roles?: readonly RecallRole[]
  match?: "all" | "any"
}

export interface RecallResult {
  hits: readonly RecallHit[]
  totalMatches?: number
  /** A project search counts no total: this says whether another page follows. */
  hasMore?: boolean
  invalidExpand?: readonly RecallEntryReference[]
  /** The coordinate that continues a range read. */
  nextIndex?: number
  /** The other root chat that was read. */
  conversation?: { sessionId: string; title?: string }
  chats?: readonly RecallChat[]
  totalChats?: number
  /** Why the request was refused; nothing was read. */
  refusal?: string
}

/** The results of one search page. A larger `limit` than the maximum gets the maximum. */
export function recallSearchPageSize(limit: number | undefined): number {
  return Math.min(limit ?? RECALL_SEARCH_DEFAULT_RESULTS, RECALL_SEARCH_MAX_RESULTS)
}

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2})))?$/
const DAY_MS = 86_400_000

/** The instant of a recall time bound, or undefined when `value` is not one: a calendar date (`YYYY-MM-DD`, its UTC
 *  midnight) or a date-time with a zone (`YYYY-MM-DDTHH:MM[:SS[.sss]]` then `Z` or `+HH:MM`). A date that the
 *  calendar does not hold, such as 2026-02-30, is not one. */
export function parseRecallTime(value: string): number | undefined {
  const parts = ISO_TIME.exec(value)
  if (!parts) return undefined
  const [, year, month, day, hour = "0", minute = "0", second = "0", zoneHour = "0", zoneMinute = "0"] = parts
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return undefined
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || Number(zoneHour) > 23 || Number(zoneMinute) > 59) return undefined
  return Date.parse(value)
}

/** The first instant after an `until` bound: a date-only bound includes its whole day. */
export function recallUntilExclusive(until: string): number | undefined {
  const time = parseRecallTime(until)
  if (time === undefined) return undefined
  return time + (until.length === "YYYY-MM-DD".length ? DAY_MS : 1)
}

const IsoTime = Schema.NonEmptyString.check(Schema.makeFilter((value) => parseRecallTime(value) !== undefined || "Expected an ISO date (YYYY-MM-DD) or a date-time with a zone"))

export const RecallInputSchema: Schema.Codec<RecallInput> = Schema.Struct({
  scope: Schema.Literals(["lineage", "all", "project"]),
  action: Schema.optionalKey(Schema.Literals(["search", "list", "read"])),
  query: Schema.optionalKey(Schema.String),
  expand: Schema.optionalKey(RecallExpandSchema),
  offset: Schema.optionalKey(NonNegativeInteger),
  limit: Schema.optionalKey(PositiveInteger.check(Schema.isLessThanOrEqualTo(RECALL_READ_MAX_LIMIT))),
  page: Schema.optionalKey(PositiveInteger),
  conversation: Schema.optionalKey(Schema.NonEmptyString),
  from: Schema.optionalKey(RecallEntryReferenceSchema),
  count: Schema.optionalKey(PositiveInteger.check(Schema.isLessThanOrEqualTo(RECALL_RANGE_MAX_COUNT))),
  since: Schema.optionalKey(IsoTime),
  until: Schema.optionalKey(IsoTime),
  roles: Schema.optionalKey(Schema.Array(Schema.Literals(["user", "assistant", "tool", "summary"]))),
  match: Schema.optionalKey(Schema.Literals(["all", "any"])),
})

const RecallHitSchema: Schema.Codec<RecallHit> = Schema.Struct({
  index: NonNegativeInteger,
  entryId: Schema.NonEmptyString,
  role: Schema.NonEmptyString,
  summary: Schema.optionalKey(Schema.String),
  snippet: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  offset: Schema.optionalKey(NonNegativeInteger),
  totalLength: Schema.optionalKey(NonNegativeInteger),
  nextOffset: Schema.optionalKey(NonNegativeInteger),
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  sessionId: Schema.optionalKey(Schema.NonEmptyString),
  sessionTitle: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
})

const RecallChatSchema: Schema.Codec<RecallChat> = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  title: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.String),
  lastActivityAt: Schema.String,
  excerpt: Schema.optionalKey(Schema.String),
  entryId: Schema.optionalKey(Schema.NonEmptyString),
  snippet: Schema.optionalKey(Schema.String),
})

export const RecallResultSchema: Schema.Codec<RecallResult> = Schema.Struct({
  hits: Schema.Array(RecallHitSchema),
  totalMatches: Schema.optionalKey(NonNegativeInteger),
  hasMore: Schema.optionalKey(Schema.Boolean),
  invalidExpand: Schema.optionalKey(Schema.Array(RecallEntryReferenceSchema)),
  nextIndex: Schema.optionalKey(NonNegativeInteger),
  conversation: Schema.optionalKey(Schema.Struct({ sessionId: Schema.NonEmptyString, title: Schema.optionalKey(Schema.String) })),
  chats: Schema.optionalKey(Schema.Array(RecallChatSchema)),
  totalChats: Schema.optionalKey(NonNegativeInteger),
  refusal: Schema.optionalKey(Schema.String),
})

export type RecallPort = (input: RecallInput) => Promise<RecallResult>
