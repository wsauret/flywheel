import type { Accessor } from "solid-js"
import type { SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import type { FeedProjectChats } from "../../../protocol/client/session/account-feed-reader.js"
import type { SessionListGroup } from "../../../protocol/client/session/session-list-groups.js"
import type { AccountFeedChat } from "../../../protocol/rpc/account-feed.js"
import type { FoundChat } from "../../../protocol/transcript/transcript-protocol-types.js"
import type { SessionListKey } from "../../terminal/keymap/session-list-keys.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import type { AddProjectRow } from "../../../protocol/client/projects/add-project.js"
import type { Held } from "../../../protocol/runtime/reading.js"
import type { SessionPreviewAppService } from "./use-session-preview.js"

/** Every row's `id` is its identity: it stays while the row moves, and a chat's names its project too. */
export type PickerRow = PickerHeaderRow | PickerNoteRow | PickerReadingRow | SelectablePickerRow

/** A row that a read can still replace: it answers an earlier search or path than the typed one, or it is an offer that is
 *  read again. It is drawn muted, and its actions wait. */
interface HeldRow {
  readonly waits?: boolean
}

/** The rows that the cursor can land on. */
export type SelectablePickerRow = PickerChatRow | PickerCorruptRow | PickerCommandRow
export type PickerChatRow = PickerSessionRow | PickerFoundRow

interface PickerHeaderRow {
  readonly kind: "header"
  readonly id: string
  readonly label: string
  /** The project named in a message search heading. */
  readonly messageProject?: Pick<FeedProjectChats, "label" | "colorSlot">
  /** The part of a project's path that tells it from another of its name. */
  readonly path?: string
}

/** A folder that the machine offers to add. Enter makes it a project or opens the one that it has. */
export interface PickerOfferRow extends HeldRow {
  readonly kind: "offer"
  readonly id: string
  readonly row: AddProjectRow
  /** Its line starts with "Add project", as among the results of a search for sessions. */
  readonly named?: true
  /** The row waits, and Enter looks up the typed path. */
  readonly checks?: true
  /** It was chosen, and its session is not in front yet. */
  readonly opening?: true
  /** Why it was refused. */
  readonly problem?: string
}

/** One line that the cursor passes over: why a project's chats are missing,
 *  or that they are still read. */
interface PickerNoteRow {
  readonly kind: "note"
  readonly id: string
  readonly text: string
  readonly failed: boolean
  /** Shows every word, on more lines when it needs them. */
  readonly whole?: true
}

/** A read of the list's own that `ReadingView` draws in the place of a row. */
interface ReadRow {
  /** One id through the read, its failure and the next read, so all of them stand in one place. */
  readonly id: "read" | `messages:${string}`
  /** What is read, as `ReadingView` names it. */
  readonly what: string
}

/** A first read that runs. The cursor passes over it. */
interface PickerReadingRow extends ReadRow {
  readonly kind: "reading"
  readonly of: Exclude<Held<unknown>, { readonly kind: "ready" | "failed" }>
}

/** A read that failed. Enter reads again. */
interface PickerRetryRow extends ReadRow {
  readonly kind: "retry"
  readonly retry: () => void
  readonly of: Extract<Held<unknown>, { readonly kind: "failed" }>
}

interface ChatRow extends HeldRow {
  readonly pinned?: boolean
  readonly id: string
  readonly chat: AccountFeedChat
  readonly project: FeedProjectChats
  /** The chat's row in the catalog of a project that this terminal is connected to. */
  readonly catalog?: SessionCatalogRow
  /** The project's name, or its path where another has its name, where no heading says it. */
  readonly projectName?: string
  /** When the chat was last active, in epoch milliseconds. */
  readonly lastActiveAt: number
}

export interface PickerSessionRow extends ChatRow {
  readonly kind: "session"
  readonly group: SessionListGroup
  /** The stop of a chat that stopped for the person unread, which the row
   *  shows under its title (PI-INTERACTION-186). */
  readonly stopped?: Pick<NonNullable<AccountFeedChat["stopped"]>, "ending" | "firstLine">
}

/** A chat that the search found by words in its messages rather than by its
 *  title. It shows under the title matches with the matching words and where
 *  the chat stands, and opening it lands the transcript on the best match. */
export interface PickerFoundRow extends ChatRow {
  readonly kind: "found"
  readonly found: FoundChat
}

/** A session whose metadata facts cannot be projected. Synthesized by the
 *  picker from the catalog's error channel, never from catalog rows, so it
 *  stays out of every other session surface (tabs, strips, snapshots). */
export interface PickerCorruptRow extends HeldRow {
  readonly kind: "corrupt"
  readonly id: string
  readonly project: FeedProjectChats
  readonly sessionId: string
  readonly reason: string
}

/** A row that Enter runs instead of opening a chat. */
export type PickerCommandRow =
  | PickerOfferRow
  | { readonly kind: "new"; readonly id: string; readonly project: FeedProjectChats; readonly path?: string; readonly state?: string; readonly remove?: () => void; readonly color?: () => void }
  | { readonly kind: "more"; readonly id: string; readonly project: FeedProjectChats; readonly count: number }
  | { readonly kind: "waiting"; readonly id: string; readonly project: FeedProjectChats }
  | { readonly kind: "search"; readonly id: string; readonly projects: readonly FeedProjectChats[] }
  | PickerRetryRow
  /** Add project, which the list draws in its own place and never scrolls. */
  | { readonly kind: "add"; readonly id: "add" }

/** What the list says of its rows as a whole, in the line under the search field. */
export interface PickerStatus {
  readonly text: string
  readonly failed?: boolean
}

/** The rows the session picker shows for the current filter. */
export interface SessionPickerResult {
  readonly openInbox?: () => void
  /** The page of Add project, in the place of the sessions. */
  readonly addView?: { readonly backArrow: "left" | "right"; back(): void }
  /** The words under Add project, while the person has at most one project. */
  readonly meaning?: string
  readonly projectView?: { readonly name: string; readonly count: number; readonly colorSlot?: number | undefined; readonly backArrow: "left" | "right"; backToProjects(): void }
  readonly rows: readonly PickerRow[]
  readonly totalMatches: number
  readonly capped: boolean
  readonly effectiveHighlightQuery: string
  /** True while the filter's search of the chats' messages has not answered yet. */
  readonly searchingMessages: boolean
  readonly status?: PickerStatus | undefined
}

/** The parts of a project heading that act on a press. */
export type HeadingMark = "start" | "remove" | "color"

/** What the person edits while they rename a chat. */
export interface SessionRenameState {
  readonly project: FeedProjectChats
  readonly sessionId: string
  readonly title: string
  readonly shortTitle: string
  readonly originalTitle: string
  readonly originalShortTitle: string
  readonly field: "title" | "shortTitle"
}

/** What the column of the Sessions list draws. */
export interface DrawnSessionList {
  sessionModalResult: Accessor<SessionPickerResult>
  modalCursor: Accessor<number>
  modalNavigationRevision: Accessor<number>
  /** The destination of New, including an empty search within one project. */
  newSession: Accessor<{ readonly name: string; start(): void } | undefined>
  sessionModalActions: Accessor<readonly SessionListKey[]>
  /** The identity of the row of the chat in front. */
  frontRow: Accessor<string | undefined>
  /** The identities of the rows whose chat has a tab. */
  tabRows: Accessor<ReadonlySet<string>>
  /** The minute clock for row and preview time labels. */
  pickerNow: Accessor<number>
  /** The identity of the row whose delete waits on a second press. */
  modalConfirmDelete: Accessor<string | undefined>
  /** The identities of the rows whose delete was sent and that wait to leave the list. */
  deletingRows: Accessor<ReadonlySet<string>>
  filterQuery: Accessor<string>
  inputPresentation: Accessor<TextEditorPresentation>
  renameState: Accessor<SessionRenameState | undefined>
  renamePresentation(field: "title" | "shortTitle"): TextEditorPresentation
  selectModalItem(rowIndex: number): void
  /** Runs what Enter does on the row, or what the pressed mark of its heading does. It only highlights the row
   *  while the highlight waits for the person's confirmation. */
  activateRow(rowIndex: number, mark?: HeadingMark): void
  closeSessionsModal(): void
}

/** What the preview of the chat under the cursor needs of the list. */
export interface PreviewedSessionList {
  /** Reaches the messages of a project's chats, or nothing for a project that a read would start. */
  previewClient(project: FeedProjectChats): (() => SessionPreviewAppService) | undefined
  /** Opens the previewed chat, then a view that the person opened from its preview over it. */
  openFromPreview(row: PickerChatRow, open: () => void): void
  /** Hears how to read the previewed messages again while the preview offers Retry, else undefined. The list has the
   *  keys, so its Retry key runs it. */
  onPreviewRetry(retry: (() => void) | undefined): void
  pickerNow: Accessor<number>
}
