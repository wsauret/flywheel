import { isUntitledSession } from "../../protocol/runtime/untitled-session.js"
import type { Accessor } from "solid-js"
import { batch } from "solid-js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { RuntimeClient, SessionCatalogRow } from "../../protocol/runtime/app-service-types.js"

import type { ShellServices } from "./state/shell-state.js"
import type { TerminalTab } from "./create-tabs.js"
import { samePlace, tabKey, targetId, type PlacedTarget, type TerminalPlaces } from "../terminal/terminal-places.js"

/** What a close needs of the project that holds the chat. */
interface TabOwner {
  readonly appService: Pick<RuntimeClient, "dispatch">
  readonly showToast: ShellServices["showToast"]
  /** The project's view, absent while it failed. */
  readonly view: Accessor<{ readonly clearDraft: (key: string) => void; readonly seedSessionCatalogRow: (row: SessionCatalogRow) => void } | undefined>
}

interface TabCloserDeps {
  /** Every tab of the terminal. */
  tabs: Accessor<readonly TerminalTab[]>
  places: Pick<TerminalPlaces, "close" | "front" | "setFront">
  owner: (project: string) => TabOwner
  bring: (placed: PlacedTarget) => void
  startChat: (project: string) => Promise<void>
}

export interface TabCloser {
  /** Closes a tab as the person asks: removes it, then closes its chat at rest. */
  closeTab(tab: PlacedTarget): void
  /** Close chat: ends the chat's work now (PI-INTERACTION-082), then removes
   *  the tab that shows it, if one does. Rejects with the runtime's refusal,
   *  and then keeps the tab. */
  closeChat(project: string, sessionId: string): Promise<void>
  /** Removes a tab whose chat is gone. When it is in front, its neighbour
   *  comes to the front, or a new chat of its project when it has none. */
  removeTab(tab: PlacedTarget): void
  /** `removeTab` without the new chat: the front then waits in the project of
   *  the tab, for an owner that opens its next chat itself. Answers whether
   *  the front waits. */
  dropTab(tab: PlacedTarget): boolean
}

/** Closes tabs and chats. The removal of a closed tab itself is pure UI intent and
 *  structurally unrefusable: it happens first, synchronously, no matter how
 *  broken the session behind it is. When the foreground goes, it falls back to
 *  the adjacent tab, whatever its project, or a fresh chat. The runtime close that a tab close adds is
 *  durable cleanup -- its failure surfaces as a toast, never as a tab that
 *  refuses to close. It ends no work: the chat closes when its turn comes to
 *  rest (PI-INTERACTION-082). */
export function createTabCloser(deps: TabCloserDeps): TabCloser {
  function dropTab(closed: PlacedTarget): boolean {
    const list = deps.tabs()
    const index = list.findIndex((tab) => samePlace(tab, closed))
    const front = deps.places.front()
    const inFront = front.target !== undefined && samePlace({ project: front.project, target: front.target }, closed)
    const fallback = list[index + 1] ?? list[index - 1]
    batch(() => {
      deps.places.close(tabKey(closed))
      if (!inFront) return
      if (fallback) deps.bring(fallback)
      else deps.places.setFront({ project: closed.project, target: undefined })
    })
    return inFront && fallback === undefined
  }

  // Foreground fallback and runtime close are independent chains: neither
  // failing may prevent the other, and neither may resurrect the tab.
  function removeTab(closed: PlacedTarget): void {
    const { showToast } = deps.owner(closed.project)
    batch(() => {
      if (dropTab(closed)) void deps.startChat(closed.project).catch((error: unknown) => { showToast({ message: errorMessage(error), variant: "error" }) })
    })
  }

  async function closeInRuntime(project: string, close: { readonly type: "session.close"; readonly sessionId: string; readonly atRest?: true }): Promise<void> {
    const owner = deps.owner(project)
    const result = await owner.appService.dispatch(close)
    if (!result.ok) throw new Error(result.error)
    if (result.sessionCatalogRow) owner.view()?.seedSessionCatalogRow(result.sessionCatalogRow)
  }

  function closeTab(closed: PlacedTarget): void {
    const list = deps.tabs()
    const only = list.length === 1 ? list[0] : undefined
    if (only && samePlace(only, closed) && only.target.kind === "session" && isUntitledSession(only.title) && !only.isBusy && only.mark === undefined) return
    if (!list.some((tab) => samePlace(tab, closed))) return
    // The close can release the project, so its owner is read first.
    const owner = deps.owner(closed.project)
    removeTab(closed)
    if (closed.target.kind === "pending") {
      // Focus changes flush the old composer buffer; clear its retired key last.
      owner.view()?.clearDraft(targetId(closed.target))
      return
    }
    void closeInRuntime(closed.project, { type: "session.close", sessionId: closed.target.sessionId, atRest: true })
      .catch((error: unknown) => { owner.showToast({ message: errorMessage(error), variant: "error" }) })
  }

  async function closeChat(project: string, sessionId: string): Promise<void> {
    await closeInRuntime(project, { type: "session.close", sessionId })
    // Even a sole idle untitled tab goes: Close session removes an empty session.
    removeTab({ project, target: { kind: "session", sessionId } })
  }

  return { closeTab, closeChat, removeTab, dropTab }
}
