import { Schema } from "effect"
import { RequestPurposeSchema, type RequestPurpose } from "../../infra/providers/llm/usage/request-purpose.js"
import { defineProtocolModule, defineProtocolQuery } from "../protocol-module.js"
import { PROMPT_SECTION_SWITCHES, type PromptSectionSwitch } from "../settings/prompt-sections.js"

/** The view of what a chat sends (PI-INTERACTION-253): one recorded model request, split into named parts with their
 *  sizes. A part's text is a read of its own, so the first read stays light. */

export const CONTEXT_VIEW_SURFACE = "context-view"
export const CONTEXT_VIEW_COMMAND = "context"
/** The command's one name, which its surface also heads with. */
export const CONTEXT_VIEW_COMMAND_NAME = "Context"
/** The key under which a client's own explanation of the context reading finds the command (`HeaderViews.hostCommand`).
 *  It answers nothing while the module is off. */
const CONTEXT_VIEW_HOST_COMMAND = "contextContents"

const CONTEXT_GROUP_IDS = ["system", "tools", "files", "added", "conversation"] as const
export type ContextGroupId = (typeof CONTEXT_GROUP_IDS)[number]

/** One part of a request. Every byte that the request sent is in exactly one part. */
export interface ContextPart {
  /** Names the part in its request, for `context.text`. */
  readonly id: string
  readonly name: string
  /** The part's share of the request's `total`. The sizes of all parts add up to it exactly. Null for a part that the
   *  record states by name only, whose size nobody knows. */
  readonly tokens: number | null
  /** Why the record keeps none or only some of the part's text. Absent when it keeps the whole text. A part that keeps
   *  none has no text to read. */
  readonly missing?: { readonly extent: "all" | "some"; readonly reason: string }
  /** The section of the built-in instructions that the part is: the switch that turns it off, or why it has none
   *  (PI-CAP-036). Absent for every other part. */
  readonly section?: { readonly switch: PromptSectionSwitch } | { readonly because: string }
}

/** One recorded request, which never changes once it was sent. Only `total` can: a provider can state its own count
 *  after the request started. */
export interface ContextRequest {
  readonly requestId: string
  /** Why Flywheel sent the request by itself. Absent for a request of the conversation. */
  readonly purpose?: RequestPurpose
  readonly model: string
  /** When the request left, in epoch milliseconds. */
  readonly sentAt: number
  /** The tokens of the whole request: the number that the header shows for it. */
  readonly total: number
  /** Whether the parts are the recorded request, byte for byte. False when the rebuilt request does not match its
   *  recorded hash. */
  readonly exact: boolean
  /** The groups that hold a part, in the order of the view. */
  readonly groups: readonly { readonly id: ContextGroupId; readonly parts: readonly ContextPart[] }[]
}

/** A request that Flywheel sent by itself, as the list under its own heading names it. `context.request` with its id
 *  gives its parts. */
interface ContextOwnRequest extends Pick<ContextRequest, "requestId" | "model" | "sentAt"> {
  readonly purpose: RequestPurpose
  readonly tokens: number
}

export interface ContextView {
  /** The header's context reading as of this read, or 0 before the first. A client compares it with the live reading
   *  (`contextMoved`). */
  readonly reading: number
  /** Whether the chat's context was reset after `request`, so the header no longer shows that request's number. */
  readonly resetSince: boolean
  /** The request that was asked for, or without an id the latest one of the conversation. Null before the first. */
  readonly request: ContextRequest | null
  /** The latest request of each kind that Flywheel sent by itself, newest first. Empty when one request was asked for. */
  readonly own: readonly ContextOwnRequest[]
}

/** One page of a part's text, masked as the transcript masks it. */
export interface ContextText {
  readonly text: string
  /** The `offset` of the next page, or null at the end. */
  readonly next: number | null
}

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const ContextPartSchema: Schema.Codec<ContextPart> = Schema.Struct({
  id: Schema.NonEmptyString, name: Schema.String, tokens: Schema.NullOr(NonNegativeInt),
  missing: Schema.optionalKey(Schema.Struct({ extent: Schema.Literals(["all", "some"]), reason: Schema.String })),
  section: Schema.optionalKey(Schema.Union([
    Schema.Struct({ switch: Schema.Literals(PROMPT_SECTION_SWITCHES.map(({ id }) => id)) }),
    Schema.Struct({ because: Schema.String }),
  ])),
})

const ContextRequestSchema: Schema.Codec<ContextRequest> = Schema.Struct({
  requestId: Schema.NonEmptyString, purpose: Schema.optionalKey(RequestPurposeSchema), model: Schema.String, sentAt: Schema.Number,
  total: NonNegativeInt, exact: Schema.Boolean,
  groups: Schema.Array(Schema.Struct({ id: Schema.Literals(CONTEXT_GROUP_IDS), parts: Schema.Array(ContextPartSchema) })),
})

const ContextViewSchema: Schema.Codec<ContextView> = Schema.Struct({
  reading: NonNegativeInt, resetSince: Schema.Boolean, request: Schema.NullOr(ContextRequestSchema),
  own: Schema.Array(Schema.Struct({ requestId: Schema.NonEmptyString, purpose: RequestPurposeSchema, model: Schema.String, sentAt: Schema.Number, tokens: NonNegativeInt })),
})

const ContextTextSchema: Schema.Codec<ContextText> = Schema.Struct({ text: Schema.String, next: Schema.NullOr(NonNegativeInt) })

/** Two reads and no cursor: a client asks only when a person opens or refreshes the view, or opens a part. */
export const contextViewProtocol = defineProtocolModule({
  id: "context-view",
  hostCommands: [{ key: CONTEXT_VIEW_HOST_COMMAND, commandId: CONTEXT_VIEW_COMMAND }],
  domains: [],
  queries: [
    defineProtocolQuery({ query: "context.request", input: { sessionId: Schema.NonEmptyString, requestId: Schema.optionalKey(Schema.NonEmptyString) }, result: ContextViewSchema, deadline: "output", background: true }),
    defineProtocolQuery({ query: "context.text", input: { sessionId: Schema.NonEmptyString, requestId: Schema.NonEmptyString, part: Schema.NonEmptyString, offset: NonNegativeInt }, result: ContextTextSchema, deadline: "output", background: true }),
  ],
})

// ── What every client says about it ──────────────────────────────

export const CONTEXT_GROUP_TITLES = {
  system: "System prompt",
  tools: "Tools",
  files: "Instruction files",
  added: "Added by Flywheel",
  conversation: "Conversation",
} as const satisfies { readonly [id in ContextGroupId]: string }

/** The heading of the requests that Flywheel sent by itself. */
export const CONTEXT_OWN_REQUESTS_TITLE = "Sent by Flywheel"

/** The name of one request that Flywheel sent by itself. */
export const CONTEXT_OWN_REQUEST_NAMES = {
  compaction: "Compaction",
  "session-title": "Title",
  "learning-review": "Learning review",
  "side-call": "Side question",
  "script-call": "Script model call",
  "catch-up-summary": "Catch-up",
} as const satisfies { readonly [purpose in RequestPurpose]: string }

export const CONTEXT_ACTIONS = {
  /** Reads the latest request again. */
  latest: "Show the latest request",
  /** Opens the switch of a built-in section. */
  openSwitch: "Open the switch",
} as const

export const CONTEXT_NOTES = {
  /** In place of the parts, before the chat's first request. */
  nothingSent: "This session has not sent a request yet.",
  estimates: "Sizes are estimates that add up to the total.",
  /** In place of a size that the record does not state. */
  noSize: "size not recorded",
  /** In place of the text of a part that was sent empty. */
  noText: "This part has no text.",
  /** While `ContextView.resetSince` holds. */
  reset: "The context was reset after this request. The next request sends the new context.",
  /** While `ContextRequest.exact` is false. */
  inexact: "This text was rebuilt from the session's history and does not match the record of the request exactly.",
  /** While `contextMoved` holds, beside the control that reads the newer request. */
  moved: "The context changed after this reading.",
} as const

/** Whether the chat's context changed after `view` was read, by the context reading that the header shows now. The
 *  runtime publishes that reading at each request and at each reset, so the check costs no read. */
export function contextMoved(view: Pick<ContextView, "reading">, headerReading: number): boolean {
  return headerReading > 0 && headerReading !== view.reading
}

/** The size of a group: the sum of the sizes that its parts state. */
export function contextGroupTokens(parts: readonly ContextPart[]): number {
  return parts.reduce((sum, part) => sum + (part.tokens ?? 0), 0)
}

/** The share of a group or a part in the request's `total`, such as `6%`. It stands beside the size, which each client
 *  writes in full as it writes the total, so the sizes on screen add up to it. */
export function contextShare(tokens: number, total: number): string {
  const share = total === 0 ? 0 : (tokens / total) * 100
  return `${tokens > 0 && share < 1 ? "<1" : Math.round(share)}%`
}

/** What an open part says above its text: why text is missing, and what turns a built-in section off or why nothing
 *  does. The client puts its control for the switch beside the second line. */
export function contextPartNotes({ missing, section }: ContextPart): readonly string[] {
  return [
    ...missing === undefined ? [] : [missing.reason],
    ...section === undefined ? [] : ["because" in section ? `No switch. ${section.because}` : `Turned off by the switch ${sectionName(section.switch)}.`],
  ]
}

const sectionName = (id: PromptSectionSwitch): string => PROMPT_SECTION_SWITCHES.find((section) => section.id === id)?.name ?? id
