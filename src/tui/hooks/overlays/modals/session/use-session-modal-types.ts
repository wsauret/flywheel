import type { AccountSessionList } from "../../../../../protocol/client/session/session-list-groups.js"
import type { Accessor } from "solid-js"
import type { RuntimeConfigValues } from "../../../../../protocol/settings/runtime-config-protocol-types.js"
import type { FeedProjectChats } from "../../../../../protocol/client/session/account-feed-reader.js"
import type { DrawnSessionList, PickerChatRow, PreviewedSessionList } from "../../../../modals/session-picker/picker-types.js"
import type { ProjectOffers } from "../../../../../protocol/client/projects/add-project.js"
import type { ModalContext } from "../../../../components/modal-stack.js"
import type { ShellServices, ShellSignals } from "../../../state/shell-state.js"
import type { Clipboard } from "../../../../terminal/clipboard.js"
import type { PlacedTarget } from "../../../../terminal/terminal-places.js"
import type { Keymap } from "../../../../terminal/keymap/keymap.js"
import type { SessionListKey } from "../../../../terminal/keymap/session-list-keys.js"
import type { ForgetProjectOutcome } from "../../../../../protocol/runtime/account-attach.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"

/** What the list reads of a project that this terminal is connected to. */
type ListedProjectSignals = Pick<ShellSignals, "listedSessions" | "hiddenSessions" | "sessionCatalogErrors" | "statusView">

/** The drawer lends its list and connections to the inbox until it closes. */
export interface DecisionInboxDeps {
  readonly modal: ModalContext
  readonly client: (project: string) => AttachedRuntimeClient
  readonly list: Accessor<AccountSessionList>
  readonly openChat: (entry: Pick<PickerChatRow, "project" | "chat">) => void
  readonly closed: () => void
}

export interface SessionModalDeps {
  readonly userDataRoot: string
  readonly offers?: ProjectOffers | undefined
  readonly previewSize?: Accessor<RuntimeConfigValues["sessionListPreview"] | undefined>
  /** The terminal's own dialog stack, whichever project is in front. */
  modal: ModalContext
  readonly openDecisionInbox: (deps: DecisionInboxDeps) => void
  /** The terminal's keys that also work while the list has the keys. */
  keys: {
    readonly resolve: Keymap["resolve"]
    /** The arrow that points back to the chat, which goes back one level from an empty search. */
    readonly closingArrow: Accessor<"left" | "right">
    readonly lastChat: () => void
    readonly nextNeedsYou: () => void
  }
  now: Accessor<number>
  chats: {
    /** Every known project with its chats. Only an open list reads it. */
    readonly projects: () => readonly FeedProjectChats[]
    readonly setProjectColor?: ((project: string, slot: number) => Promise<void>) | undefined
    /** Removes a project from the known projects. Absent where there is no account feed. */
    readonly forget: ((project: string) => Promise<ForgetProjectOutcome>) | undefined
  }
  /** The projects that this terminal is connected to, by id, in its own order. */
  connected: Accessor<ReadonlyMap<string, ListedProjectSignals>>
  /** Reaches a project, which can connect first. What it connects for the list
   *  lives from `keep` until `release` and the last answer. */
  connections: {
    readonly client: (project: string) => AttachedRuntimeClient
    /** How the preview reads a project without using it, or nothing when only the feed knows its chats now. */
    readonly look: PreviewedSessionList["previewClient"]
    readonly keep: () => void
    readonly release: () => void
  }
  /** The project in front and its chat. */
  front: Accessor<{ readonly project: string; readonly sessionId: string | undefined }>
  /** The tabs of the terminal, over every project. */
  tabs: Accessor<readonly PlacedTarget[]>
  /** Opens a chat of any project, and lands its transcript on `landOn` when a
   *  row found it by that entry. The three opens close the list once the
   *  session is in front. One that is refused leaves the list as it is. */
  openChat: (project: string, sessionId: string, title: string, landOn?: string) => Promise<void>
  newChat: (project: string) => Promise<void>
  /** Asks whether the Flywheel ended whose chats wait to join the project. */
  joinWaiting: (project: FeedProjectChats) => void
  /** Opens a session of the project in front by an id that no row shows. */
  openById: (sessionId: string) => Promise<void>
  /** Close chat in a connected project, which also removes the tab that shows the chat. */
  closeChat: (project: string, sessionId: string) => Promise<void>
  /** Removes the tab of a deleted chat, if one shows it. */
  removeTab: (project: string, sessionId: string) => void
  /** Shows a toast about a project, which names it unless it is in front. */
  toastAbout: (project: Pick<FeedProjectChats, "id" | "label">) => ShellServices["showToast"]
  showToast: ShellServices["showToast"]
  clipboard: Clipboard
}

export interface SessionModalAction extends SessionListKey {
  onTrigger(): void
}

/** The one Sessions list: its state and what its keys do. The column and the
 *  preview read the parts that they draw. */
export interface SessionModalHook extends DrawnSessionList, PreviewedSessionList {
  readonly inboxOpen: Accessor<boolean>
  sessionModalActions: Accessor<readonly SessionModalAction[]>
  isOpen(): boolean
  openSessionsModal(): void
  /** Opens the list on the page of Add project, as from the Projects view. */
  openAddProject(): void
  /** Pin or unpin a chat on this terminal, without opening the list. */
  togglePin(project: string, sessionId: string): void
  handleSessionFilter(query: string): void
}
