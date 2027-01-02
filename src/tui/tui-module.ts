import type { Accessor, JSX } from "solid-js"
import type { AttachedRuntimeClient, FrontendOutputBlock, RuntimeClient, RuntimeHealth } from "../protocol/runtime/app-service-types.js"
import type { RuntimeFaultCopy } from "../protocol/client/runtime/copy/runtime-fault-copy.js"
import type { ModuleConfigSectionBooleanControl } from "../protocol/runtime/module-protocol-types.js"
import type { ModuleId } from "../protocol/runtime/module-ids.js"
import type { RuntimeAuthView } from "../protocol/auth/auth-status-protocol-types.js"
import type { ModalContext } from "./components/modal-stack.js"
import type { DomainReader, ModuleRow } from "../protocol/protocol-module.js"
import type { ListModalKeyEvent } from "./components/modal/select/modal-list-keys.js"
import type { ModalScrollController } from "./components/modal/scroll/modal-scroll-controller.js"
import type { ToastInput } from "./context/toast.js"
import type { OpenSettingsDestination } from "./modals/settings/settings-destination.js"
import type { Clipboard } from "./terminal/clipboard.js"
import type { Held } from "../protocol/runtime/reading.js"
import type { SettingsStore } from "./hooks/state/create-settings-store.js"
import type { BackgroundListRow } from "./modals/background-list.js"
import type { BackgroundWorkTarget } from "../protocol/session/background-index-protocol-types.js"

/** The terminal client's module contract. A module contributes its presence
 *  through the slot map (ARCH-PROTOCOL-034): declarative rows come from its protocol
 *  home, and the component slots below are written once for this client.
 *  The slot host in `hooks/overlays/create-module-slots.tsx` renders every registered
 *  module from this shape and names none. */

/** What every slot component receives: the session it renders for and a
 *  reader over the module's own domain views for that session. */
interface TuiSlotProps {
  readonly sessionId: string
  readonly read: DomainReader
}

/** A module may add headings and actions to Agents, never work or cancel targets. */
export interface TuiAgentsHost extends TuiSlotProps {
  readonly sessionTitle: (id: string) => string
  readonly available: Accessor<boolean>
  readonly client: Pick<RuntimeClient, "dispatch">
  readonly modal: Pick<ModalContext, "push" | "stack">
  readonly showToast: (toast: ToastInput) => void
}

export interface TuiStripProps extends TuiSlotProps {
  /** Composer line width: a strip shares the composer's horizontal extent. */
  readonly width: Accessor<number>
  /** Opens a registered surface by id. */
  readonly openSurface: (id: string) => void
}

/** What an inset of the root chat's transcript reads and reaches. It serves the session in front for the shell's lifetime. */
export interface TuiTranscriptInsetHost {
  readonly sessionId: Accessor<string | undefined>
  readonly read: DomainReader
  readonly client: Pick<RuntimeClient, "dispatch">
  readonly showToast: (toast: ToastInput) => void
  /** Lands the transcript on the row of a chat entry. */
  readonly openEntry: (entryId: string) => void
  readonly openTarget: (target: BackgroundWorkTarget) => Promise<void>
}

/** Something temporary that stands between two rows of the transcript and scrolls with them. It is no part of the
 *  conversation: a find, a copy of an answer, and the unread count pass over it. */
export interface TuiTranscriptInset {
  /** Undefined while nothing shows. Else the rule that gives the index, in the loaded blocks, of the block that the
   *  inset stands below: -1 for above the first one, undefined when its place is not loaded. `atTail` says that the
   *  blocks reach the live end. */
  readonly place: Accessor<((blocks: readonly FrontendOutputBlock[], atTail: boolean) => number | undefined) | undefined>
  /** Unmounts while its row is far from the view, so its state lives outside it. */
  readonly View: () => JSX.Element
  /** Removes what shows. False when nothing does. */
  readonly dismiss: () => boolean
}

/** The kernel destinations a surface may send the person to. */
export interface TuiNavigation {
  readonly navigateSession: (sessionId: string) => void
  readonly openSettings: OpenSettingsDestination
  readonly openSurface: (id: string) => void
}

/** What the host lends a surface's own key handler: the reader over the
 *  session it opened for, the runtime client for its mutations, and the kernel
 *  destinations, beside scroll and close. */
export interface TuiSurfaceHost {
  readonly read: DomainReader
  readonly client: Pick<RuntimeClient, "dispatch">
  readonly navigate: TuiNavigation
  /** Reports how a mutation the surface dispatched settled. */
  readonly showToast: (toast: ToastInput) => void
  readonly scroll: ModalScrollController
  readonly close: () => void
}

export interface TuiSurfaceProps extends TuiSlotProps {
  readonly client: Pick<RuntimeClient, "dispatch">
  readonly navigate: TuiNavigation
  readonly showToast: (toast: ToastInput) => void
  readonly scroll: ModalScrollController
  /** The frame width and control copy the surface declared. */
  readonly width: number
  readonly controls: readonly string[]
  readonly onClose: () => void
}

/** A modal the runtime's `open` outcome or a strip opens by id. */
export interface TuiComponentSurface {
  readonly id: string
  readonly title: string
  readonly width: number
  readonly controls: readonly string[]
  /** Lazy so the module's view code loads on first open, as the kernel modals do. */
  readonly load: () => Promise<(props: TuiSurfaceProps) => JSX.Element>
  /** Keys the surface handles itself, tried before the host's scroll and
   *  close keys; true when consumed. */
  readonly onKey?: (event: ListModalKeyEvent, host: TuiSurfaceHost) => boolean
}

/** What a module's shell-lifetime presence reads: the foreground session's
 *  views, the toast sink, the module's admission, and the settings the
 *  Settings modal reads and writes. It runs once under the shell's owner, so
 *  an effect it creates lives as long as the shell. */
export interface TuiPresenceProps {
  readonly read: DomainReader
  readonly showToast: (toast: ToastInput) => void
  /** Whether the module is enabled, or undefined until the runtime publishes the module selection. */
  readonly enabled: Accessor<boolean | undefined>
  readonly settings: Pick<SettingsStore, "configBoolean" | "updateConfigBoolean">
}

export interface TuiControllerHost {
  /** Current module admission, independent of cached domain availability. */
  readonly enabled: Accessor<boolean>
  readonly clipboard: Pick<Clipboard, "copy">
  readonly navigate: TuiNavigation
  readonly modal: Pick<ModalContext, "replace">
  readonly client: Pick<RuntimeClient, "query" | "dispatch">
  /** Restates the surface's connection-scoped subscriptions on each attach. */
  readonly onLane: AttachedRuntimeClient["onLane"]
  readonly foregroundId: Accessor<string | undefined>
  /** The context reading that the header has for the foreground chat, in tokens. 0 while it has none. */
  readonly contextTokens: Accessor<number>
  /** The auth of the chat in front. Draw it with `shownOf`, and take a decision or a write from `currentOf`. */
  readonly auth: Accessor<Held<RuntimeAuthView>>
  readonly read: DomainReader
  readonly projectRoot: Accessor<string>
  readonly showToast: (toast: ToastInput) => void
  /** Whether a page that the runtime opens reaches the person at this terminal. */
  readonly runtimeOpensBrowser: boolean
  /** The version this terminal runs, for copy a person sends on. */
  readonly appVersion: string
}

/** A stateful surface owns its view, keyboard routes, and confirmation
 *  lifecycle. Its opener receives the command argument and, for a child
 *  surface, the operation that keeps the calling modal below it. */
export type TuiSurface = TuiComponentSurface | {
  readonly id: string
  /** The controller acts on the foreground chat, not the transcript in a viewer. */
  readonly foregroundChat?: true
  /** An opener that settles false refused the opening, such as for an
   *  invalid argument, and gives the prompt its command back. */
  readonly loadController: () => Promise<(host: TuiControllerHost) => (argument?: string, push?: ModalContext["push"]) => void | Promise<boolean>>
}

/** Crash presentation runs under the fallback's owner, not the failed shell. */
export interface TuiErrorReportProps {
  readonly error: Error
  readonly client: Pick<RuntimeClient, "dispatch">
  readonly version: string
  readonly sessionId?: string
}

export interface TuiErrorReport {
  readonly status: Accessor<string | undefined>
  readonly failed: Accessor<boolean>
  /** A yes-or-no question the crash screen asks the person, while one is open. */
  readonly question: Accessor<string | undefined>
  readonly answer: (yes: boolean) => void
  /** Whether the answer is being saved, while the question's buttons take no press. */
  readonly busy: Accessor<boolean>
  readonly copyText: () => string
}

/** The one act by which the person ends a fault, which its notice offers as a
 *  button and on the Resume chord: a faulted project has nothing to resume. */
export interface TuiFaultAction {
  readonly label: string
  /** What the act can cost when the person is wrong. */
  readonly risk: string
  /** The act runs, so another press does nothing. */
  readonly busy: () => boolean
  readonly run: () => void
}

export interface TuiFaultNotice extends RuntimeFaultCopy {
  readonly copyReport?: () => void
  readonly action?: TuiFaultAction
}
export interface TuiFaultNoticeHost {
  readonly client: Pick<RuntimeClient, "query">
  readonly clipboard: Pick<Clipboard, "copy">
  readonly showToast: (toast: ToastInput) => void
}

export interface TuiModule {
  readonly agentRows?: (host: TuiAgentsHost) => readonly Extract<BackgroundListRow, { kind: "heading" | "action" }>[]
  /** The override for terminals that accept status reports but hide their alerts. */
  readonly desktopOnly?: ModuleConfigSectionBooleanControl
  readonly errorReport?: (props: TuiErrorReportProps) => TuiErrorReport
  readonly faultNotice?: (notice: TuiFaultNotice, health: RuntimeHealth, host: TuiFaultNoticeHost) => TuiFaultNotice
  readonly createClient?: (host: import("./tui-module-client.js").TuiModuleClientHost) => import("./tui-module-client.js").TuiModuleClient
  readonly id: ModuleId
  /** Runs a person's command once, in the runtime's project directory. */
  readonly runShell?: (client: Pick<RuntimeClient, "dispatch">, sessionId: string, command: string) => Promise<{ ok: true } | { ok: false; error: string }>
  /** Rendered above the composer for the foreground session, in registry order. */
  readonly strip?: (props: TuiStripProps) => JSX.Element
  /** Runs once under the shell's owner. */
  readonly transcriptInset?: (host: TuiTranscriptInsetHost) => TuiTranscriptInset
  /** Read only when the person opens Status. */
  readonly status?: (host: Pick<TuiControllerHost, "client" | "foregroundId">) => Promise<readonly ModuleRow[]>
  readonly surfaces?: readonly TuiSurface[]
  /** Runs once when the shell mounts, for presentation that is not a strip or
   *  a surface: a toast when a view changes. */
  readonly present?: (props: TuiPresenceProps) => void
}
