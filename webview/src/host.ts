import type { Layer } from "effect"
import type { Socket } from "effect/socket"

import type { FrontendMutation } from "../../src/protocol/runtime/app-service-types.js"
import type { RelayClient } from "../../src/protocol/modules/remote/relay-client.js"
import type { MachinePicker, MachinePickerSnapshot } from "../../src/protocol/modules/remote/machine-picker.js"
import type { ClientCommand, ClientSummary } from "../../src/protocol/client/host/host-contract.js"
import type { AccountFeedReader, ConnectAccountFeed } from "../../src/protocol/client/session/account-feed-reader.js"
import type { ProjectOffers } from "../../src/protocol/client/projects/add-project.js"
import type { AccountTarget } from "../../src/protocol/client/projects/account-target.js"
import type { ForgetProjectOutcome } from "../../src/protocol/runtime/account-attach.js"
import type { InputReloadStorage } from "./client/input/input-reload-checkpoint.js"

export type { AccountTarget } from "../../src/protocol/client/projects/account-target.js"

/** The contract between the web client and whatever hosts it.
 *
 *  The client is one bundle. The VS Code extension mounts it in a webview and
 *  the phone app mounts it in a browser, and neither is a special case inside
 *  the client: everything that differs between them arrives through this object
 *  at mount. A host hands over a transport, the things it can do for the
 *  client, and a place to publish a summary; the client hands back a handle the
 *  host drives. Nothing in the client asks which host it is in.
 *
 *  The shapes that cross to a host built from another tree (the summary and
 *  the commands) live in `src/protocol/client/host/host-contract.ts`;
 *  this file holds only what a host hands the client at mount. */

/** Host commands the client may ask for by id.
 *
 *  Ids are the host's own vocabulary: the editor's command ids, which the
 *  runtime also names in session notices. `has` lets the client hide a row for
 *  a command this host does not carry rather than offer a dead control. */
interface HostCommands {
  has(id: string): boolean
  run(id: string, ...args: readonly unknown[]): Promise<void>
}

/** One tap on the way to installing the app, drawn by the client from a small
 *  glyph vocabulary so the host says which taps its platform needs without
 *  the client learning which platform it is on. */
export interface InstallStep {
  /** `menu` is a browser's vertical three-dot menu, `more` Safari's horizontal ⋯. */
  readonly glyph: "share" | "add-home" | "confirm" | "menu" | "more" | "install" | "dock"
  readonly label: string
}

/** How this page becomes an installed app. Present only while it runs in a
 *  browser tab: an installed app has nothing to guide. `browser` names the
 *  browser the steps are written for, so the person can see the guide is
 *  theirs. `place` says where the installed app lives: a phone's Home Screen,
 *  or a computer's own app window. `canPrompt` means the host can open the
 *  platform's install prompt itself. `note` replaces the steps when the
 *  browser cannot install at all. */
export interface InstallGuide {
  readonly browser: string
  readonly place: "home-screen" | "computer"
  readonly steps: readonly InstallStep[]
  readonly canPrompt: boolean
  readonly note?: string
}

/** The relay client's picker snapshot and, while the page runs in a browser
 *  tab, the guide to installing it. */
export interface RemoteHostSnapshot extends MachinePickerSnapshot {
  readonly install?: InstallGuide
}

/** A host that reaches runtimes through a relay. The shared relay client
 *  (`relay-client.ts`) holds the device key and the pairings, watches which
 *  placements are online, and connects the client's socket to whichever one
 *  is selected; the host adds what only its platform has. The client renders
 *  the list and the pairing screen from this and never learns a key. */
export interface RemoteHostCapability extends MachinePicker<RemoteHostSnapshot> {
  /** Sealed project actions on a paired machine, independent of selection. */
  readonly projects?: Pick<RelayClient, "openProject" | "releaseProject" | "refreshRelease"> & Partial<Pick<RelayClient, "refreshTransfers" | "openInOtherLane">>
  /** A machine without a selected project may still offer folders. */
  readonly offersOn?: (runtimeId: string) => ProjectOffers | undefined
  /** Selects the new placement with a new session unless the person left the picker. */
  readonly openAddedProject?: (runtimeId: string, projectId: string, signal: AbortSignal) => Promise<void>
  /** Opens the camera and resolves with the first code it reads, or nothing if
   *  the person dismissed it. Present only where a camera exists. */
  readonly scan?: () => Promise<string | undefined>
  /** Opens the platform's install prompt. Present only while the snapshot's
   *  guide says the host can prompt; resolves with whether the person accepted. */
  readonly promptInstall?: () => Promise<boolean>
}

/** The `PushSubscriptionJSON` a browser hands out, as the runtime records it. */
export interface PushSubscriptionRecord {
  readonly endpoint: string
  readonly expirationTime: number | null
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

/** A host that can receive Web Push while the client is closed. The client
 *  asks on a user gesture, hands the subscription to the runtime, and shows
 *  the permission state; the host owns the service worker and the browser
 *  prompt. */
export interface PushHostCapability {
  state(): NotificationPermission | "unavailable"
  /** The host platform's steps for changing a blocked permission. */
  readonly settingsInstructions?: string
  current(): Promise<(PushSubscriptionRecord & { readonly applicationServerKey?: string; readonly runtimeId?: string }) | undefined>
  /** Prompts if needed and subscribes under the runtime's public key. Nothing
   *  when the person declined. */
  subscribe(applicationServerKey: string, runtimeId?: string): Promise<PushSubscriptionRecord | undefined>
  unsubscribe(): Promise<void>
  readonly onChange?: (listener: () => void) => () => void
}

/** Whether the person is at this client now, as a host that knows better
 *  than the document tells it. `onChange` calls its listener after each
 *  change and returns the unsubscribe. */
export interface HostAttention {
  present(): boolean
  onChange(listener: () => void): () => void
}

/** Admission to one machine, for the lifetime of this project client.
 *  Project identifiers are opaque and belong to this machine alone. */
export interface AccountHostCapability {
  /** A machine host keeps this reader alive across project switches and owns its disposal. */
  readonly reader?: AccountFeedReader
  readonly machineId: string
  readonly machineName: string
  readonly projectId: string
  /** Streams the machine list without opening the listed projects. */
  readonly connect: ConnectAccountFeed
  /** Called on a definitive refusal, not an interrupted connection. */
  onRevoked?(listener: () => void): () => void
  /** Prepares the selected project or rejects without leaving this one.
   *  The client saves input before it commits the prepared navigation. */
  open(projectId: string, target: AccountTarget, leave?: (commit: () => void) => Promise<void>): Promise<void>
  /** Opens another project of the machine and answers a transport to it, while this page stays on its own. Rejects with
   *  the reason. Absent where a page may reach only its own project. A live preview then visits that project. */
  preview?(projectId: string): Promise<Layer.Layer<Socket.Socket>>
  /** Leaves a project that the page visited for a live preview, for the page before it. Present with no `preview`. */
  goBack?(): void
  /** Unlists an idle project without deleting it. Rejects on transport failure. */
  forget(projectId: string): Promise<ForgetProjectOutcome>
  /** The account's folders, available only to a machine-wide list. */
  readonly projectOffers?: ProjectOffers | undefined
  /** Changes the listed project's color without opening it. Rejects on refusal or transport failure. */
  setProjectColor?(project: string, slot: number): Promise<void>
}

/** What this host can do for the client. Every entry is optional, and the
 *  client degrades by absence: a path is a link when the host can open files
 *  and plain text when it cannot. */
export interface HostCapabilities {
  /** The mutations this host exposes; absence admits the complete protocol. */
  readonly canMutate?: (type: FrontendMutation["type"]) => boolean
  /** Writes text to the clipboard owned by this device. */
  readonly writeClipboardText?: (text: string) => Promise<void>
  /** Opens a workspace path in the host's editor. Paths in a transcript are
   *  relative to where the session executes, so the execution directory rides
   *  along for the host to contain the path under (ARCH-DIRECTORIES-007). */
  readonly openFile?: (path: string, executionCwd: string) => Promise<void>
  /** The address of `PAGE_FRAME_DOCUMENT`, from a host whose page refuses
   *  inline script. Absent, the client frames an agent's page itself. */
  readonly pageFrame?: string
  /** Opens a URL outside the client. */
  readonly openExternal?: (url: string) => Promise<void>
  readonly commands?: HostCommands
  readonly account?: AccountHostCapability
  readonly remote?: RemoteHostCapability
  readonly push?: PushHostCapability
  /** Loads the client again from the runtime that serves it. A host whose page
   *  is a document reloads it; the editor mounts its webview again. Absent, the
   *  client reloads the document itself. The client prepares again after a
   *  failure, and when a preparation shows no life after a return to the
   *  foreground: `progress` tells it that something arrived. `signal` ends a
   *  step whose result is no longer wanted. */
  readonly replacement?: {
    prepare(signal: AbortSignal, progress?: () => void): Promise<void>
    commit(signal: AbortSignal): Promise<void>
  }
  /** Finds the runtime or starts it again, when the lane found nothing
   *  listening after it had been connected. The editor asks its extension,
   *  which runs the runtime's own find-or-start. Absent, the client only
   *  reconnects. */
  readonly ensureRuntime?: () => Promise<void>
  /** The page lets the client go when it hides: on `pagehide` the client
   *  disposes itself. A host whose page can wait in the back-forward cache
   *  with its socket open, or whose frame goes away with the page, sets it.
   *  Absent, the client stays mounted through a pagehide. */
  readonly releaseOnPageHide?: true
  /** Whether the person is at the client, from a host whose page cannot
   *  tell: the editor knows window focus and view visibility, and its
   *  webview knows neither. Absent, the client reads the document. */
  readonly attention?: HostAttention
}

export interface ClientHost {
  /** The host names its surface for diagnostic reports. Test hosts may omit it. */
  readonly surface?: "web" | "phone" | "editor"
  /** Stable project/placement identity, never the served bundle identity. */
  readonly inputScope?: string | (() => string)
  readonly inputStorage?: InputReloadStorage
  /** Opens this session rather than the one the tab read last. The session
   *  owner resolves unlisted ids through detail and falls back when the
   *  session is missing. */
  readonly initialSessionId?: string
  /** A one-time destination from an admitted host, never from a plain link. */
  readonly initialAccountTarget?: AccountTarget
  /** The project accepted the pending handoff. Do not repeat it on reload. */
  readonly onAccountTargetHandled?: () => void
  /** Opens the initial session at its newest output, over the reader's saved
   *  place, and shows a question it asks: the page opened on a notification. */
  readonly initialAtNewest?: true
  /** The transport to the runtime, built afresh on every attach. */
  readonly socket: Layer.Layer<Socket.Socket>
  /** Registers what to call each time the runtime reports that it is still
   *  opening the project, for a host whose attach hears those reports. */
  readonly onRuntimeOpening?: (opening: () => void) => void
  /** Registers how the local browser reports a release that only its HTTP probe can identify. */
  readonly onProjectRelease?: (released: () => void) => void
  /** The identity of the client bundle this page loaded, as the page states
   *  it. The client offers it at every attach and the runtime refuses one that
   *  is not its own. Absent only for a page built together with its runtime. */
  readonly clientIdentity?: string
  /** The `HOST_CONTRACT_VERSION` the host was built for, as the page states
   *  it. Absent means the host and the client come from one tree. */
  readonly hostContract?: number
  readonly capabilities: HostCapabilities
  readonly onSummary?: (summary: ClientSummary) => void
  /** Reports the ground of the screen in front, at mount and whenever it
   *  changes: the named theme's `--fw-bg`, or the list's ground while the
   *  phone's session list is in front. Hosts can apply this CSS value outside
   *  the client root, where only the host's own tokens resolve. Undefined
   *  restores the host's own background. */
  readonly onThemeBackground?: (background: string | undefined) => void
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
}

export interface ClientHandle {
  command(command: ClientCommand): void
  /** Saves the person's input, then calls `commit`, which mounts another
   *  project's client. Input that is still being prepared is waited for. When
   *  the input cannot be saved, the client stays, says why, and never calls
   *  `commit`. A newer request takes the place of one that still saves. */
  leaveProject(commit: () => void): Promise<void>
  dispose(): void
}
