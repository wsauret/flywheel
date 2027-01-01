import { createContext, useContext, type Accessor, type Component } from "solid-js"

import type { AgentsTab } from "../client/reading/agents-tab.js"
import type { RuntimeConnection } from "../../../src/protocol/client/runtime/connection.js"
import type { ClientActions } from "../client/actions.js"
import type { FileLink } from "./files/linked-file.js"
import type { ReadingPlaces } from "../client/reading/reading-place.js"
import type { SessionView } from "../client/session/session-state.js"
import type { SessionLink } from "../client/session/navigation/session-navigation.js"
import type { ClientViewState } from "../client/session/view-state.js"
import type { ClientSheetId, SheetFocus } from "../../../src/protocol/client/host/host-contract.js"
import type { RuntimeAuthStatusScope } from "../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProviderModelTarget } from "../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import type { ClientHost } from "../host.js"
import type { ScreenStack } from "./screens/screen-stack.js"
import type { AccountSessions } from "../client/session/account/account-sessions.js"
import type { WebSurface } from "./sheets/commands/surfaces.js"
import type { HeaderRows } from "./toolbar/readings/header-rows.js"
import type { SurfaceOpening } from "../../../src/protocol/client/commands/surface-presentation.js"
import type { WebModule } from "../web-module.js"
import type { WebModuleClient } from "../web-module-client.js"

/** A yes-or-no question the client asks before something irreversible. */
export interface ConfirmRequest {
  readonly title: string
  readonly detail?: string
  /** The verb on the confirming button, which names the consequence. */
  readonly confirmLabel: string
  /** Names the consequence of declining. Omitted for the usual Cancel action. */
  readonly cancelLabel?: string
  /** The answer loses something. The confirming button shows it, and the dialog opens on Cancel. */
  readonly destructive?: boolean
  /** Opens the dialog on Cancel for a question that loses nothing. */
  readonly cancelByDefault?: boolean
}

/** Text the client needs before it can act, with an optional second labeled field. */
export interface PromptRequest {
  readonly title: string
  readonly detail?: string
  readonly placeholder?: string
  readonly initialValue?: string
  readonly label?: string
  /** An extra independently edited line. Changes are local until the prompt settles. */
  readonly secondaryField?: {
    readonly label: string
    readonly initialValue: string
    readonly maxLength?: number
    /** Return the accepted text when the edit needs to be shortened. */
    readonly onChange: (value: string) => string | void
    readonly validate?: () => string | undefined
  }
  readonly confirmLabel: string
  /** Returns a message when the value is not acceptable, so the dialog can say
   *  what is wrong instead of refusing silently. */
  readonly validate?: (value: string) => string | undefined
  /** Does what the text is for. The dialog stays open and shows that it works, closes once this resolves, and says why
   *  when it rejects, with the text as typed. Cancel closes the dialog meanwhile and does not take the request back.
   *  Without it the dialog closes with the text. */
  readonly submit?: (value: string) => Promise<void>
}

/** In-page destinations add scoped choices without changing the host contract. */
export type WebSheetFocus = SheetFocus
  | { readonly kind: "pick-profile" }
  | { readonly kind: "setting"; readonly label: string }
  | { readonly kind: "provider-models"; readonly scope: RuntimeAuthStatusScope; readonly profileId: string; readonly target?: ProviderModelTarget }

/** What every component can reach.
 *
 *  One object, provided once at the root, so a component deep in the tree
 *  neither threads twelve props nor imports a global. The state accessor is the
 *  only reactive member; everything else is stable for the life of the mount. */
export interface ClientContextValue {
  /** Aborts pending client actions when this app mount is released. */
  readonly signal: AbortSignal
  /** Save input and detach this client only. A failed save leaves it open. */
  readonly exit: () => void
  readonly leaveProject?: (commit: () => void, cancelled?: AbortSignal) => Promise<void>
  readonly host: ClientHost
  readonly account?: AccountSessions
  readonly connection: RuntimeConnection
  /** Opens another project of the machine and connects to it beside this one, for a live preview, whose sheet closes the
   *  connection. Rejects with the reason. Absent where the page has to visit the project instead. */
  readonly connectPreview?: ((projectId: string) => Promise<RuntimeConnection>) | undefined
  readonly actions: ClientActions
  readonly state: Accessor<ClientViewState>
  /** Holds submission while the runtime or provider cannot accept the draft. */
  readonly submissionHeld?: Accessor<boolean>
  /** Puts a message in front of the person. It disappears on its own. */
  readonly report: (severity: "info" | "warning", message: string, replaceKey?: string) => void
  readonly openSheet: (sheet: ClientSheetId, focus?: WebSheetFocus) => void
  readonly closeSheet: () => void
  /** The tab of the agents list, which the header and the commands choose too. */
  readonly agentsTab: AgentsTab
  /** The header readings, one owner for the chat header and its editor. */
  readonly header: HeaderRows
  /** Lets an account login question whose answer never reached the runtime be asked again. */
  readonly retryLoginQuestion: (questionId: string) => void
  /** The focus the open sheet was asked for, consumed by that sheet. */
  readonly sheetFocus: Accessor<WebSheetFocus | undefined>
  /** An optional signal withdraws a dialog when its owning surface closes. */
  readonly confirm: (request: ConfirmRequest, signal?: AbortSignal) => Promise<boolean>
  readonly prompt: (request: PromptRequest, signal?: AbortSignal) => Promise<string | undefined>
  readonly focusComposer: () => void
  readonly insertText: (text: string) => void
  /** Moves the message `entryId` names from the transcript of `sessionId` into
   *  the composer that shows this session, for editing. */
  readonly recallLocal: (sessionId: string | undefined, entryId: string) => void
  /** Opens a file that a row of a session links over the chat. */
  readonly openFileLink: (link: FileLink) => void
  /** Opens Find in transcripts, searching for `query` when one is given. */
  readonly openFind: (query?: string) => void
  /** Open a client-owned sheet, retaining the Settings origin when present. */
  readonly openLocalSheet: (sheet: Component) => void
  /** Starts a file mention in the composer, which opens the file picker. */
  readonly openMentions: () => void
  /** Opens the device's file chooser; what it picks attaches to the next message. */
  readonly pickFiles: () => void
  /** Opens the client surface a command names, at `target` inside it.
   *  Nothing happens when this client has no surface by that id. */
  readonly openSurface: (surface: string, opening?: SurfaceOpening) => void
  /** This client's place for the surface `id`, or undefined when it has none. */
  readonly surface: (id: string) => WebSurface | undefined
  /** The modules this client renders. */
  readonly modules: readonly WebModule[]
  /** The block the transcript should light and scroll to, once. */
  readonly markedBlock: Accessor<string | undefined>
  readonly markBlock: (blockId: string | undefined) => void
  /** The reader's place in every chat, which the transcript keeps current
   *  and opens each chat at. */
  readonly readingPlaces: ReadingPlaces
  /** The view whose session the component draws, over the shared workspace. */
  readonly session: SessionView
  /** The session whose newest output a tapped question or notification asked
   *  for, over the reader's saved place. Each tap raises the sequence. */
  readonly attention?: Accessor<{ readonly sessionId: string; readonly sequence: number } | undefined>
  /** Reveals the session's pending question over its saved draft. */
  readonly attendQuestion: (sessionId: string) => void
  /** Opens a session that a view links: a subagent beside its parent where the
   *  pane has room for the panel, and any other in the pane. `link` is what the
   *  tap knew, and its session is the one that the way back leads to. */
  readonly openLinked: (sessionId: string, link: SessionLink) => void
  /** The subagent that stands in the panel, which its line marks. */
  readonly openChild: Accessor<string | undefined>
  /** The phone's screen stack. Present only under a host that reaches
   *  runtimes through a relay: there the client is the whole screen and owns
   *  the way between the list and a chat. Absent in the editor. */
  readonly stack?: ScreenStack | undefined
}

export const ClientContext = createContext<ClientContextValue>()

export function useClient(): ClientContextValue {
  const value = useContext(ClientContext)
  if (value === undefined) throw new Error("useClient must be called under the client root")
  return value
}

/** What the modules add to the client that a component is under. */
const Extensions = createContext<readonly WebModuleClient[]>([])
export const ClientExtensionsProvider = Extensions.Provider

export function useClientExtensions(): readonly WebModuleClient[] {
  return useContext(Extensions)
}
