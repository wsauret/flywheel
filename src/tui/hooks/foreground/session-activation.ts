import { batch } from "solid-js"
import type { SessionCatalogRow, SessionRow, RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { resolveSessionRoute, type SessionRoute } from "../../../protocol/client/session/held-session-details.js"
import { parseSessionLink } from "../../../protocol/client/session/session-links.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { samePlace, type TerminalFrontMoves } from "../../terminal/terminal-places.js"
import type { ShellServices, ShellSignals } from "../state/shell-state.js"
import type { ChildPlaces } from "../../child-viewer/create-child-viewer-opener.js"

interface SessionActivatorDeps {
  /** The project whose chats this activator selects. */
  project: string
  signals: Pick<ShellSignals, "setForegroundId" | "pendingDiscards">
  front: Pick<TerminalFrontMoves, "current" | "isTransient" | "retire">
  openSessionTab: (sessionId: string) => void
  dismissModalStack?: () => void
}

export type SessionActivationResult = { readonly ok: true } | { readonly ok: false; readonly error?: string }

interface SessionActivatorByIdDeps {
  signals: Pick<ShellSignals, "foregroundRevision">
  rows: () => readonly SessionCatalogRow[]
  appService: Pick<RuntimeClient, "query">
  activateSession: (session: SessionCatalogRow) => Promise<SessionActivationResult>
  /** The chat in front, or undefined while it belongs to another project. */
  chatInFront: () => string | undefined
  openChild: ChildPlaces["openChild"]
  seedSessionCatalogRow: (row: SessionCatalogRow) => void
  showToast: ShellServices["showToast"]
}

/** A session's route through the shared resolver: each session from the row
 *  this client holds for it, and every other one through a passive detail
 *  read, which the runtime holds nothing for. */
export function readSessionRoute(
  client: Pick<RuntimeClient, "query">,
  heldRow: (sessionId: string) => SessionRow | undefined,
  sessionId: string,
): Promise<SessionRoute | undefined> {
  return resolveSessionRoute(async (id) => heldRow(id) ?? (await client.query({ type: "sessionDetail", sessionId: id })).view?.row, sessionId)
}

/** Goes to a session named by its id alone, as a search hit or a background
 *  target names it, never from a view that the person is in
 *  (ARCH-PROTOCOL-085). A listed session activates from its catalog row.
 *  Anything else is read through `sessionDetail`: a child (never listed,
 *  ARCH-PROTOCOL-048) opens over the chat at the top of its parent chain, after
 *  each child on the way to it; a listed session whose row has not reached this
 *  window activates from the row its detail carries, and only a session the
 *  runtime no longer has is reported. When the terminal's front moved during
 *  the read, in any project, the open is no longer wanted and changes nothing.
 *  `arrived` runs once the chat at the top of the chain is in front. */
export function createSessionActivatorById(deps: SessionActivatorByIdDeps): (sessionId: string, arrived?: () => void) => Promise<void> {
  return async function activateSessionById(sessionId: string, arrived?: () => void): Promise<void> {
    const revision = deps.signals.foregroundRevision()
    const route = await readSessionRoute(deps.appService, (id) => deps.rows().find((row) => row.id === id), sessionId)
    if (!route) {
      deps.showToast({ message: `Session ${sessionId} no longer exists`, variant: "error" })
      return
    }
    if (deps.signals.foregroundRevision() !== revision) return
    const { root, children } = route
    if (!deps.rows().some((row) => row.id === root.id)) deps.seedSessionCatalogRow(root)
    const result = await deps.activateSession(root)
    if (!result.ok) {
      if (result.error) deps.showToast({ message: `Open failed for ${root.title || root.id}: ${result.error}`, variant: "error" })
      return
    }
    arrived?.()
    for (const child of children) {
      // A view can read before it opens, and the person can go to another chat meanwhile.
      if (deps.chatInFront() !== root.id) return
      await deps.openChild(child)
    }
  }
}

interface LinkNavigatorDeps {
  readonly rows: () => readonly SessionCatalogRow[]
  readonly appService: Pick<RuntimeClient, "query">
  /** Opens a child over the view in front. */
  readonly openChild: ChildPlaces["openChild"]
  readonly placeInFront: ChildPlaces["placeInFront"]
  /** Goes to a chat, and reports a session that no longer exists. */
  readonly openSession: (sessionId: string) => Promise<void>
  /** Offers a link no session claims to the module clients. */
  readonly openModuleUri: (uri: string) => Promise<boolean>
  readonly showToast: ShellServices["showToast"]
}

/** Follows a link that a person activated in the chat in front or in a viewer
 *  over it, such as a subagent row or a transcript link. A child or a run opens
 *  over that view, whichever chat started it, and changes neither the chat in
 *  front nor the tabs (ARCH-PROTOCOL-085). A link to a chat goes to that chat.
 *  A link whose read answers after the person left that view opens nothing.
 *  No caller waits on a followed link, so this is where an open that fails, such
 *  as a detail read that times out while the runtime is busy, is reported to the
 *  person instead of escaping as an unhandled rejection. */
export function createLinkNavigator(deps: LinkNavigatorDeps): (uri: string) => void {
  async function openSessionLink(sessionId: string): Promise<void> {
    const inFront = deps.placeInFront()
    const row = deps.rows().some((listed) => listed.id === sessionId) ? undefined
      : (await deps.appService.query({ type: "sessionDetail", sessionId })).view?.row
    if (!inFront()) return
    await (row === undefined || row.kind === "chat" ? deps.openSession(sessionId) : deps.openChild(row))
  }
  return function navigateUri(uri: string): void {
    const link = parseSessionLink(uri)
    const opening = link ? openSessionLink(link.sessionId) : deps.openModuleUri(uri)
    void opening.catch((cause: unknown) => {
      deps.showToast({ message: `Open failed for ${link?.sessionId ?? uri}: ${errorMessage(cause)}`, variant: "error" })
    })
  }
}

/** Selects a listed session and replaces the prior empty untitled tab, of any
 *  project, only when the runtime confirms its removal. A chat whose discard waits on the
 *  runtime is refused without a message, as if already gone. */
export function createSessionActivator(deps: SessionActivatorDeps): (session: SessionCatalogRow) => Promise<SessionActivationResult> {
  return async function selectSession(session: SessionCatalogRow): Promise<SessionActivationResult> {
    if (deps.signals.pendingDiscards().has(session.id)) return { ok: false }
    const previous = deps.front.current()
    // In one step, so that nothing reads the chat before as in view once the list over it closed.
    batch(() => {
      deps.dismissModalStack?.()
      deps.openSessionTab(session.id)
      deps.signals.setForegroundId(session.id)
    })
    const selected = { project: deps.project, target: { kind: "session", sessionId: session.id } } as const
    if (previous && !samePlace(previous, selected) && deps.front.isTransient(previous)) void deps.front.retire(previous)
    return { ok: true }
  }
}
