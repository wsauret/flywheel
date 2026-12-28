import { createEffect, createMemo, type Accessor } from "solid-js"
import { useOverlay } from "@tui/components/modal/modal"
import { useKeymap } from "@tui/context/keymap"
import { Log } from "../../infra/diagnostics/log.js"
import type { AttachedRuntimeClient } from "../../protocol/runtime/app-service-types.js"
import { createOpenSessionKeeper } from "../../protocol/client/session/open-session-keeper.js"
import { discardIfTransientForeground } from "../hooks/foreground/background-foreground.js"
import type { ProjectPlace, TerminalFrontMoves } from "../terminal/terminal-places.js"
import type { TabCloser } from "../hooks/create-tab-closer.js"
import { createSessionCreator, type SessionCreationSettlement } from "../hooks/sessions/create-session-creator.js"
import { createTabState, type TabInfo, type TerminalTab } from "../hooks/create-tabs.js"
import { createSessionActivator } from "../hooks/foreground/session-activation.js"
import { useShellState } from "../hooks/state/shell-state.js"
import { createFocusedSessionReadiness, useOpenSessionRunners } from "../hooks/use-open-session-runners.js"
import type { ShellComposerCore } from "./shell-composer-core.js"

const keeperLog = Log.create({ service: "session-keeper" })

interface ShellPlacesDeps {
  readonly appService: AttachedRuntimeClient
  readonly project: string
  /** This project's part of the terminal's tabs and front. */
  readonly place: ProjectPlace
  /** The tabs of every project, and the moves between them. */
  readonly tabs: Accessor<readonly TerminalTab[]>
  readonly navigation: Pick<TabCloser, "closeChat" | "removeTab" | "dropTab"> & { readonly front: TerminalFrontMoves }
  readonly composer: Pick<ShellComposerCore, "draftCache" | "composerReturns" | "handle">
  readonly firstFrame: Accessor<boolean>
  /** True once the first frame is drawn and the runtime is ready. */
  readonly ready: Accessor<boolean>
}

/** The places of one project: its tabs, its session in front, and how a
 *  chat starts, comes to the front, and closes. The overlays open these
 *  places, so they come first. */
export function createShellPlaces(deps: ShellPlacesDeps) {
  const { signals, services } = useShellState()
  const overlay = useOverlay()
  const { keymap } = useKeymap()
  const { draftCache, composerReturns } = deps.composer
  const { tabs, openTabs, openSessionTab, closeSessionTab, openPendingTab, removePendingTab, hasPendingTab, isTransientSessionTab } = createTabState({ sessions: signals.sessionCatalogRows, signals, place: deps.place })
  const { project, navigation } = deps
  const sessionTabIds = (list: readonly TabInfo[]) => list.flatMap((tab) => tab.kind === "session" ? [tab.id] : [])
  const activeSessionCount = createMemo(() => sessionTabIds(tabs()).length)
  // Composer claims and runner holds follow every open tab, so a chat whose
  // discard the runtime refuses keeps both.
  createEffect(() => { composerReturns.own(deps.firstFrame() ? sessionTabIds(openTabs()) : []) })
  const focusReady = createFocusedSessionReadiness(() => { const id = signals.foregroundId(); return id === undefined || services.transcripts.isCurrent(id) })
  const discardDeps = { draftCache, appService: deps.appService, showToast: services.showToast, closeSessionTab, isTransientSessionTab, beginDiscard: services.beginDiscard }
  useOpenSessionRunners({
    tabs: openTabs,
    ready: deps.ready,
    keeper: createOpenSessionKeeper({ client: deps.appService, focusReady, onDiagnostic: (message, detail) => keeperLog.warn(message, { detail }) }),
  })
  const { startChat, focusSession, recallFailedChat } = createSessionCreator({
    signals,
    project,
    appService: deps.appService,
    openSessionTab,
    openPendingTab,
    removePendingTab,
    hasPendingTab,
    tabs: deps.tabs,
    front: navigation.front,
    draftCache,
    adoptDraft: (key, sessionId) => deps.composer.handle().adoptDraft(key, sessionId),
    seedSessionCatalogRow: services.seedSessionCatalogRow,
    startKnownEmptyTranscript: services.startKnownEmptyTranscript,
    showToast: services.showToast,
  })
  const activateSession = createSessionActivator({
    project,
    signals,
    front: navigation.front,
    openSessionTab,
    dismissModalStack: overlay.clear,
  })
  const tabOf = (sessionId: string) => ({ project, target: { kind: "session", sessionId } }) as const
  /** New session, as a person asks for it. An unused session in front already is one (PI-INTERACTION-012). */
  async function openNew(): Promise<SessionCreationSettlement | undefined> {
    const front = signals.foregroundId()
    if (front === undefined || !isTransientSessionTab(front)) return startChat()
    deps.composer.handle().persistDraft()
    return draftCache.hasDraft(front) ? startChat() : undefined
  }
  async function startNewChat(): Promise<void> {
    await openNew()
  }
  async function startClearedChat(): Promise<void> {
    const settlement = await openNew()
    if (settlement?.kind === "foregrounded") {
      services.showToast({
        message: `Opened a new session. Earlier sessions are under ${keymap.chordFor("sessions")}.`,
        variant: "info",
        duration: 8000,
      })
    }
  }
  return {
    tabs, activeSessionCount, isTransientSessionTab,
    startChat, openNew, startNewChat, startClearedChat, focusSession, recallFailedChat, activateSession,
    /** Discards a chat that left the front, if the runtime finds it empty. */
    retire: (sessionId: string) => discardIfTransientForeground(discardDeps, sessionId),
    closeChat: (sessionId: string) => navigation.closeChat(project, sessionId),
    removeTab: (sessionId: string) => { navigation.removeTab(tabOf(sessionId)) },
    dropTab: (sessionId: string) => { navigation.dropTab(tabOf(sessionId)) },
  }
}

export type ShellPlaces = ReturnType<typeof createShellPlaces>
