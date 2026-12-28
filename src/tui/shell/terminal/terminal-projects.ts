import { batch, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, type Accessor, type JSX } from "solid-js"

import { Log } from "../../../infra/diagnostics/log.js"
import { launchOutbox, type LaunchModalRoute, type LaunchProjectPlace, type LaunchState } from "../../../infra/update/distribution/launch-state.js"
import { projectNameOf } from "../../../protocol/client/format.js"
import { laneCallOf } from "../../../protocol/client/runtime/lane-attach.js"
import type { RuntimeIdentity } from "../../../protocol/client/runtime/runtime-identity.js"
import type { AttachedRuntimeClient, SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import type { RuntimeConfigView } from "../../../protocol/settings/runtime-config-protocol-types.js"
import type { RequestedSession } from "../../hooks/create-launch-state.js"
import { OPENING_TITLE, type TabInfo, type TerminalTab } from "../../hooks/create-tabs.js"
import { createTerminalPlaces, samePlace, tabKey, targetId, type ForegroundTarget, type ProjectPlace } from "../../terminal/terminal-places.js"
import type { ShellSignals } from "../../hooks/state/shell-state.js"
import { createRuntimeConfigCache, type RuntimeConfigCache } from "../../hooks/state/runtime/create-runtime-config-cache.js"
import type { TerminalAttach } from "../../terminal-attach.js"
import type { ProjectKeys } from "../create-keyboard-handler.js"

const log = Log.create({ service: "terminal-projects" })

/** One project as this terminal reaches it. */
export interface ProjectConnection {
  /** The project before its runtime names it: its root, or its name on a remote machine. */
  readonly projectRoot: string
  /** Names the project everywhere in the terminal, and in the place that a
   *  successor terminal restores: the name of its entry for a project of this
   *  machine (ARCH-DIRECTORIES-004), or the directory of the terminal's own
   *  state for a project on another machine (ARCH-DIRECTORIES-010). */
  readonly id: string
  /** The file of the project's prompt history, as the disk says it now. */
  readonly promptHistoryPath: () => string
  readonly attach: TerminalAttach
  readonly appService: AttachedRuntimeClient
  /** The identity of the account service this terminal's attach reached, so
   *  the welcome card names the serving build before the session catalog
   *  arrives. Never rejects. */
  readonly attachedIdentity: Promise<RuntimeIdentity | undefined>
  /** Ends the connection after its calls in flight finish. */
  readonly release: () => Promise<void>
}

/** What the view of a project gives the terminal while it is mounted. */
export interface ProjectView {
  readonly desktopOnly: Accessor<boolean | undefined>
  readonly signals: Pick<ShellSignals, "foregroundId" | "foregroundSummary" | "needsYou" | "chatTurns" | "statusView" | "sessionRow" | "listed" | "listedSessions" | "hiddenSessions" | "sessionCatalogErrors" | "desktopPaging" | "catalogReady" | "runtimeHealth" | "display">
  readonly tabs: Accessor<readonly TabInfo[]>
  /** Whether a message that this terminal sent still waits for the runtime's
   *  answer, or an attachment still loads into its draft. */
  readonly unsettled: Accessor<boolean>
  /** The columns that the tab bar gets beside the readings. */
  readonly tabsColumns: Accessor<number>
  readonly Readings: () => JSX.Element
  /** The dialogs and viewers of this project, which the terminal draws over everything. */
  readonly Overlays: () => JSX.Element
  readonly keys: ProjectKeys
  readonly pasteIntoFind: (text: string) => boolean
  readonly blurFind: () => void
  /** Starts a chat, whatever is in front, as the close of the last tab needs. */
  readonly startChat: () => Promise<void>
  /** New session, as a person asks for it: an unused one in front stays (PI-INTERACTION-012). */
  readonly openNew: () => Promise<void>
  /** `openNew`, which says so, for a person's key or command. */
  readonly startNewChat: () => Promise<void>
  readonly openChat: (sessionId: string, title: string | undefined) => Promise<void>
  /** Opens a session that the person named by id, a subagent or a workflow
   *  included. `arrived` runs once its chat is in front. */
  readonly openById: (sessionId: string, arrived: () => void) => Promise<void>
  /** Follows a link over the view in front. */
  readonly followLink: (uri: string) => void
  /** Whether the chat in front can draw what it holds, or says why not. */
  readonly drawable: Accessor<boolean>
  /** The rows and the place of the transcript as last laid out. Not reactive: it is read after a frame. */
  readonly transcriptExtent: () => string | undefined
  /** Lands the transcript in front on an entry and marks it briefly. */
  readonly landOnEntry: (entryId: string) => void
  readonly isTransient: (sessionId: string) => boolean
  readonly retire: (sessionId: string) => Promise<void>
  readonly clearDraft: (key: string) => void
  readonly seedSessionCatalogRow: (row: SessionCatalogRow) => void
  readonly capture: () => LaunchProjectPlace
}

/** What a view takes over: the project's place, the modal that was open over
 *  the chat in front, and the chat that the start of this terminal named. */
interface HandedPlace {
  readonly place?: LaunchProjectPlace
  readonly modal?: LaunchModalRoute
  readonly requested?: RequestedSession
}

/** One project with a tab, or in front, and the connection it holds. */
export interface TerminalProject extends ProjectConnection {
  /** The project's short name, which a notice from behind starts with. */
  readonly name: string
  readonly runtimeConfig: RuntimeConfigCache
  readonly place: ProjectPlace
  readonly view: Accessor<ProjectView | undefined>
  /** Mounts the view's part of the terminal until the returned release. */
  readonly present: (view: ProjectView) => () => void
  /** What the next view of this project takes over: from a predecessor
   *  terminal, or from a view that failed. */
  readonly handed: () => HandedPlace
  readonly hand: (handed: HandedPlace) => void
}

interface OpenProject extends TerminalProject {
  /** The rows of the view's tabs, by chat. */
  readonly rows: Accessor<ReadonlyMap<string, TabInfo>>
  /** Whether the terminal needs the connection no more. */
  readonly idle: Accessor<boolean>
  readonly dispose: () => void
}

/** A client, and whether a call that must not be cut still waits for its answer. */
interface CountedClient {
  readonly client: AttachedRuntimeClient
  readonly waits: Accessor<boolean>
}

/** Counts the mutations that wait for their answer, so that the end of a
 *  connection cuts none of them. The recall of a queued message counts too,
 *  because its answer is the only copy of the message. A hold ends with its
 *  connection anyway, and one that waits for a project that cannot open would
 *  keep it forever. */
function countingWaits(client: AttachedRuntimeClient): CountedClient {
  const [waiting, setWaiting] = createSignal(0)
  const waits = createMemo(() => waiting() > 0)
  const settled = (): void => { setWaiting((count) => count - 1) }
  function counted<Answer>(answer: Promise<Answer>): Promise<Answer> {
    setWaiting((count) => count + 1)
    answer.then(settled, settled)
    return answer
  }
  return {
    client: {
      ...client,
      dispatch(mutation) {
        const answer = client.dispatch(mutation)
        return laneCallOf(mutation) === "hold" ? answer : counted(answer)
      },
      query(request, options) {
        const answer = client.query(request, options)
        return request.type === "recallQueuedMessage" ? counted(answer) : answer
      },
    },
    waits,
  }
}

/** Whether a place holds words of the person that no runtime has. */
function holdsWords(place: LaunchProjectPlace): boolean {
  return Object.keys(place.drafts).length > 0 || Object.keys(place.questionDrafts).length > 0 || launchOutbox(place).length > 0
}

/** The place of `there` with what the person has in `here`, whose chats joined it. */
function joinedPlace(here: LaunchProjectPlace, there: LaunchProjectPlace): LaunchProjectPlace {
  const outbox = [...launchOutbox(there), ...launchOutbox(here)]
  return {
    project: there.project,
    foreground: here.foreground ?? there.foreground,
    scroll: { ...there.scroll, ...here.scroll },
    disclosure: { ...there.disclosure, ...here.disclosure },
    drafts: { ...there.drafts, ...here.drafts },
    questionDrafts: { ...there.questionDrafts, ...here.questionDrafts },
    ...(outbox.length === 0 ? {} : { outbox }),
  }
}

/** The projects of one terminal: its tab list and front, and one connection
 *  for each project that has a tab or is in front. A project connects with
 *  its first tab. It leaves when its last tab closed, it is not in front,
 *  nothing that it sent waits for an answer, and no attachment still loads
 *  into a draft. What the person typed there stays for its next connection,
 *  and for a successor terminal. */
export function createTerminalProjects(deps: {
  readonly first: ProjectConnection
  /** Connects another project. Absent for a terminal on another machine, which shows one project. */
  readonly connect: ((id: string, restore?: boolean) => ProjectConnection) | undefined
  readonly handed: LaunchState | undefined
  /** The chat of the first project that the start of this terminal named. */
  readonly requested?: RequestedSession | undefined
}) {
  const owner = getOwner()
  const { handed } = deps
  // The places of the projects that are not connected.
  const places = new Map((handed?.places ?? []).map((place) => [place.project, place]))
  const foreground = places.get(deps.first.id)?.foreground ?? undefined
  const firstTarget: ForegroundTarget | undefined = foreground === undefined ? undefined : { kind: "session", sessionId: foreground }
  const handedTabs = (handed?.tabs ?? []).map(({ project, sessionId, title }) => ({ project, target: { kind: "session", sessionId } as const, ...(title === undefined ? {} : { title }) }))
  // The chat in front always has a tab.
  const front = firstTarget && { project: deps.first.id, target: firstTarget }
  const terminal = createTerminalPlaces({
    front: { project: deps.first.id, target: firstTarget },
    tabs: front === undefined || handedTabs.some((tab) => samePlace(tab, front)) ? handedTabs : [...handedTabs, front],
  })

  function open(connection: ProjectConnection, requested?: RequestedSession): OpenProject {
    return createRoot((dispose) => {
      const project = connection.id
      const place = terminal.placeOf(project)
      log.info("a project connected to the terminal", { projectId: project, projectRoot: connection.projectRoot, tabs: place.targets().length })
      const { client, waits } = countingWaits(connection.appService)
      const [view, setView] = createSignal<ProjectView | undefined>()
      const rows = createMemo(() => new Map((view()?.tabs() ?? []).map((row) => [row.id, row])))
      const idle = createMemo(() => !place.isFront() && place.targets().length === 0 && !waits() && !(view()?.unsettled() ?? false))
      const kept = places.get(project)
      places.delete(project)
      let left: HandedPlace = {
        ...(kept === undefined ? {} : { place: kept }),
        ...(handed && project === handed.front ? { modal: handed.modal } : {}),
        ...(requested === undefined ? {} : { requested }),
      }
      return {
        ...connection,
        appService: client,
        name: projectNameOf(connection.projectRoot),
        runtimeConfig: createRuntimeConfigCache({ appService: client }),
        place,
        view,
        rows,
        present(next) {
          setView(next)
          return () => { setView((current) => current === next ? undefined : current) }
        },
        handed: () => left,
        hand: (next) => { left = next },
        idle,
        dispose,
      }
    }, owner)
  }

  const [projects, setProjects] = createSignal<readonly OpenProject[]>([open(deps.first, deps.requested)])
  onCleanup(() => { for (const project of projects()) project.dispose() })
  const byId = createMemo(() => new Map(projects().map((project) => [project.id, project])))
  const frontProject = createMemo(() => byId().get(terminal.frontProject()))
  if (handed) log.info("restoring the place of the previous terminal", {
    projects: handed.places.length, tabs: handed.tabs.length,
    drafts: handed.places.reduce((sum, place) => sum + Object.keys(place.drafts).length, 0),
    unanswered: handed.places.reduce((sum, place) => sum + (place.outbox?.length ?? 0), 0),
  })

  /** The project `id`, connected first when it is not. Its view mounts
   *  before this returns, unless the caller is inside a batch. */
  function ensure(id: string, restore = false): TerminalProject {
    const known = byId().get(id)
    if (known) return known
    if (deps.connect === undefined) throw new Error("A terminal on another machine shows one project.")
    const connection = deps.connect(id, restore)
    const project = open(connection)
    setProjects((list) => [...list, project])
    // The first project warms after the first frame (startTUI); a later one
    // warms as it arrives. Nothing waits for it, so it does not keep the project.
    void connection.appService.dispatch({ type: "background.warm" }).catch(() => {
      // A project that cannot connect says why in its own area.
    })
    return project
  }

  // A project that opens its first tab is idle for a moment, and the caller of
  // an answered call acts on the answer in the microtasks after it, such as a
  // recalled message that returns to its draft. A macrotask runs after both.
  createEffect(() => {
    if (!projects().some((project) => project.idle())) return
    const leaving = setImmediate(leaveIdle)
    onCleanup(() => { clearImmediate(leaving) })
  })
  function leaveIdle(): void {
    const idle = projects().filter((project) => project.idle())
    if (idle.length === 0) return
    setProjects((list) => list.filter((project) => !idle.includes(project)))
    for (const project of idle) {
      // Its view handed the place over when it left the list.
      const { place } = project.handed()
      if (place !== undefined && holdsWords(place)) places.set(project.id, { ...place, foreground: null })
      log.info("a project left the terminal", { projectId: project.id, reason: "its last tab closed and nothing waits for an answer or still loads", tabsLeft: terminal.tabs().length })
      project.dispose()
      void project.release()
    }
  }

  /** Goes on with the project `to` where the person was in `from`, whose chats
   *  and folder `to` has now: the tabs, the chat in front, and every word that
   *  was not sent. A connection to `to` from before begins again. */
  function continueAs(from: string, to: string): void {
    const placeNow = (id: string): LaunchProjectPlace | undefined => {
      const project = byId().get(id)
      return project?.view()?.capture() ?? project?.handed().place ?? places.get(id)
    }
    const [here, there] = [placeNow(from), placeNow(to)]
    const ended = projects().filter(({ id }) => id === from || id === to)
    // The view of a project hands its place over as it goes, which this replaces.
    batch(() => {
      setProjects((list) => list.filter((project) => !ended.includes(project)))
      terminal.moveProject(from, to)
    })
    for (const project of ended) {
      project.dispose()
      void project.release()
    }
    places.delete(from)
    if (here !== undefined) places.set(to, there === undefined ? { ...here, project: to } : joinedPlace(here, there))
    log.info("a project of the terminal joined another one", { projectId: from, into: to })
    ensure(to)
  }

  // The tabs keep the title that they showed until their project can name
  // them: before its catalog arrives, and after its view failed.
  const tabs = createMemo<readonly TerminalTab[]>((shown) => {
    const titles = new Map(shown.map((tab) => [tab.id, tab.title]))
    const { project: at, target: inFront } = terminal.front()
    return terminal.tabs().flatMap((tab): readonly TerminalTab[] => {
      const { project, target } = tab
      const id = tabKey(tab)
      const connected = byId().get(project)
      const row = connected?.rows().get(targetId(target))
      const loaded = connected?.view()?.signals.catalogReady() ?? false
      if (row !== undefined && (loaded || tab.title === undefined)) return [{ ...row, id, project, target }]
      if (loaded) return []
      const title = titles.get(id) ?? tab.title ?? OPENING_TITLE
      return [{ id, project, target, title, isForeground: at === project && inFront !== undefined && targetId(inFront) === targetId(target), isBusy: false }]
    })
  }, [])

  // The project in front can still load its settings. The last published ones
  // hold meanwhile, so no frame shows the default theme or the default keys.
  const config = createMemo<RuntimeConfigView | undefined>((held) => frontProject()?.runtimeConfig.view() ?? held)

  /** Connects the projects that a predecessor handed over with a tab, or with
   *  a message to send again. Drafts alone wait until the person opens their
   *  project. Call it once: a project that left later stays disconnected. */
  function connectHanded(): void {
    const unsent = [...places.values()].filter((place) => launchOutbox(place).length > 0)
    for (const id of new Set([...terminal.tabs().map((tab) => tab.project), ...unsent.map((place) => place.project)])) ensure(id, true)
  }

  /** What a successor takes for each project, also for one not connected yet. */
  function capture(): readonly LaunchProjectPlace[] {
    return [...projects().flatMap((project) => project.view()?.capture() ?? project.handed().place ?? []), ...places.values()]
  }

  // Only this owner sees when a project is idle, and ends it.
  const shownProjects: Accessor<readonly TerminalProject[]> = projects
  const projectInFront: Accessor<TerminalProject | undefined> = frontProject
  return {
    places: terminal,
    projects: shownProjects,
    find: (id: string): TerminalProject | undefined => byId().get(id),
    front: projectInFront,
    /** How a project connects. Absent for a terminal on another machine. */
    connect: deps.connect,
    tabs, config, ensure, continueAs, connectHanded, capture,
  }
}

export type TerminalProjects = ReturnType<typeof createTerminalProjects>
