import { type Accessor, batch, createEffect, getOwner, onCleanup, runWithOwner } from "solid-js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { openedElsewhere } from "../../protocol/client/runtime/runtime-health.js"
import { Log } from "../../infra/diagnostics/log.js"
import type { LaunchModalRoute, LaunchProjectPlace } from "../../infra/update/distribution/launch-state.js"
import type { ChildPlaces } from "../child-viewer/create-child-viewer-opener.js"
import type { ComposerHandle } from "../components/composer/composer-types.js"
import { transcriptPlace, type TranscriptLayoutSlot } from "../transcript/output-window/output-window-scroll.js"
import type { DraftCache } from "../components/composer/create-draft-cache.js"
import type { ProjectPlace } from "../terminal/terminal-places.js"
import type { ShellServices, ShellSignals } from "./state/shell-state.js"
import type { SessionRoute } from "../../protocol/client/session/held-session-details.js"
import type { ChatSubmissions } from "../../protocol/client/chat/chat-submissions.js"
import type { AttachedRuntimeClient, SessionCatalogRow } from "../../protocol/runtime/app-service-types.js"
import type { SessionActivationResult } from "./foreground/session-activation.js"

/** A diff file's disclosure key minted from its position in one process's
 *  rendering; another process mints its own, so the key does not travel. */
const PROVISIONAL_DISCLOSURE = "#diff:id:"
const log = Log.create({ service: "launch-state" })

interface LaunchStateDeps {
  /** The id that names the project in this terminal. */
  readonly project: string
  /** What a predecessor terminal, or a view of this project that failed, left for this one, if anything. */
  readonly handed: LaunchProjectPlace | undefined
  /** The modal that was open over the chat in front. */
  readonly modal: LaunchModalRoute | undefined
  /** This project's part of the terminal's tabs and front. */
  readonly place: Pick<ProjectPlace, "isFront" | "targets" | "open">
  /** Removes the tab of a chat that is gone. When it is in front, its neighbour
   *  comes to the front, or no chat does when it has none. */
  readonly dropTab: (sessionId: string) => void
  /** True once the first catalog snapshot is applied, without waiting for totals. */
  readonly catalogReady: Accessor<boolean>
  readonly signals: Pick<ShellSignals, "foregroundId" | "foregroundTarget" | "setForegroundTarget" | "sessionRow" | "runtimeHealth">
  readonly activateSession: (row: SessionCatalogRow) => Promise<SessionActivationResult>
  readonly draftCache: Pick<DraftCache, "snapshot">
  /** The messages this terminal sent that the runtime has not answered. */
  readonly outbox: Pick<ChatSubmissions, "unsent">
  readonly composer: () => Pick<ComposerHandle, "persistDraft">
  readonly transcripts: Pick<ShellServices["transcripts"], "visibleRange" | "disclosures" | "setDisclosure">
  readonly layout: (sessionId: string) => TranscriptLayoutSlot
  /** Opens a child over the view in front. */
  readonly openChild: ChildPlaces["openChild"]
  /** Opens a module's view over the view in front. */
  readonly restoreModule: (route: LaunchModalRoute) => Promise<boolean>
  readonly resolveSessionRoute: (sessionId: string) => Promise<SessionRoute | undefined>
  readonly reopen: { readonly sessions: () => void; readonly theme: () => void }
  readonly showToast: ShellServices["showToast"]
  /** Opens a new or reused empty chat, and answers whether it opened. */
  readonly startChat: () => Promise<boolean>
  /** Lanes that open after a first chat failed, so it opens on the next. */
  readonly lanes: Pick<AttachedRuntimeClient, "onLane">
}

export interface RequestedSession {
  readonly id: string
  opened(): void
  failed(message: string): void
}

export interface ProjectRestore {
  /** An explicit chat ID must open or reject. Without one, finish the tabs
   *  that the terminal shows for this project. While the project is in front,
   *  also open its chat in front, or a new or reused empty chat when it has none. */
  restore(sessionId?: string): Promise<void>
  /** Opens a chat that this project's catalog does not name yet: its tab and
   *  the load screen show at once. It settles once the chat can show, or once
   *  the person left it, and rejects when the project refuses to open or the
   *  chat is gone. A project that asks the person whether another Flywheel
   *  ended (PI-INTERACTION-259) stays in front, because only its view asks. */
  openNamed(sessionId: string, title: string | undefined): Promise<void>
  /** Opens a chat when the next lane opens, for a project that is in front with
   *  none, such as one whose new chat was refused with the whole project. */
  openOnNextLane(): Promise<void>
  /** What a successor takes for this project, with what the prompt holds now. */
  capture(): LaunchProjectPlace
  /** The same from what the drafts last kept, for a view whose prompt is gone. */
  kept(): LaunchProjectPlace
}

/** Carries what the person sees in one project across a terminal
 *  re-execution (ARCH-DISTRIBUTION-031), and across a view that failed.
 *  Drafts are seeded by the draft cache itself before mount; this seeds the
 *  expanded rows and each session's scroll place at once, settles the tabs
 *  that the terminal already shows, reopens the modal, and states the same
 *  place again when the terminal is replaced in turn. */
export function createLaunchState(deps: LaunchStateDeps): ProjectRestore {
  const { handed } = deps
  for (const [sessionId, blocks] of Object.entries(handed?.disclosure ?? {})) {
    for (const [key, expanded] of Object.entries(blocks)) deps.transcripts.setDisclosure(sessionId, key, expanded)
  }
  for (const [sessionId, place] of Object.entries(handed?.scroll ?? {})) {
    if ("blockIndex" in place) deps.layout(sessionId).restoreAnchor = place
  }

  const owner = getOwner()
  let disposed = false
  let stopLaneWait: (() => void) | undefined
  onCleanup(() => { disposed = true; stopLaneWait?.() })
  const sessionTabs = (): string[] => deps.place.targets().flatMap((target) => target.kind === "session" ? [target.sessionId] : [])

  /** The terminal opens on a chat. A first chat that fails, such as one whose
   *  runtime did not start in time, opens again when the next lane opens,
   *  unless the person has opened a session by then. Without this the
   *  terminal stays on its load screen with nothing left to wait for. A
   *  project behind opens none. */
  async function openFirstChat(): Promise<void> {
    if (!wantsChat() || await deps.startChat() || disposed) return
    await openOnNextLane()
  }

  const wantsChat = (): boolean => !disposed && deps.place.isFront() && deps.signals.foregroundTarget() === undefined

  let nextOpening: Promise<void> | undefined
  function openOnNextLane(): Promise<void> {
    if (!wantsChat()) return Promise.resolve()
    nextOpening ??= nextLane().then(() => {
      nextOpening = undefined
      return openFirstChat()
    })
    return nextOpening
  }

  /** Resolves when a lane opens after this call, or when the shell closes
   *  first. `onLane` replays the lane already open at once, and a chat that
   *  failed on that lane would fail again on it. */
  function nextLane(): Promise<void> {
    return new Promise((resolve) => {
      let replaying = true
      const release = (): void => {
        stop()
        stopLaneWait = undefined
        resolve()
      }
      const stop = deps.lanes.onLane(() => { if (!replaying) release() })
      replaying = false
      stopLaneWait = release
    })
  }


  function capture(): LaunchProjectPlace {
    // The live buffer, and its caret, reach the draft cache only on a switch.
    deps.composer().persistDraft()
    return kept()
  }

  function kept(): LaunchProjectPlace {
    const sessions = sessionTabs()
    const drafts = deps.draftCache.snapshot()
    const outbox = deps.outbox.unsent()
    return {
      project: deps.project,
      foreground: deps.signals.foregroundId() ?? null,
      scroll: Object.fromEntries(sessions.flatMap((sessionId) => {
        const place = transcriptPlace(deps.layout(sessionId), deps.transcripts.visibleRange(sessionId))
        return place === undefined ? [] : [[sessionId, place]]
      })),
      disclosure: Object.fromEntries(sessions.flatMap((sessionId) => {
        const stable = Object.entries(deps.transcripts.disclosures(sessionId)).filter(([key]) => !key.includes(PROVISIONAL_DISCLOSURE))
        return stable.length === 0 ? [] : [[sessionId, Object.fromEntries(stable)]]
      })),
      drafts: Object.fromEntries(Object.entries(drafts.drafts).map(([key, draft]) => [key, {
        text: draft.text,
        pastes: draft.pastes,
        attachments: draft.attachments,
        caret: draft.caret ?? draft.text.length,
      }])),
      questionDrafts: drafts.questionDrafts,
      ...(outbox.length === 0 ? {} : { outbox }),
    }
  }

  /** An id lookup before the catalog arrives can time out during reconnect
   *  and leave the terminal with tabs but no foreground. */
  function catalogArrives(): Promise<void> {
    return new Promise<void>((resolve) => {
      runWithOwner(owner, () => {
        onCleanup(resolve)
        createEffect(() => { if (deps.catalogReady()) resolve() })
      })
    })
  }

  /** Looks up the chats behind `sessionIds` and drops each tab whose chat is
   *  gone or cannot be read, such as after a read that times out during a
   *  reconnect. Each settles on its own. Reports the one that was in front. */
  async function settleTabs(sessionIds: readonly string[]): Promise<void> {
    const lookups = await Promise.allSettled(sessionIds.map((id) => deps.resolveSessionRoute(id)))
    if (disposed) return
    for (const [index, settled] of lookups.entries()) {
      const id = sessionIds[index]
      if (id === undefined || settled.status === "fulfilled" && settled.value !== undefined) continue
      const failure = settled.status === "rejected" ? errorMessage(settled.reason) : undefined
      if (failure !== undefined) log.warn("saved tab skipped on restore", { sessionId: id, error: failure })
      if (deps.signals.foregroundId() === id) deps.showToast({ message: failure ?? `Session ${id} no longer exists`, variant: "error" })
      deps.dropTab(id)
    }
  }

  async function restore(sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      // Without a pending target, submitting before the catalog arrives starts a new chat.
      if (!deps.catalogReady()) {
        deps.signals.setForegroundTarget({ kind: "pending", key: sessionId })
        await catalogArrives()
      }
      if (disposed) return
      const row = deps.signals.sessionRow(sessionId)
      if (row?.kind !== "chat") throw new Error(`Session ${sessionId} not found in this project`)
      const result = await deps.activateSession(row)
      if (!result.ok) throw new Error(result.error ?? `Could not open session ${sessionId}`)
      return
    }
    const tabs = sessionTabs()
    if (tabs.length > 0) {
      if (!deps.catalogReady()) await catalogArrives()
      if (disposed) return
      await settleTabs(tabs)
      if (disposed) return
    }
    const shown = deps.signals.foregroundId()
    // The person can have moved to another tab while the project loaded, and
    // the modal belongs to the chat that they left.
    if (shown === undefined || shown !== handed?.foreground) {
      await openFirstChat()
      return
    }
    const { modal } = deps
    switch (modal?.kind) {
      case "sessions": deps.reopen.sessions(); return
      case "theme": deps.reopen.theme(); return
      case "module": await deps.restoreModule(modal); return
      case "child": await restoreChild(modal.sessionId); return
      case "none":
      case undefined:
    }
  }

  /** Opens a saved child over the chat in front, after each child on the way
   *  to it. The chat that started it stays where it is (ARCH-PROTOCOL-085). */
  async function restoreChild(sessionId: string): Promise<void> {
    const chat = deps.signals.foregroundId()
    const route = await deps.resolveSessionRoute(sessionId)
    if (route === undefined) throw new Error(`Session ${sessionId} no longer exists`)
    for (const child of route.children) {
      // The person can go to another chat, of any project, while a view reads.
      if (disposed || deps.signals.foregroundId() !== chat) return
      await deps.openChild(child)
    }
  }

  /** Resolves with why the project cannot open, or with nothing once its
   *  catalog arrives, `sessionId` left the front, or the person must answer. */
  function opensOrFails(sessionId: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      runWithOwner(owner, () => {
        let waits = true
        const settle = (refusal?: string): void => { waits = false; resolve(refusal) }
        onCleanup(settle)
        createEffect(() => {
          if (!waits) return
          const health = deps.signals.runtimeHealth()
          if (deps.catalogReady() || deps.signals.foregroundId() !== sessionId || openedElsewhere(health)) settle()
          else if (health.kind === "faulted") settle(health.cause ?? "The project did not answer")
        })
      })
    })
  }

  async function settleLater(sessionId: string): Promise<void> {
    await catalogArrives()
    if (!disposed) await settleTabs([sessionId])
    await openFirstChat()
  }

  async function openNamed(sessionId: string, title: string | undefined): Promise<void> {
    batch(() => {
      deps.place.open({ kind: "session", sessionId }, title)
      deps.signals.setForegroundTarget({ kind: "session", sessionId })
    })
    const refusal = await opensOrFails(sessionId)
    if (disposed) return
    if (refusal !== undefined) throw new Error(refusal)
    if (!deps.catalogReady()) {
      // The tab stays, and settles when its project answers.
      void settleLater(sessionId).catch((cause: unknown) => { deps.showToast({ message: errorMessage(cause), variant: "error" }) })
      return
    }
    if (await deps.resolveSessionRoute(sessionId) === undefined && !disposed) throw new Error(`Session ${sessionId} no longer exists`)
  }

  return { restore, openNamed, openOnNextLane, capture, kept }
}
