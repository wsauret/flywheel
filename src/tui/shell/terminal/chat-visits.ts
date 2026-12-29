import { createEffect, on } from "solid-js"

import { samePlace, tabKey, type PlacedTarget, type TerminalPlaces } from "../../terminal/terminal-places.js"

/** How many chats before the one in front the last-chat key reaches. */
const VISITS_KEPT = 5
/** Presses closer together than this go further back. A later press starts from the newest visit again. */
const QUICK_PRESS_MS = 1000

/** The chats that the person visited in this terminal, newest first, derived
 *  from its front. A walk back shows chats without visiting them: only the
 *  chat where the person stops becomes the newest visit. */
export function createChatVisits(front: TerminalPlaces["front"], options: {
  /** Reads once which chats exist now, and answers for each of them. */
  readonly existing: () => (chat: PlacedTarget) => boolean
  /** Whether the front only shows the tabs that the person passes in the
   *  Sessions list. The one where the list closes is a visit. */
  readonly passing?: () => boolean
  readonly now?: () => number
}) {
  const now = options.now ?? (() => performance.now())
  // Only a press can tell which of these chats still exist, so it takes the
  // last five of them, and a visit evicts none for a chat that is discarded.
  let visits: readonly PlacedTarget[] = []
  let walk: { readonly order: readonly PlacedTarget[]; shown: PlacedTarget; pressedAt: number } | undefined

  function visit(chat: PlacedTarget): void {
    visits = [chat, ...visits.filter((visited) => !samePlace(visited, chat))]
  }
  function endWalk(): void {
    if (walk) visit(walk.shown)
    walk = undefined
  }
  createEffect(on([front, () => options.passing?.() ?? false], ([{ project, target }, passing]) => {
    if (passing || target?.kind !== "session") return
    const chat = { project, target }
    if (walk && samePlace(walk.shown, chat)) return
    endWalk()
    visit(chat)
  }))

  return {
    /** Counts the visits of the project `from` as visits of `to`, which has its chats now. */
    continueAs(from: string, to: string): void {
      endWalk()
      const moved = visits.map((chat) => chat.project === from ? { ...chat, project: to } : chat)
      // Both projects can have held one chat, which is one visit now.
      visits = [...new Map(moved.map((chat) => [tabKey(chat), chat])).values()]
    },
    /** The chat that this press goes to, or nothing when there is no earlier
     *  one. Quick presses stay on the oldest visit once they reach it. */
    back(): PlacedTarget | undefined {
      const { project, target } = front()
      const exists = options.existing()
      const at = now()
      const inFront = (chat: PlacedTarget) => target !== undefined && samePlace(chat, { project, target })
      if (walk && at - walk.pressedAt < QUICK_PRESS_MS) {
        const { order, shown } = walk
        const next = order.slice(order.findIndex((chat) => samePlace(chat, shown)) + 1).find(exists)
        walk = { order, shown: next ?? shown, pressedAt: at }
        return walk.shown
      }
      endWalk()
      const order: PlacedTarget[] = []
      for (const chat of visits) {
        if (order.length === VISITS_KEPT) break
        if (!inFront(chat) && exists(chat)) order.push(chat)
      }
      const shown = order[0]
      if (shown === undefined) return undefined
      walk = { order, shown, pressedAt: at }
      return shown
    },
  }
}
