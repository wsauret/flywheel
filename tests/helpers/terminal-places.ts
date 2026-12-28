import type { TabInfo, TerminalTab } from "../../src/tui/hooks/create-tabs.js"
import { createTerminalPlaces, type ForegroundTarget, type PlacedTarget, type TerminalFrontMoves, type TerminalPlaces } from "../../src/tui/terminal/terminal-places.js"

export const PROJECT = "/scratch/project"

export const chat = (sessionId: string): ForegroundTarget => ({ kind: "session", sessionId })
export const opening = (key: string): ForegroundTarget => ({ kind: "pending", key })
export const placed = (target: ForegroundTarget, project: string = PROJECT): PlacedTarget => ({ project, target })

/** The terminal's own tab list and front, with one project in front of it,
 *  and that project's part of them. */
export function onePlace(target?: ForegroundTarget, project: string = PROJECT) {
  const places = createTerminalPlaces({ front: { project, target }, tabs: [] })
  return { places, place: places.placeOf(project) }
}

/** The rows of one project as the terminal's tab bar holds them. */
export function terminalTabs(tabs: readonly TabInfo[], project: string = PROJECT): readonly TerminalTab[] {
  return tabs.map((tab) => ({ ...tab, project, target: tab.kind === "session" ? chat(tab.id) : opening(tab.id) }))
}

/** The moves of the front that a project makes, over the real tab list. */
export function frontMoves(places: Pick<TerminalPlaces, "front" | "setFront">, chats: Partial<Pick<TerminalFrontMoves, "isTransient" | "retire">> = {}): TerminalFrontMoves {
  return {
    current() {
      const { project, target } = places.front()
      return target === undefined ? undefined : { project, target }
    },
    bring: ({ project, target }) => { places.setFront({ project, target }) },
    isTransient: () => false,
    retire: async () => {},
    ...chats,
  }
}
