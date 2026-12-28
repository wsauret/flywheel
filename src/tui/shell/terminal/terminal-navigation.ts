import { batch } from "solid-js"
import { createTabCloser } from "../../hooks/create-tab-closer.js"
import type { TerminalTab } from "../../hooks/create-tabs.js"
import { samePlace, tabKey, type PlacedTarget, type TerminalFrontMoves } from "../../terminal/terminal-places.js"
import type { ShellServices } from "../../hooks/state/shell-state.js"
import type { ProjectView, TerminalProjects } from "./terminal-projects.js"

/** How a chat of any project starts, comes to the front, and leaves it. */
export function createTerminalNavigation(projects: TerminalProjects, toastOf: (project: string) => ShellServices["showToast"]) {
  const { places, tabs } = projects

  function bring(placed: PlacedTarget): void {
    projects.ensure(placed.project)
    places.setFront({ project: placed.project, target: placed.target })
  }

  const front: TerminalFrontMoves = {
    current() {
      const { project, target } = places.front()
      return target === undefined ? undefined : { project, target }
    },
    bring,
    isTransient: ({ project, target }) => target.kind === "session" && (projects.find(project)?.view()?.isTransient(target.sessionId) ?? false),
    retire: async ({ project, target }) => {
      if (target.kind === "session") await projects.find(project)?.view()?.retire(target.sessionId)
    },
  }

  /** Starts a chat in a project, which connects first when it is not. A
   *  project whose view failed can start none: it comes to the front, where
   *  its failure shows, and one that is there already says what to press. */
  async function startIn(id: string, start: (view: ProjectView) => Promise<void>): Promise<void> {
    const project = projects.ensure(id)
    const view = project.view()
    if (view) await start(view)
    else if (project.place.isFront()) toastOf(id)({ message: `Press Open Again before you start a session in ${project.name}`, variant: "warning" })
    else places.setFront({ project: id, target: undefined })
  }

  /** New session of a project, as a person asks for it. */
  const newChat = (project: string): Promise<void> => startIn(project, (view) => view.openNew())

  /** Opens a chat of a project, which connects first when it is not. `title`
   *  names its tab until the project can. A chat that cannot open leaves the
   *  front and the tabs as they were, and rejects with the reason. */
  async function openChat(project: string, sessionId: string, title?: string): Promise<void> {
    const before = places.front()
    const opened: PlacedTarget = { project, target: { kind: "session", sessionId } }
    const hadTab = places.tabs().some((tab) => samePlace(tab, opened))
    const view = projects.ensure(project).view()
    if (view === undefined) { places.setFront(opened); return }
    try { await view.openChat(sessionId, title) } catch (error) {
      batch(() => {
        const { target } = places.front()
        if (places.frontProject() === project && target?.kind === "session" && target.sessionId === sessionId) {
          projects.ensure(before.project)
          places.setFront(before)
        }
        // A project that listed its chats does not have this one any more.
        if (!hadTab || view.signals.catalogReady()) places.close(tabKey(opened))
      })
      throw error
    }
  }

  const closer = createTabCloser({
    tabs, places, bring, startChat: (project) => startIn(project, (view) => view.startChat()),
    owner: (project) => {
      const { appService, view } = projects.ensure(project)
      return { appService, view, showToast: toastOf(project) }
    },
  })

  /** Goes to the next or the previous tab, and to the first when none is in front. */
  function cycle(direction: 1 | -1): void {
    const list = tabs()
    const at = list.findIndex((tab) => tab.isForeground)
    show(at === -1 ? list[0] : list[(at + direction + list.length) % list.length])
  }

  function show(tab: TerminalTab | undefined): void {
    if (tab && !tab.isForeground) bring(tab)
  }

  return {
    front, newChat, openChat, ...closer,
    next: () => cycle(1),
    previous: () => cycle(-1),
    showAt: (index: number) => show(tabs()[index]),
    showTab: (id: string) => show(tabs().find((tab) => tab.id === id)),
    closeFront: () => {
      const tab = tabs().find((candidate) => candidate.isForeground)
      if (tab) closer.closeTab(tab)
    },
    /** Starts a chat in the project in front, and says so. */
    newChatInFront: () => startIn(places.frontProject(), (view) => view.startNewChat()),
  }
}

export type TerminalNavigation = ReturnType<typeof createTerminalNavigation>
